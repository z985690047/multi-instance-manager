import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

type Unsubscribe = () => void

function subscribe(channel: string, cb: (data: unknown) => void): Unsubscribe {
  const listener = (_e: IpcRendererEvent, data: unknown): void => cb(data)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  listAccounts: () => ipcRenderer.invoke('accounts:list'),
  getPresence: () => ipcRenderer.invoke('presence:get'),
  addAccount: (name: string) => ipcRenderer.invoke('accounts:add', name),
  renameAccount: (id: string, name: string) => ipcRenderer.invoke('accounts:rename', { id, name }),
  deleteAccount: (id: string) => ipcRenderer.invoke('accounts:delete', id),
  openAccount: (id: string) => ipcRenderer.invoke('accounts:open', id),
  closeTab: (id: string) => ipcRenderer.invoke('tabs:close', id),
  getTabs: () => ipcRenderer.invoke('tabs:list'),
  setOverlay: (hidden: boolean) => ipcRenderer.invoke('view:overlay', hidden),
  listArtifacts: () => ipcRenderer.invoke('artifacts:list'),
  downloadArtifact: (id: string) => ipcRenderer.invoke('artifacts:download', id),
  clearArtifacts: () => ipcRenderer.send('artifacts:clear'),
  getNotifyProjects: () => ipcRenderer.invoke('notify:projects'),
  addNotifyProject: (accountId: string, name: string) =>
    ipcRenderer.invoke('notify:add-project', { accountId, name }),
  removeNotifyProject: (accountId: string, name: string) =>
    ipcRenderer.invoke('notify:remove-project', { accountId, name }),
  setNotifyAll: (enabled: boolean) => ipcRenderer.invoke('notify:set-all', enabled),
  confirm: (message: string) => ipcRenderer.invoke('app:confirm', message),
  attachFromUrl: (accountId: string, url: string, target?: 'chat' | 'task') =>
    ipcRenderer.invoke('attach:from-url', { accountId, url, target }),
  cancelAttach: (accountId: string) => ipcRenderer.send('attach:cancel', accountId),
  listPhrases: () => ipcRenderer.invoke('phrases:list'),
  addPhrase: (text: string) => ipcRenderer.invoke('phrases:add', text),
  updatePhrase: (id: string, text: string) => ipcRenderer.invoke('phrases:update', { id, text }),
  deletePhrase: (id: string) => ipcRenderer.invoke('phrases:delete', id),
  insertPhrase: (accountId: string, text: string) =>
    ipcRenderer.invoke('phrases:insert', { accountId, text }),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setNaming: (naming: { mode: string; custom: string }) =>
    ipcRenderer.invoke('settings:set-naming', naming),
  setPhraseSettings: (ps: { mode: string; autoSend: boolean }) =>
    ipcRenderer.invoke('settings:set-phrase', ps),
  setDownloadAsk: (on: boolean) => ipcRenderer.invoke('settings:set-download-ask', on),
  setDownloadDir: (dir: string) => ipcRenderer.invoke('settings:set-download-dir', dir),
  pickDownloadDir: () => ipcRenderer.invoke('download:pick-dir'),
  openSettings: () => ipcRenderer.invoke('settings:open'),
  closeSettings: () => ipcRenderer.invoke('settings:close'),
  openSync: () => ipcRenderer.invoke('sync:open'),
  closeSync: () => ipcRenderer.invoke('sync:close'),
  syncSubmit: (url: string, target: 'chat' | 'task') =>
    ipcRenderer.invoke('sync:submit', { url, target }),
  setBounds: (r: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.send('view:bounds', r),
  revealDownload: (savePath: string) => ipcRenderer.send('download:reveal', savePath),
  winControl: (action: 'min' | 'max' | 'close') => ipcRenderer.send('win:control', action),
  // 激活门禁
  authStatus: () => ipcRenderer.invoke('auth:status'),
  activate: (code: string) => ipcRenderer.invoke('auth:activate', { code }),
  // 在线更新
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  updateSnapshot: () => ipcRenderer.invoke('update:status'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  /** 启动在线校验结果推送：'unbound'（已解绑）| 'offline'（网络不可达） */
  onVerifyResult: (cb: (r: 'unbound' | 'offline') => void) => {
    const h = (_e: Electron.IpcRendererEvent, r: 'unbound' | 'offline'): void => cb(r)
    ipcRenderer.on('auth:verify-result', h)
    return () => ipcRenderer.removeListener('auth:verify-result', h)
  },
  /** 拉取启动在线校验结果（null=无） */
  getVerifyResult: () => ipcRenderer.invoke('auth:verify-result'),
  enterApp: () => ipcRenderer.send('auth:enter'),
  quitAuth: () => ipcRenderer.send('auth:quit'),
  onAccounts: (cb: (data: unknown) => void): Unsubscribe => subscribe('state:accounts', cb),
  onTabs: (cb: (data: unknown) => void): Unsubscribe => subscribe('state:tabs', cb),
  onPresence: (cb: (data: unknown) => void): Unsubscribe => subscribe('state:presence', cb),
  onDownload: (cb: (data: unknown) => void): Unsubscribe => subscribe('download:event', cb),
  onArtifactEvent: (cb: (data: unknown) => void): Unsubscribe => subscribe('artifact:event', cb),
  onArtifactNew: (cb: (data: unknown) => void): Unsubscribe => subscribe('artifact:new', cb),
  onArtifactUpdate: (cb: (data: unknown) => void): Unsubscribe => subscribe('artifact:update', cb),
  onArtifactCleared: (cb: () => void): Unsubscribe => subscribe('artifact:cleared', () => cb()),
  onAttach: (cb: (data: unknown) => void): Unsubscribe => subscribe('attach:event', cb),
  onUpdate: (cb: (data: unknown) => void): Unsubscribe => subscribe('update:event', cb),
  onNotifyProjects: (cb: (data: unknown) => void): Unsubscribe =>
    subscribe('state:notifyProjects', cb)
})
