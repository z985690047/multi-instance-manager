import { app, BrowserWindow, ipcMain, net, shell } from 'electron'
import { autoUpdater } from 'electron-updater'
import { appendFileSync, createWriteStream, renameSync, rmSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'
import { IS_WIN } from './platform'

/**
 * 应用在线更新（方案 B）：
 * - 检查正源为更新服务器上的 version.json（版本号 + 更新说明 + 各平台安装包信息）
 * - Windows：electron-updater（generic provider，latest.yml + SHA512）静默下载自动安装
 * - macOS：ad-hoc 签名无法走 electron-updater 的替换安装，自研下载 dmg（进度 + SHA512
 *   校验）后 shell.openPath 打开安装包，由用户拖拽覆盖完成安装
 */

/** 更新清单地址（publish.sh 发布时生成） */
const UPDATE_MANIFEST_URL = 'https://nas.hnluchuan.com:18899/updates/version.json'
/** 启动后首次检查延迟 */
const FIRST_CHECK_DELAY_MS = 30_000
/** 定时检查间隔：6 小时 */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
/** 清单请求超时 */
const MANIFEST_TIMEOUT_MS = 10_000
/** 下载进度推送节流间隔（毫秒） */
const PROGRESS_EMIT_MS = 400

export type UpdateStatus =
  | 'idle' // 未检查或上次自动检查失败（静默）
  | 'checking'
  | 'none' // 已是最新
  | 'available' // 发现新版本，等待用户下载
  | 'downloading'
  | 'ready' // mac：dmg 已下载校验通过，待打开安装
  | 'downloaded' // Windows：electron-updater 下载完成，待重启安装
  | 'error'

export interface UpdateSnapshot {
  status: UpdateStatus
  current: string
  latest: string | null
  notes: string | null
  received: number
  total: number
  error: string | null
}

interface PlatformUpdate {
  url: string
  /** 文件 SHA512（base64，与 electron-updater latest.yml 一致） */
  sha512: string
  size: number
}

interface UpdateManifest {
  version: string
  notes?: string
  pub_date?: string
  win?: PlatformUpdate
  'mac-arm64'?: PlatformUpdate
  'mac-x64'?: PlatformUpdate
}

/** 平台在 version.json 中的键 */
function platKey(): 'win' | 'mac-arm64' | 'mac-x64' {
  return IS_WIN ? 'win' : (`mac-${process.arch}` as 'mac-arm64' | 'mac-x64')
}

/** 语义化版本数字比较：>0 表示 a 更新；预发布段忽略 */
function cmpVersion(a: string, b: string): number {
  const pa = String(a || '')
    .split('-')[0]
    .split('.')
    .map((x) => parseInt(x, 10) || 0)
  const pb = String(b || '')
    .split('-')[0]
    .split('.')
    .map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
  }
  return 0
}

export class UpdateManager {
  private emit: (snap: UpdateSnapshot) => void
  private snap: UpdateSnapshot
  private timer: NodeJS.Timeout | null = null
  /** 启动首查失败后的重试定时器（网络未就绪时自动检查是静默的，需重试到查到为止） */
  private startupRetry: NodeJS.Timeout | null = null
  private manifest: UpdateManifest | null = null
  /** 清单/检查请求进行中标记（防并发） */
  private checking = false
  /** mac 已下载并校验通过的 dmg 路径 */
  private dmgPath: string | null = null
  /** electron-updater 事件监听是否已挂载 */
  private winUpdatersWired = false
  private lastProgressEmit = 0

  constructor(emit: (snap: UpdateSnapshot) => void) {
    this.emit = emit
    this.snap = {
      status: 'idle',
      current: app.getVersion(),
      latest: null,
      notes: null,
      received: 0,
      total: 0,
      error: null
    }
  }

  snapshot(): UpdateSnapshot {
    return { ...this.snap }
  }

  private set(patch: Partial<UpdateSnapshot>): void {
    this.snap = { ...this.snap, ...patch }
    this.emit(this.snapshot())
  }

  private log(msg: string): void {
    try {
      appendFileSync(
        join(app.getPath('userData'), 'update-debug.log'),
        `[${new Date().toISOString()}] ${msg}\n`
      )
    } catch {
      // 日志写失败不影响功能
    }
  }

