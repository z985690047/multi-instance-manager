import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, protocol, shell } from 'electron'
import { doubaoSession } from './ua'
import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { AccountStore, PhraseStore, SettingsStore, type Account } from './store'
import { ViewManager, type Presence } from './manager'
import { createTray, setTrayAlert, setTrayOpenHandler } from './tray'
import { ArtifactManager } from './artifacts'
import { AttachmentManager, PASTE_TEXT_INTO_EDITOR } from './attach'
import { IS_MAC } from './platform'

// electron.d.ts 里 App 是全局命名空间 Electron 下的接口（模块 'electron' 只是
// `export = Electron.CrossProcessExports`），所以必须合并到 Electron.App，
// 不能在模块里重新声明 interface App（会与已导出的 type App 别名重名）。
declare global {
  namespace Electron {
    interface App {
      isQuitting?: boolean
    }
  }
}

// 用户可见名称统一为中文；必须在 app ready 前设置，否则菜单栏/关于面板仍会用旧名
app.setName('豆包多开管理器')
// Windows 的系统 Toast 通知要求进程有 AppUserModelID，且要与 NSIS 安装器在开始菜单
// 注册的 appId 一致，通知才能正确归属到「豆包多开管理器」（dev 模式下否则归属 Electron）
if (process.platform === 'win32') {
  app.setAppUserModelId('com.doubao.multi-manager')
}
// Chromium 内置 UI（拼写检查词典、表单校验提示等）统一切为中文；--lang 必须在
// app ready 前追加，晚了不会生效。注意 macOS 上菜单与 confirm/alert 的按钮文字
// 是硬编码英文，不受此开关影响（菜单已自建中文，确认框改走主进程对话框）
app.commandLine.appendSwitch('lang', 'zh-CN')
// 关键：productName 改动会让默认 userData 变成 ~/Library/Application Support/豆包多开管理器。
// 显式固定回旧目录，保证 accounts.json、persist 登录态分区与日志全部沿用
app.setPath('userData', join(app.getPath('appData'), 'doubao-multi-manager'))
if (IS_MAC) {
  app.setAboutPanelOptions({
    applicationName: '豆包多开管理器',
    applicationVersion: app.getVersion()
  })
}

// 视频代理协议：须在 app ready 前注册特权
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'artifactstream',
    privileges: { standard: true, stream: true, supportFetchAPI: true }
  }
])

let win: BrowserWindow | null = null
let settingsWin: BrowserWindow | null = null
let store: AccountStore
let phrases: PhraseStore
let settingsStore: SettingsStore
let manager: ViewManager
let artifacts: ArtifactManager
let attachment: AttachmentManager
let streamLog: string

function dlog(s: string): void {
  try {
    appendFileSync(streamLog, `${new Date().toISOString()} ${s}\n`)
  } catch {
    // ignore
  }
}

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: '豆包多开管理器',
    // 两端都用无边框窗口：macOS 用系统红绿灯，Windows 用渲染层的 .win-controls
    frame: false,
    titleBarStyle: IS_MAC ? 'hiddenInset' : undefined,
    trafficLightPosition: IS_MAC ? { x: 16, y: 14 } : undefined,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js')
    }
  })

  w.once('ready-to-show', () => w.show())

  // 窗口聚焦后停止新产物提醒的闪烁（Windows 任务栏/托盘、macOS Dock 角标与弹跳）
  w.on('focus', () => {
    setTrayAlert(false)
    w.flashFrame(false)
    clearDockAttention()
  })

  // 关闭 = 隐藏到托盘
  w.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault()
      w.hide()
    }
  })

  // 注意：不能依赖 app.isPackaged（本机 dev 启动时会被误判为 true），
  // ELECTRON_RENDERER_URL 只有 electron-vite dev 会注入，生产构建不存在该变量
  if (process.env['ELECTRON_RENDERER_URL']) {
    w.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    w.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return w
}

/** 设置窗口：独立 BrowserWindow（模态挂主窗口），原生窗口天然盖住豆包 WebContentsView，主窗口 DOM 无需 overlay hack */
function createSettingsWindow(): void {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show()
    settingsWin.focus()
    return
  }
  const parent = win && !win.isDestroyed() ? win : null
  const [px, py] = parent ? parent.getPosition() : [0, 0]
  const [pw, ph] = parent ? parent.getSize() : [1320, 840]
  const sw = 660
  const sh = 560
  const w = new BrowserWindow({
    parent: parent ?? undefined,
    modal: !!parent,
    x: px + Math.round((pw - sw) / 2),
    y: py + Math.round((ph - sh) / 2),
    width: sw,
    height: sh,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    // 无边框且不带红绿灯（设置窗口只需关闭，有 × 和 Esc），标题栏可整体用于拖动
    frame: false,
    title: '设置',
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js')
    }
  })
  settingsWin = w
  w.on('closed', () => {
    settingsWin = null
  })
  w.once('ready-to-show', () => w.show())
  w.setMenu(null)
  // 同一渲染入口，用 hash 路由区分：#settings 只渲染设置面板
  if (process.env['ELECTRON_RENDERER_URL']) {
    void w.loadURL(process.env['ELECTRON_RENDERER_URL'] + '/#settings')
  } else {
    void w.loadFile(join(__dirname, '../renderer/index.html'), { hash: 'settings' })
  }
}

