import { app, BrowserWindow, dialog, WebContentsView, type DownloadItem, type Session } from 'electron'
import { doubaoSession } from './ua'
import { ensureFpPreload, fpPreloadArgs } from './fp'
import { attachContextMenu } from './context-menu'
import fs from 'node:fs'
import path from 'node:path'
import type { AccountStore, Account } from './store'

export type Presence = 'logged' | 'guest' | 'expired' | 'unknown'

const DOUBAO_URL = 'https://www.doubao.com/chat/'
const LOGIN_COOKIES = ['sessionid', 'sessionid_ss']
/** 豆包 passport 用户信息接口（aid 为豆包 web 端标识，从首页 HTML 实测提取） */
const USER_INFO_URL =
  'https://www.doubao.com/passport/account/info/?aid=497858&account_client_type=web&device_platform=web'
const NICK_RETRY_MS = 10 * 60 * 1000 // 昵称拉取失败后的重试间隔
const MAX_ALIVE_VIEWS = 8 // LRU 保活上限，超出销毁最久未用的后台视图（登录态仍在 partition）

/** 切换回账号后聚焦聊天输入框：事件挂 .tiptap.ProseMirror 真根节点，外层 [data-testid="chat_input_input"] 仅作兜底。
 *  编辑器内无 selection 时才把光标折叠到末尾，避免覆盖用户原光标位置 */
const FOCUS_EDITOR_SNIPPET = `(function () {
  var container = document.querySelector('[data-testid="chat_input_input"]');
  var editor = document.querySelector('.tiptap.ProseMirror')
    || (container ? (container.querySelector('[contenteditable="true"]') || container) : null);
  if (!editor) return 'no-editor';
  try { editor.focus(); } catch (e) { /* ignore */ }
  try {
    var sel = window.getSelection();
    var inside = !!(sel && sel.rangeCount > 0 && editor.contains(sel.anchorNode));
    if (!inside) {
      var range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  } catch (e) { /* ignore */ }
  var active = document.activeElement;
  return active === editor ? 'focused' : 'miss:' + String(active && active.className).slice(0, 60);
})()`

interface PushFn {
  (channel: string, payload: unknown): void
}

export class ViewManager {
  private win: BrowserWindow
  private store: AccountStore
  private push: PushFn
  /** 读取下载偏好：askPath=每次弹「另存为」；dir=静默下载目录（空=系统「下载」） */
  private getDownload?: () => { askPath: boolean; dir: string }

  /** 会话创建钩子：供产物管理器挂拦截 */
  onViewSession?: (ses: Session, id: string) => void
  /** 账号页面导航（含 SPA 页内跳转）：跟踪正在浏览的会话 URL，媒体通道产物归属用 */
  onViewNavigate?: (id: string, url: string) => void
  /** 页面 webContents 创建钩子：供产物管理器挂 CDP 监听 */
  onViewCreated?: (wc: Electron.WebContents, id: string) => void

  private tabs: string[] = [] // 打开的账号 id，按打开顺序
  private activeId: string | null = null
  private views = new Map<string, WebContentsView>()
  private lastUsed = new Map<string, number>()
  private bounds = { x: 0, y: 0, width: 0, height: 0 }
  private nickFailedUntil = new Map<string, number>() // 昵称拉取失败的账号，到期前不重试
  private nickFetching = new Set<string>() // 昵称拉取进行中的账号，防并发重复请求
  private presenceKickTimer: NodeJS.Timeout | null = null
  private runPresenceCheck: (() => Promise<void>) | null = null
  private lastPresence: Record<string, Presence> = {} // 最近一轮检测结果，渲染进程挂载后主动拉取用

  constructor(
    win: BrowserWindow,
    store: AccountStore,
    push: PushFn,
    getDownload?: () => { askPath: boolean; dir: string }
  ) {
    this.win = win
    this.store = store
    this.push = push
    this.getDownload = getDownload
  }

  private sessionFor(id: string): Session {
    return doubaoSession(id)
  }

  async destroySessionData(id: string): Promise<void> {
    const ses = this.sessionFor(id)
    try {
      await ses.clearStorageData()
      await ses.clearCache()
    } catch {
      // ignore
    }
  }

  /** 面板产物下载预先登记的文件名（下载一次消费一次） */