  /** 启动定时检查：30 秒首查（失败按 90s/4min/10min 重试）+ 每 6 小时兜底；仅打包环境生效 */
  startSchedule(): void {
    if (!app.isPackaged || this.timer) return
    this.timer = setInterval(() => void this.check(false), CHECK_INTERVAL_MS)
    // 自动检查失败静默（用户无感），刚启动 30 秒时网络可能未就绪，需重试，
    // 否则首查失败后要等 6 小时才能感知到期间发布的新版本
    const delays = [FIRST_CHECK_DELAY_MS, 90_000, 240_000, 600_000]
    let i = 0
    const run = (): void => {
      void this.check(false).then((snap) => {
        if (snap.status !== 'idle' && snap.status !== 'error') {
          this.clearStartupRetry()
          return
        }
        i++
        if (i < delays.length) this.startupRetry = setTimeout(run, delays[i] - delays[i - 1])
      })
    }
    this.startupRetry = setTimeout(run, delays[0])
  }

  private clearStartupRetry(): void {
    if (this.startupRetry) clearTimeout(this.startupRetry)
    this.startupRetry = null
  }

  stopSchedule(): void {
    this.clearStartupRetry()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** 检查更新。manual=false 为自动检查：失败保持静默（status 回 idle） */
  async check(manual: boolean): Promise<UpdateSnapshot> {
    // 下载中/已就绪态无需再检查
    if (this.checking || ['downloading', 'ready', 'downloaded'].includes(this.snap.status)) {
      return this.snapshot()
    }
    if (!app.isPackaged) {
      if (manual) this.set({ status: 'error', error: '开发模式下不可用，请打包后验证' })
      return this.snapshot()
    }
    this.checking = true
    if (manual) this.set({ status: 'checking', error: null })
    try {
      const res = await net.fetch(UPDATE_MANIFEST_URL, {
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS)
      })
      if (!res.ok) throw new Error(`服务器返回 HTTP ${res.status}`)
      const m = (await res.json()) as UpdateManifest
      if (!m || typeof m.version !== 'string') throw new Error('更新清单格式错误')
      this.manifest = m
      this.log(`check: local=${app.getVersion()} remote=${m.version} manual=${manual}`)
      if (cmpVersion(m.version, app.getVersion()) > 0) {
        this.set({
          status: 'available',
          latest: m.version,
          notes: m.notes ?? null,
          received: 0,
          total: m[platKey()]?.size ?? 0,
          error: null
        })
      } else {
        this.set({ status: 'none', latest: null, notes: null, error: null, received: 0, total: 0 })
      }
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.name === 'TimeoutError'
            ? '检查更新超时，请检查网络'
            : err.message
          : String(err)
      this.log(`check failed: ${msg} manual=${manual}`)
      if (manual) this.set({ status: 'error', error: msg })
      else if (this.snap.status !== 'idle') this.set({ status: 'idle' })
    } finally {
      this.checking = false
    }
    return this.snapshot()
  }

  /** 开始下载新版本：Windows 走 electron-updater；mac 自研下载 dmg */
  async download(): Promise<UpdateSnapshot> {
    if (!app.isPackaged) {
      this.set({ status: 'error', error: '开发模式下不可用，请打包后验证' })
      return this.snapshot()
    }
    if (this.snap.status !== 'available' && this.snap.status !== 'error') return this.snapshot()
    if (IS_WIN) return this.downloadWin()
    return this.downloadMac()
  }

  /** electron-updater：autoDownload 开启后 checkForUpdates 即自动下载并校验（latest.yml SHA512） */
  private async downloadWin(): Promise<UpdateSnapshot> {
    this.wireWinUpdaters()
    this.set({ status: 'downloading', received: 0, total: this.snap.total, error: null })
    try {
      await autoUpdater.checkForUpdates()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log(`win download failed: ${msg}`)
      this.set({ status: 'error', error: `下载失败：${msg}` })
    }
    return this.snapshot()
  }

  private wireWinUpdaters(): void {
    if (this.winUpdatersWired) return
    this.winUpdatersWired = true
    autoUpdater.autoDownload = true
    // 下载完成即开始静默安装；即使用户没点「重启安装」，退出应用时也会自动装
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('download-progress', (p) => {
      const now = Date.now()
      if (now - this.lastProgressEmit < PROGRESS_EMIT_MS) return
      this.lastProgressEmit = now
      this.set({ status: 'downloading', received: p.transferred, total: p.total })
    })
    autoUpdater.on('update-downloaded', () => {
      this.log('win update downloaded')
      this.set({ status: 'downloaded', error: null })
    })
    autoUpdater.on('error', (e) => {
      const msg = e instanceof Error ? e.message : String(e)
      this.log(`win updater error: ${msg}`)
      this.set({ status: 'error', error: `更新出错：${msg}` })
    })
  }