function push(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

// macOS Dock 提醒：未读新产物角标计数 + 图标弹跳；窗口聚焦即清除
let dockBounceId = -1
let dockBadgeCount = 0

function getDock(): Electron.Dock | undefined {
  return process.platform === 'darwin' ? app.dock : undefined
}

function clearDockAttention(): void {
  const dock = getDock()
  if (!dock) return
  dockBadgeCount = 0
  dock.setBadge('')
  if (dockBounceId >= 0) {
    dock.cancelBounce(dockBounceId)
    dockBounceId = -1
  }
}

function registerIpc(): void {
  ipcMain.handle('accounts:list', () => store.accounts)
  ipcMain.handle('presence:get', () => manager.currentPresence())
  ipcMain.handle('accounts:add', (_e, name: string) => {
    const acc = store.add(name)
    push('state:accounts', store.accounts)
    manager.open(acc.id)
    return acc
  })
  ipcMain.handle('accounts:rename', (_e, p: { id: string; name: string }) => {
    store.rename(p.id, p.name)
    push('state:accounts', store.accounts)
    manager.pushTabs()
  })
  ipcMain.handle('accounts:delete', async (_e, id: string) => {
    manager.closeTab(id)
    // 先摘除账号让 UI 立即响应，分区数据（Cookie/缓存量大，清理可能秒级）放后台不阻塞
    store.remove(id)
    push('state:accounts', store.accounts)
    void manager.destroySessionData(id).catch(() => {})
  })
  ipcMain.handle('accounts:open', (_e, id: string) => manager.open(id))
  ipcMain.handle('tabs:close', (_e, id: string) => manager.closeTab(id))
  ipcMain.handle('tabs:list', () => manager.tabsState())
  ipcMain.handle('view:overlay', (_e, hidden: boolean) => manager.setOverlay(hidden))
  ipcMain.handle('artifacts:list', () => artifacts.list())
  ipcMain.handle('artifacts:download', (_e, id: string) => artifacts.download(id))
  ipcMain.on('artifacts:clear', () => artifacts.clear())
  // 渲染层确认框：window.confirm 在 Electron 里按钮文字是硬编码英文（不受 --lang 影响），
  // 改用主进程原生对话框，按钮文字显式中文
  ipcMain.handle('app:confirm', async (_e, message: string) => {
    const target = BrowserWindow.fromWebContents(_e.sender) ?? win
    if (!target) return false
    const { response } = await dialog.showMessageBox(target, {
      type: 'none',
      message,
      buttons: ['取消', '确定'],
      defaultId: 1,
      cancelId: 0,
      noLink: true
    })
    return response === 1
  })
  ipcMain.handle(
    'attach:from-url',
    (_e, p: { accountId: string; url: string; target?: 'chat' | 'task' }) =>
      attachment.attachFromUrl(p.accountId, p.url, p.target)
  )
  ipcMain.on('attach:cancel', (_e, accountId: string) => attachment.cancel(accountId))
  // 快捷短语：全局一份存储，注入复用同步文件的纯文本粘贴脚本
  ipcMain.handle('phrases:list', () => phrases.phrases)
  ipcMain.handle('phrases:add', (_e, text: string) => {
    const t = String(text ?? '').replace(/\r\n/g, '\n').trim()
    return t ? phrases.add(t) : null
  })
  ipcMain.handle('phrases:update', (_e, p: { id: string; text: string }) => {
    const t = String(p?.text ?? '').replace(/\r\n/g, '\n').trim()
    return t ? phrases.update(p.id, t) : null
  })
  ipcMain.handle('phrases:delete', (_e, id: string) => phrases.remove(id))
  ipcMain.handle('phrases:insert', async (_e, p: { accountId: string; text: string }) => {
    const wc = manager.activeWebContents(p?.accountId ?? '')
    if (!wc || wc.isDestroyed()) return { status: 'no-view' }
    // 按设置面板的快捷短语规则注入：写入位置 + 是否自动发送
    const { mode, autoSend } = settingsStore.settings.phrase
    const expr = `(${PASTE_TEXT_INTO_EDITOR})(${JSON.stringify(String(p?.text ?? ''))}, ${JSON.stringify(mode)}, ${autoSend})`
    try {
      const result = (await wc.executeJavaScript(expr, true)) as unknown
      if (result && typeof result === 'object') return { autoSend, ...result }
      return { status: String(result) }
    } catch (err) {
      return { status: 'error', error: String(err) }
    }
  })
  // 设置：同步文件命名规则 + 快捷短语填入规则；get 附带 version 供「关于」展示
  ipcMain.handle('settings:get', () => ({ ...settingsStore.settings, version: app.getVersion() }))
  ipcMain.handle('settings:set-naming', (_e, n: { mode?: string; custom?: string }) => {
    const mode =
      n?.mode === 'prefix' || n?.mode === 'dated' || n?.mode === 'custom' ? n.mode : 'filename'
    const custom =
      typeof n?.custom === 'string' ? n.custom.replace(/[\r\n]/g, '').trim().slice(0, 100) : ''
    return settingsStore.update({ mode, custom })
  })
  ipcMain.handle('settings:set-phrase', (_e, ps: { mode?: string; autoSend?: boolean }) => {
    const mode =
      ps?.mode === 'prepend' || ps?.mode === 'replace' ? ps.mode : 'append'
    return settingsStore.updatePhrase({ mode, autoSend: ps?.autoSend === true })
  })
  // 设置窗口：独立 BrowserWindow，主窗口里只发起打开/关闭
  ipcMain.handle('settings:open', () => {
    createSettingsWindow()
  })
  ipcMain.handle('settings:close', () => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close()
  })
  ipcMain.on('view:bounds', (_e, r: { x: number; y: number; width: number; height: number }) => {
    manager.setBounds(r)
  })
  ipcMain.on('download:reveal', (_e, p: string) => {
    if (p) shell.showItemInFolder(p)
  })
  ipcMain.on('win:control', (_e, action: 'min' | 'max' | 'close') => {
    if (!win) return
    if (action === 'min') win.minimize()
    else if (action === 'max') win.isMaximized() ? win.unmaximize() : win.maximize()
    else if (action === 'close') win.close()
  })
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) {
      win.show()
      win.focus()
    }
  })

  app.whenReady().then(() => {
    // 开发模式 Dock 显示自定义图标；打包后由 icon.icns 生效
    if (IS_MAC && !app.isPackaged && app.dock) {
      const devIcon = join(__dirname, '../../build/icon.png')
      if (existsSync(devIcon)) app.dock.setIcon(devIcon)
    }
    // Electron 默认菜单的 role 文本是硬编码英文（运行时实测：locale 为 zh-CN 仍显示
    // About Electron/Undo/Reload），--lang 与系统语言都影响不了它，只能自建菜单显式覆盖
    // 中文 label，role 的行为与快捷键保留。Windows/Linux 打包后仍去掉菜单栏。
    if (IS_MAC || !app.isPackaged) {
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          {
            label: app.name,
            submenu: [
              { role: 'about', label: `关于 ${app.name}` },
              { type: 'separator' },
              { role: 'services', label: '服务' },
              { type: 'separator' },
              { role: 'hide', label: `隐藏 ${app.name}` },
              { role: 'hideOthers', label: '隐藏其他' },
              { role: 'unhide', label: '全部显示' },
              { type: 'separator' },
              { role: 'quit', label: `退出 ${app.name}` }
            ]
          },
          {
            label: '文件',
            submenu: [{ role: 'close', label: '关闭窗口' }]
          },
          {
            label: '编辑',
            submenu: [
              { role: 'undo', label: '撤销' },
              { role: 'redo', label: '重做' },
              { type: 'separator' },
              { role: 'cut', label: '剪切' },
              { role: 'copy', label: '拷贝' },
              { role: 'paste', label: '粘贴' },
              { role: 'selectAll', label: '全选' }
            ]
          },
          {
            label: '视图',
            submenu: [
              { role: 'reload', label: '刷新' },
              { role: 'forceReload', label: '强制刷新' },
              { role: 'toggleDevTools', label: '切换开发者工具' },
              { type: 'separator' },
              { role: 'resetZoom', label: '实际大小' },
              { role: 'zoomIn', label: '放大' },
              { role: 'zoomOut', label: '缩小' },
              { type: 'separator' },
              { role: 'togglefullscreen', label: '进入全屏' }
            ]
          },
          {
            label: '窗口',
            submenu: [
              { role: 'minimize', label: '最小化' },
              { role: 'zoom', label: '缩放' },
              { type: 'separator' },
              { role: 'front', label: '前置全部窗口' }
            ]
          }
        ])
      )
    } else {
      Menu.setApplicationMenu(null)
    }
    store = new AccountStore(app.getPath('userData'))
    phrases = new PhraseStore(app.getPath('userData'))
    settingsStore = new SettingsStore(app.getPath('userData'))
    streamLog = join(app.getPath('userData'), 'stream-debug.log')
    win = createWindow()
    manager = new ViewManager(win, store, push)
    artifacts = new ArtifactManager(push, app.getPath('userData'), (item) => {
      // 系统通知只补「窗口不在前台」的场景；前台时渲染层 toast 已经提醒过了
      if (win && !win.isDestroyed() && win.isFocused()) return
      const acc = store.accounts.find((a) => a.id === item.accountId)
      const n = new Notification({
        title: item.kind === 'video' ? '新视频已生成' : '新图片已生成',
        body: `${acc?.name ?? '豆包账号'} · ${item.filename}`,
        silent: false
      })
      n.on('click', () => {
        if (win && !win.isDestroyed()) {
          if (win.isMinimized()) win.restore()
          win.show()
          win.focus()
        }
      })
      n.show()
      // Windows 追加：任务栏按钮闪烁 + 托盘图标闪烁，窗口聚焦后自动停止
      if (process.platform === 'win32' && win && !win.isDestroyed()) {
        win.flashFrame(true)
        setTrayAlert(true)
      }
      // macOS 追加：Dock 角标累计未读数 + 图标弹跳，窗口聚焦后清除
      const dock = getDock()
      if (dock) {
        dockBadgeCount += 1
        dock.setBadge(String(dockBadgeCount))
        if (dockBounceId < 0) dockBounceId = dock.bounce()
      }
    })
    manager.onViewSession = (ses, id) => artifacts.attach(ses, id)
    manager.onViewCreated = (wc, id) => artifacts.attachView(wc, id)
    attachment = new AttachmentManager(
      push,
      (id) => manager.activeWebContents(id),
      app.getPath('userData'),
      () => settingsStore.settings.naming
    )

    // 视频代理：artifactstream://v/<item.id>，经对应账号 session 转发，透传 Range 支持拖动
    protocol.handle('artifactstream', async (req) => {
      let status = 500
      try {
        const id = decodeURIComponent(new URL(req.url).pathname.replace(/^\//, ''))
        const item = artifacts.get(id)
        dlog(`req ${req.url} -> ${id} ${item ? item.kind : 'NOT FOUND'}`)
        if (!item) return new Response('not found', { status: 404 })
        // 视频：主进程单条流下载到本地缓存，预览与下载共用同一条流。
        // 直接让渲染进程直连上游时，<video> 缓冲够了就停止读取，未消费的响应体会占满
        // HTTP/2 连接级流控窗口，同域后续请求（预览续读、下载）连响应头都拿不到，
        // 最终 net::ERR_HTTP2_PROTOCOL_ERROR（探针已验证）。
        if (item.kind === 'video') {
          // ?thumb=1 是列表首帧封面：只取文件头，不触发整段缓存
          const thumb = new URL(req.url).searchParams.get('thumb') === '1'
          const res = thumb
            ? await artifacts.serveThumb(item)
            : await artifacts.serveVideo(item, req.headers.get('range'))
          status = res.status
          dlog(
            `${thumb ? 'thumb' : 'video cache'} status=${status} range=${req.headers.get('range') ?? 'none'}`
          )
          return res
        }
        const ses = doubaoSession(item.accountId)
        const headers: Record<string, string> = {}
        const res = await ses.fetch(item.url, { headers })
        status = res.status
        dlog(`upstream status=${status} ct=${res.headers.get('content-type')} cl=${res.headers.get('content-length')}`)
        const resHeaders = new Headers()
        for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
          const v = res.headers.get(k)
          if (v) resHeaders.set(k, v)
        }
        if (!resHeaders.has('accept-ranges')) resHeaders.set('accept-ranges', 'bytes')
        return new Response(res.body, { status: res.status, headers: resHeaders })
      } catch (err) {
        dlog(`error: ${String(err)}`)
        return new Response(String(err), { status: 502 })
      } finally {
        dlog(`done status=${status}`)
      }
    })

    registerIpc()
    createTray(() => {
      if (!win) return
      win.isVisible() && !win.isMinimized() ? win.hide() : (win.show(), win.focus())
    }, () => manager.recentAccounts(5))
    setTrayOpenHandler((id) => {
      manager.open(id)
      win?.show()
      win?.focus()
    })
    manager.startPresencePolling((p: Record<string, Presence>) => push('state:presence', p))
  })

  app.on('activate', () => {
    if (win) {
      win.show()
    }
  })

  app.on('before-quit', () => {
    app.isQuitting = true
  })

  app.on('window-all-closed', () => {
    // 托盘常驻：不退出
  })
}
