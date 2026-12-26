export interface Account {
  id: string
  name: string
  color: string
  createdAt: number
  lastActiveAt: number
  /** 豆包侧登录昵称（passport 接口拉取，可能为空） */
  nickname?: string
}

export type Presence = 'logged' | 'guest' | 'expired' | 'unknown'

export interface TabInfo {
  tabs: { id: string; name: string; color: string }[]
  activeId: string | null
}

export interface DownloadEvent {
  accountId: string
  status: 'started' | 'progressing' | 'done' | 'failed'
  filename: string
  savePath: string
  received: number
  total: number
}

export interface ArtifactItem {
  id: string
  accountId: string
  kind: 'image' | 'video'
  url: string
  filename: string
  time: number
  size: number
  thumb?: string
  thumbSrc?: string
  prompt?: string
  convId?: string
  /** convId 是媒体通道按「账号当前浏览会话」猜的（接口通道再次捕获到同一产物时会纠正） */
  convGuessed?: boolean
  projectId?: string
  projectName?: string
}

export interface AttachEvent {
  id: string
  accountId: string
  status: 'switching' | 'downloading' | 'injecting' | 'done' | 'failed'
  filename?: string
  received?: number
  total?: number
  reason?: string
  filePath?: string
}

export interface Phrase {
  id: string
  text: string
  createdAt: number
}

/** 快捷短语注入结果（复用同步文件的粘贴脚本返回结构） */
export interface PhraseInsertResult {
  status: 'ok' | 'no-editor' | 'no-effect' | 'no-view' | 'error' | string
  via?: string
  error?: string
  before?: number
  after?: number
  /** 本次是否执行了自动发送（来自设置） */
  autoSend?: boolean
  /** 自动发送是否确认成功（以输入框被清空为判定） */
  sent?: boolean
}

export type NamingMode = 'filename' | 'prefix' | 'dated' | 'custom'

export interface NamingSettings {
  mode: NamingMode
  /** mode=custom 时的自定义模板，占位符形如 {filename} */
  custom: string
}

/** 短语写入输入框的位置：append 末尾 / prepend 开头 / replace 清空后写入 */
export type PhraseInsertMode = 'append' | 'prepend' | 'replace'

/** 快捷短语填入豆包输入框的规则 */
export interface PhraseSettings {
  mode: PhraseInsertMode
  /** 填入成功后模拟回车自动发送 */
  autoSend: boolean
}

export interface AppSettings {
  naming: NamingSettings
  phrase: PhraseSettings
  auth: AuthSettings
  /** 每次下载前弹「另存为」询问保存位置；默认关=静默存下载目录 */
  askDownloadPath: boolean
  /** 静默下载的保存目录；空=系统「下载」目录 */
  downloadDir: string
  /** 应用版本（settings:get 附带，供「关于」展示） */
  version?: string
}

/** 激活结果：ok=false 时 error 为可直接展示的失败原因 */
export interface ActivationResult {
  ok: boolean
  code?: string
  error?: string
}

/** 激活门禁状态 */
export interface AuthStatus {
  activated: boolean
  code: string | null
}

/** 项目提醒白名单（按项目名手动添加）：enabled = accountId -> 项目名列表；notifyAll=总开关（开=项目里全部提醒） */
export interface NotifyProjectsData {
  notifyAll: boolean
  enabled: Record<string, string[]>
}

/** 在线更新状态快照（update:event 全量推送 + update:status 拉取） */
export interface UpdateSnapshot {
  status: 'idle' | 'checking' | 'none' | 'available' | 'downloading' | 'ready' | 'downloaded' | 'error'
  current: string
  latest: string | null
  notes: string | null
  received: number
  total: number
  error: string | null
}