  /** 下载处理：自动保存到系统「下载」目录，重名自动编号，并向前端推送进度 */
  private attachDownloadHandler(ses: Session, accountId: string): void {
    const flag = ses as Session & { __dlAttached?: boolean }
    if (flag.__dlAttached) return
    flag.__dlAttached = true

    ses.on('will-download', (_e, item) => {
      // 页面内发起的下载（面板产物下载已改为主进程流式下载，不经过这里）
      console.log(
        `[download] will-download total=${item.getTotalBytes()} mime=${item.getMimeType()}`
      )
      const dir = this.getDownload?.().dir || app.getPath('downloads')
      const base = item.getFilename() || `download-${Date.now()}`
      // 「每次下载前询问保存位置」开：弹系统「另存为」（默认路径=下载目录），取消则丢弃本次下载
      if (this.getDownload?.().askPath === true) {
        void dialog
          .showSaveDialog(this.win, { defaultPath: path.join(dir, base) })
          .then((r) => {
            if (r.canceled || !r.filePath) {
              item.cancel()
              return
            }
            item.setSavePath(r.filePath)
            this.trackDownload(item, r.filePath, path.basename(r.filePath), accountId)
          })
        return
      }
      // 默认：静默保存到「下载」目录，重名自动编号
      const ext = path.extname(base)
      const stem = path.basename(base, ext)
      let savePath = path.join(dir, base)
      let n = 1
      while (fs.existsSync(savePath)) {
        savePath = path.join(dir, `${stem} (${n++})${ext}`)
      }
      item.setSavePath(savePath)
      this.trackDownload(item, savePath, base, accountId)
    })
  }

  /** 下载进度跟踪：向前端推送 started/progressing/done|failed（savePath 已确定后调用） */
  private trackDownload(
    item: DownloadItem,
    savePath: string,
    base: string,
    accountId: string
  ): void {
    const payload = (status: string, extra: Record<string, unknown> = {}): void => {
      this.push('download:event', {
        accountId,
        status,
        filename: base,
        savePath,
        received: item.getReceivedBytes(),
        total: item.getTotalBytes(),
        ...extra
      })
    }

    payload('started')
    let lastLog = Date.now()
    item.on('updated', (_ev, state) => {
      if (state === 'progressing' && !item.isPaused()) payload('progressing')
      // 调试：每秒抽样一次真实进度，确认 total/received 是否符合预期
      if (Date.now() - lastLog >= 1000) {
        lastLog = Date.now()
        console.log(
          `[download] ${state} received=${item.getReceivedBytes()} total=${item.getTotalBytes()}`
        )
      }
    })
    item.once('done', (_ev, state) => {
      payload(state === 'completed' ? 'done' : 'failed')
      console.log(
        `[download] done state=${state} received=${item.getReceivedBytes()} total=${item.getTotalBytes()}`
      )
    })
  }

