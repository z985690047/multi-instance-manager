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
  setBounds(r: { x: number; y: number; width: number; height: number }): void
  revealDownload(savePath: string): void
  winControl(action: 'min' | 'max' | 'close'): void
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
}

declare global {
  interface Window {
    api: Api
  }
}