export interface Api {
  platform: NodeJS.Platform | string
  listAccounts(): Promise<Account[]>
  getPresence(): Promise<Record<string, Presence>>
  addAccount(name: string): Promise<Account>
  renameAccount(id: string, name: string): Promise<void>
  deleteAccount(id: string): Promise<void>
  openAccount(id: string): Promise<void>
  closeTab(id: string): Promise<void>
  getTabs(): Promise<TabInfo>
  setOverlay(hidden: boolean): Promise<void>
  listArtifacts(): Promise<ArtifactItem[]>
  downloadArtifact(id: string): Promise<boolean>
  clearArtifacts(): void
  confirm(message: string): Promise<boolean>
  /** 设置面板「新产物提醒」：拉取总开关 + 各账号手动添加的项目白名单 */
  getNotifyProjects(): Promise<NotifyProjectsData>
  /** 向某账号的项目提醒白名单添加项目名（重复添加幂等） */
  addNotifyProject(accountId: string, name: string): Promise<boolean>
  /** 从白名单移除项目名 */
  removeNotifyProject(accountId: string, name: string): Promise<boolean>
  /** 项目新产物提醒总开关：开=项目里全部提醒（默认）；关=只提醒勾选的项目 */
  setNotifyAll(enabled: boolean): Promise<void>
  attachFromUrl(
    accountId: string,
    url: string,
    target?: 'chat' | 'task'
  ): Promise<{ ok: boolean; reason?: string }>
  cancelAttach(accountId: string): void
  listPhrases(): Promise<Phrase[]>
  addPhrase(text: string): Promise<Phrase | null>
  updatePhrase(id: string, text: string): Promise<Phrase | null>
  deletePhrase(id: string): Promise<void>
  insertPhrase(accountId: string, text: string): Promise<PhraseInsertResult>
  getSettings(): Promise<AppSettings>
  setNaming(naming: NamingSettings): Promise<AppSettings>
  setPhraseSettings(phrase: PhraseSettings): Promise<AppSettings>
  /** 下载位置询问开关：开=每次下载弹「另存为」；关=静默存「下载」目录 */
  setDownloadAsk(on: boolean): Promise<AppSettings>
  /** 静默下载目录：传空恢复系统「下载」目录 */
  setDownloadDir(dir: string): Promise<AppSettings>
  /** 弹系统目录选择器，返回所选目录；取消返回 null */
  pickDownloadDir(): Promise<string | null>
  /** 主窗口里打开独立设置窗口 */
  openSettings(): Promise<void>
  /** 设置窗口内关闭自己 */
  closeSettings(): Promise<void>
  /** 主窗口里打开独立同步文件窗口 */
  openSync(): Promise<void>
  /** 同步文件窗口内关闭自己 */
  closeSync(): Promise<void>
  /** 同步文件窗口内提交：主进程取当前激活账号发起同步（窗口提交后即关，失败原因走主窗口 toast） */
  syncSubmit(url: string, target: 'chat' | 'task'): Promise<{ ok: boolean; reason?: string }>
  setBounds(r: { x: number; y: number; width: number; height: number }): void
  revealDownload(savePath: string): void
  winControl(action: 'min' | 'max' | 'close'): void
  /** 当前激活门禁状态（设置「账号」展示用） */
  authStatus(): Promise<AuthStatus>
  /** 激活码绑定当前设备（远程校验并签发凭证），成功后本地持久化 */
  activate(code: string): Promise<ActivationResult>
  /** 启动在线校验结果推送：unbound=已解绑或绑定其他设备；offline=网络不可达 */
  onVerifyResult(cb: (r: 'unbound' | 'offline') => void): () => void
  /** 拉取启动在线校验结果（null=无） */
  getVerifyResult(): Promise<'unbound' | 'offline' | null>
  /** 激活成功回执：主进程关闭激活窗并启动主应用 */
  enterApp(): void
  /** 激活窗右上角 ×：放弃激活退出应用 */
  quitAuth(): void
  /** 手动检查更新（设置页「关于」触发） */
  checkForUpdates(): Promise<UpdateSnapshot>
  /** 当前更新状态快照（页面初始化拉取，避免事件错过） */
  updateSnapshot(): Promise<UpdateSnapshot>
  /** 开始下载新版本（Windows 静默自动装；mac 下载 dmg） */
  downloadUpdate(): Promise<UpdateSnapshot>
  /** 执行安装：Windows 重启静默安装；mac 打开已下载的 dmg */
  installUpdate(): void
  /** 更新状态推送（检查/下载/就绪/错误全量快照） */
  onUpdate(cb: (data: UpdateSnapshot) => void): () => void
  onAccounts(cb: (data: Account[]) => void): () => void
  onTabs(cb: (data: TabInfo) => void): () => void
  onPresence(cb: (data: Record<string, Presence>) => void): () => void
  onDownload(cb: (data: DownloadEvent) => void): () => void
  onArtifactEvent(cb: (data: ArtifactItem) => void): () => void
  /** 刚生成的新产物（历史回放出的产物不触发）：应用内 toast 提醒用 */
  onArtifactNew(cb: (data: ArtifactItem) => void): () => void
  onArtifactUpdate(cb: (data: ArtifactItem) => void): () => void
  onArtifactCleared(cb: () => void): () => void
  onAttach(cb: (data: AttachEvent) => void): () => void
  /** 项目提醒配置变更推送（主窗口 toast 过滤同步用） */
  onNotifyProjects(cb: (data: { notifyAll: boolean; enabled: Record<string, string[]> }) => void): () => void
}

declare global {
  interface Window {
    api: Api
  }
}