  private ensureView(id: string): WebContentsView {
    let view = this.views.get(id)
    if (view) return view

    this.evictIfNeeded()
    const ses = this.sessionFor(id)
    this.attachDownloadHandler(ses, id)
    this.onViewSession?.(ses, id)
    view = new WebContentsView({
      webPreferences: {
        session: ses,
        contextIsolation: true,
        preload: ensureFpPreload(),
        additionalArguments: fpPreloadArgs(id)
      }
    })
    this.views.set(id, view)
    this.onViewCreated?.(view.webContents, id)
    // 跟踪页面 URL（豆包是 SPA，会话切换走页内跳转，did-navigate-in-page 也会触发）
    const wc = view.webContents
    attachContextMenu(wc, this.win)
    wc.on('did-navigate', (_e, url) => this.onViewNavigate?.(id, url))
    // did-navigate-in-page 对 iframe 导航同样触发，只认主框，避免 iframe URL 污染会话归属
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (isMainFrame) this.onViewNavigate?.(id, url)
    })
    view.webContents.loadURL(DOUBAO_URL)
    return view
  }

  /** LRU：超过保活上限时销毁最久未用的非激活视图 */
  private evictIfNeeded(): void {
    while (this.views.size >= MAX_ALIVE_VIEWS) {
      let oldestId: string | null = null
      let oldest = Infinity
      for (const [vid] of this.views) {
        if (vid === this.activeId) continue
        const t = this.lastUsed.get(vid) ?? 0
        if (t < oldest) {
          oldest = t
          oldestId = vid
        }
      }
      if (!oldestId) break
      this.detach(oldestId)
    }
  }

  private detach(id: string): void {
    const view = this.views.get(id)
    if (!view) return
    try {
      this.win.contentView.removeChildView(view)
    } catch {
      // ignore
    }
    this.views.delete(id)
    view.webContents.close()
  }

  open(id: string): void {
    if (!this.store.accounts.some((a) => a.id === id)) return
    if (!this.tabs.includes(id)) this.tabs.push(id)
    this.activate(id)
    this.store.touch(id)
    this.kickPresenceCheck() // 打开账号立即检测一次，不等轮询
  }

  activate(id: string): void {
    if (this.activeId && this.activeId !== id) {
      const cur = this.views.get(this.activeId)
      if (cur) {
        try {
          this.win.contentView.removeChildView(cur)
        } catch {
          // ignore
        }
      }
    }
    const view = this.ensureView(id)
    this.lastUsed.set(id, Date.now())
    this.activeId = id
    this.win.contentView.addChildView(view)
    view.setBounds(this.bounds)
    this.win.focusOnWebView?.()
    this.pushTabs()
    this.focusEditorSoon(id)
  }

  /** 切换回账号后自动聚焦豆包聊天输入框；新打开/重建的页面加载后豆包自身会聚焦，无需注入 */
  private focusEditorSoon(id: string): void {
    const view = this.views.get(id)
    if (!view || view.webContents.isDestroyed()) return
    const wc = view.webContents
    if (wc.isLoading()) return
    setTimeout(() => {
      // 期间用户又切走时不再注入，避免把焦点抢到后台页面
      if (this.activeId !== id || wc.isDestroyed()) return
      wc.focus() // 原生键盘焦点先交给该视图，否则页面内 element.focus() 不显示光标
      wc.executeJavaScript(FOCUS_EDITOR_SNIPPET)
        .then((r) => console.log(`[focus-editor] ${id}: ${r}`))
        .catch(() => {})
    }, 120) // 视图已存在：稍等一帧让视图挂回并恢复渲染
  }

  closeTab(id: string): void {
    if (this.views.get(id) && id === this.activeId) {
      this.detach(id)
    } else {
      const v = this.views.get(id)
      if (v) this.detach(id)
    }
    this.tabs = this.tabs.filter((t) => t !== id)
    if (this.activeId === id) {
      this.activeId = this.tabs.length ? this.tabs[this.tabs.length - 1] : null
      if (this.activeId) {
        this.activate(this.activeId)
        return
      }
    }
    this.pushTabs()
  }

  setBounds(r: { x: number; y: number; width: number; height: number }): void {
    this.bounds = r
    if (this.activeId) {
      const view = this.views.get(this.activeId)
      if (view) view.setBounds(r)
    }
  }

  /** 打开窗口内浮层（图片/视频预览）时临时移除当前视图：原生 WebContentsView 永远盖住 DOM 浮层 */
  setOverlay(hidden: boolean): void {
    const view = this.activeId ? this.views.get(this.activeId) : null
    if (!view) return
    try {
      if (hidden) {
        this.win.contentView.removeChildView(view)
      } else {
        this.win.contentView.addChildView(view)
        view.setBounds(this.bounds)
      }
    } catch {
      // ignore
    }
  }

  /** 当前真正可见的视图 webContents：不接受未激活账号，也不创建隐藏临时视图 */
  activeWebContents(id: string): Electron.WebContents | null {
    if (this.activeId !== id) return null
    const view = this.views.get(id)
    return view ? view.webContents : null
  }

  tabsState(): { tabs: { id: string; name: string; color: string }[]; activeId: string | null } {
    const tabs = this.tabs
      .map((id) => this.store.accounts.find((a) => a.id === id))
      .filter((a): a is Account => !!a)
      .map((a) => ({ id: a.id, name: a.name, color: a.color }))
    return { tabs, activeId: this.activeId }
  }

  pushTabs(): void {
    this.push('state:tabs', this.tabsState())
  }

  recentAccounts(n: number): Account[] {
    return [...this.store.accounts]
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .slice(0, n)
  }

  async checkPresence(id: string): Promise<Presence> {
    const t0 = Date.now()
    try {
      const ses = this.sessionFor(id)
      const tPart = Date.now() - t0
      const cookies = await ses.cookies.get({ domain: 'doubao.com' })
      const tCookie = Date.now() - t0
      const now = Date.now() / 1000
      const hit = cookies.find((c) => LOGIN_COOKIES.includes(c.name))
      const p: Presence = !hit ? 'guest' : hit.expirationDate && hit.expirationDate < now ? 'expired' : 'logged'
      console.log(`[presence] ${id}: total=${Date.now() - t0}ms (partition=${tPart}ms cookies=${tCookie - tPart}ms) -> ${p}`)
      return p
    } catch (e) {
      console.log(`[presence] ${id}: ERR after ${Date.now() - t0}ms: ${(e as Error).message}`)
      return 'unknown'
    }
  }

  /** 用账号分区登录态调 passport 接口拉取豆包昵称；未登录 / 会话过期 / 字段缺失时返回 null */
  async fetchNickname(ses: Session): Promise<string | null> {
    try {
      const res = await ses.fetch(USER_INFO_URL, {
        headers: { referer: DOUBAO_URL, accept: 'application/json, text/plain, */*' },
        cache: 'no-store',
        signal: AbortSignal.timeout(8000)
      })
      if (!res.ok) return null
      const body = (await res.json()) as { data?: Record<string, unknown> }
      const data = body?.data
      if (!data || typeof data !== 'object') return null
      if (data.name === 'session_expired') return null
      // passport 返回字段依登录方式而异，按候选顺序宽容取值
      for (const key of ['nickname', 'screen_name', 'user_name', 'remark_name', 'name']) {
        const v = data[key]
        if (typeof v === 'string' && v.trim() && v !== 'session_expired') return v.trim()
      }
      return null
    } catch {
      return null
    }
  }

  /** logged 且尚无昵称时拉取一次；force 用于登录态刚变化时无视缓存与退避强制刷新 */
  private async refreshNickname(id: string, force = false): Promise<void> {
    const acc = this.store.accounts.find((a) => a.id === id)
    if (!acc) return
    if (this.nickFetching.has(id)) return
    if (!force && acc.nickname) return
    if (!force && (this.nickFailedUntil.get(id) ?? 0) > Date.now()) return
    this.nickFetching.add(id)
    try {
      const nickname = await this.fetchNickname(this.sessionFor(id))
      if (nickname) {
        this.store.setNickname(id, nickname)
        this.push('state:accounts', this.store.accounts)
      } else {
        this.nickFailedUntil.set(id, Date.now() + NICK_RETRY_MS)
      }
    } finally {
      this.nickFetching.delete(id)
    }
  }

  /** 即时检测入口：cookie 变化 / 打开账号后触发，300ms 防抖合并连续触发 */
  private kickPresenceCheck(): void {
    if (this.presenceKickTimer) return
    this.presenceKickTimer = setTimeout(() => {
      this.presenceKickTimer = null
      void this.runPresenceCheck?.()
    }, 300)
  }

  /** 监听分区登录 Cookie 写入：登录成功（sessionid 落盘）立即刷新状态并强制拉昵称 */
  private attachCookieWatcher(id: string): void {
    const ses = this.sessionFor(id)
    const flag = ses as Session & { __presenceWatch?: boolean }
    if (flag.__presenceWatch) return
    flag.__presenceWatch = true
    ses.cookies.on('changed', (_e, cookie, _cause, removed) => {
      if (removed || !LOGIN_COOKIES.includes(cookie.name)) return
      this.kickPresenceCheck()
      void this.refreshNickname(id, true)
    })
  }

  /** 渲染进程挂载后主动拉取，弥补启动早期推送早于订阅导致的丢失 */
  currentPresence(): Record<string, Presence> {
    return this.lastPresence
  }

  startPresencePolling(onResult: (p: Record<string, Presence>) => void): void {
    const run = async () => {
      const t0 = Date.now()
      // 最近使用的账号优先检测，先发起先完成先显示
      const sorted = [...this.store.accounts].sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      await Promise.all(
        sorted.map(async (a) => {
          this.attachCookieWatcher(a.id)
          const p = await this.checkPresence(a.id)
          this.lastPresence[a.id] = p
          onResult({ [a.id]: p }) // 单账号完成即推送，不等最慢的账号（渲染层增量合并）
          if (p === 'logged') void this.refreshNickname(a.id)
        })
      )
      console.log(`[presence] round(${sorted.length} accounts) done in ${Date.now() - t0}ms`)
    }
    this.runPresenceCheck = run
    void run()
    setInterval(run, 30_000)
  }
}