  /** mac：net.fetch 流式下载 dmg 到系统下载目录，SHA512 校验通过后标记 ready */
  private async downloadMac(): Promise<UpdateSnapshot> {
    const info = this.manifest?.[platKey()]
    if (!info?.url) {
      this.set({ status: 'error', error: '更新包信息缺失，请稍后重试' })
      return this.snapshot()
    }
    this.set({ status: 'downloading', received: 0, total: info.size ?? 0 })
    const dest = join(app.getPath('downloads'), basename(new URL(info.url).pathname))
    const part = `${dest}.part`
    this.log(`mac download start: ${info.url}`)
    try {
      const res = await net.fetch(info.url)
      if (!res.ok || !res.body) throw new Error(`服务器返回 HTTP ${res.status}`)
      const total = Number(res.headers.get('content-length')) || info.size || 0
      const hash = createHash('sha512')
      const out = createWriteStream(part)
      let received = 0
      let lastEmit = 0
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = Buffer.from(value)
        if (!out.write(buf)) await new Promise<void>((ok) => out.once('drain', ok))
        hash.update(buf)
        received += buf.byteLength
        const now = Date.now()
        if (now - lastEmit >= PROGRESS_EMIT_MS) {
          lastEmit = now
          this.set({ status: 'downloading', received, total })
        }
      }
      await new Promise<void>((ok, bad) => {
        out.on('error', bad)
        out.end(() => ok())
      })
      if (info.sha512 && hash.digest('base64') !== info.sha512) {
        throw new Error('SHA512 校验失败：文件不完整或已被篡改')
      }
      renameSync(part, dest)
      this.dmgPath = dest
      this.log(`mac download ok: ${dest} (${received} bytes)`)
      this.set({ status: 'ready', received, total: statSync(dest).size, error: null })
    } catch (err) {
      try {
        rmSync(part, { force: true })
      } catch {
        // ignore
      }
      const msg = err instanceof Error ? err.message : String(err)
      this.log(`mac download failed: ${msg}`)
      this.set({ status: 'error', error: `下载失败：${msg}` })
    }
    return this.snapshot()
  }

  /** 执行安装：Windows 静默安装并重启；mac 打开已下载的 dmg 引导拖拽 */
  install(): void {
    if (IS_WIN && this.snap.status === 'downloaded') {
      this.log('quitAndInstall')
      app.isQuitting = true
      // quitAndInstall 会先拉起 NSIS 静默安装器再退出应用；安装器启动后立刻做
      // 「应用是否在运行」检查，应用退出太慢（主窗口挂多个 WebContentsView，
      // 关闭耗时）会触发安装器静默中止——表现是点了没反应，手动退出后才装上。
      // 先立即销毁全部窗口（绕过「隐藏到托盘」的 close 拦截），让应用在安装器
      // 检查前就退出，消除竞态。
      const wins = BrowserWindow.getAllWindows()
      this.log(`destroy ${wins.length} window(s) before install`)
      for (const w of wins) {
        if (!w.isDestroyed()) w.destroy()
      }
      autoUpdater.quitAndInstall(true, true)
      return
    }
    if (!IS_WIN && this.snap.status === 'ready' && this.dmgPath) {
      this.log(`open dmg: ${this.dmgPath}`)
      void shell.openPath(this.dmgPath)
      // 安装包已交付用户，打开 dmg 后自动退出应用；拖拽覆盖安装后重新打开即新版本
      this.set({ status: 'idle', latest: null, notes: null, received: 0, total: 0, error: null })
      app.isQuitting = true
      setTimeout(() => app.quit(), 1500) // 给 Finder 挂载 dmg 留一点时间
    }
  }
}

/** 更新相关 IPC：主窗口 toast 与设置页「关于」共用 */
export function registerUpdaterIpc(m: UpdateManager): void {
  ipcMain.handle('update:check', () => m.check(true))
  ipcMain.handle('update:status', () => m.snapshot())
  ipcMain.handle('update:download', () => m.download())
  ipcMain.handle('update:install', () => m.install())
}
