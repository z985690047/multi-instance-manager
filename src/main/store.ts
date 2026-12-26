import fs from 'node:fs'
import path from 'node:path'

export interface Account {
  id: string
  name: string
  color: string
  createdAt: number
  lastActiveAt: number
  /** 豆包侧登录昵称（passport 接口拉取，可能为空） */
  nickname?: string
}

const PALETTE = [
  '#3370ff', '#00b578', '#ff8f1f', '#f53f3f',
  '#722ed1', '#13c2c2', '#eb2f96', '#faad14'
]

export interface Phrase {
  id: string
  text: string
  createdAt: number
}

/** 快捷短语：全局一份，所有账号共用，纯文本条目 */
export class PhraseStore {
  private file: string
  phrases: Phrase[] = []

  constructor(dir: string) {
    this.file = path.join(dir, 'phrases.json')
    this.load()
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const arr = JSON.parse(raw)
      this.phrases = Array.isArray(arr)
        ? arr.filter((p) => p && typeof p.id === 'string' && typeof p.text === 'string')
        : []
    } catch {
      this.phrases = []
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(this.phrases, null, 2))
    fs.renameSync(tmp, this.file)
  }

  add(text: string): Phrase {
    const p: Phrase = {
      id: `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      text: text.replace(/\r\n/g, '\n').trim(),
      createdAt: Date.now()
    }
    this.phrases.push(p)
    this.save()
    return p
  }

  update(id: string, text: string): Phrase | null {
    const p = this.phrases.find((x) => x.id === id)
    if (!p) return null
    p.text = text.replace(/\r\n/g, '\n').trim()
    this.save()
    return p
  }

  remove(id: string): void {
    this.phrases = this.phrases.filter((p) => p.id !== id)
    this.save()
  }
}

export class AccountStore {
  private file: string
  accounts: Account[] = []

  constructor(dir: string) {
    this.file = path.join(dir, 'accounts.json')
    this.load()
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      this.accounts = JSON.parse(raw)
    } catch {
      this.accounts = []
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(this.accounts, null, 2))
    fs.renameSync(tmp, this.file)
  }

  add(name: string): Account {
    const acc: Account = {
      id: `a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      name: name.trim() || `账号 ${this.accounts.length + 1}`,
      color: PALETTE[this.accounts.length % PALETTE.length],
      createdAt: Date.now(),
      lastActiveAt: Date.now()
    }
    this.accounts.push(acc)
    this.save()
    return acc
  }

  rename(id: string, name: string): void {
    const acc = this.accounts.find((a) => a.id === id)
    if (acc && name.trim()) {
      acc.name = name.trim()
      this.save()
    }
  }

  setNickname(id: string, nickname: string): void {
    const acc = this.accounts.find((a) => a.id === id)
    if (acc && nickname.trim() && acc.nickname !== nickname.trim()) {
      acc.nickname = nickname.trim()
      this.save()
    }
  }

  touch(id: string): void {
    const acc = this.accounts.find((a) => a.id === id)
    if (acc) {
      acc.lastActiveAt = Date.now()
      this.save()
    }
  }

  remove(id: string): void {
    this.accounts = this.accounts.filter((a) => a.id !== id)
    this.save()
  }
}

export type NamingMode = 'filename' | 'prefix' | 'dated' | 'custom'

/** 历史版本内置的激活服务地址（阿里云，过渡期仍在运行；发新版后用户逐步迁移） */
export const AUTH_SERVER_LEGACY = 'http://47.106.72.238:14150'

/** 登录服务器默认地址（登录页可在「服务器设置」里改，改完持久化到 settings.json） */
export const AUTH_SERVER_DEFAULT = 'https://nas.hnluchuan.com:18899/activation'

export interface NamingSettings {
  mode: NamingMode
  /** mode=custom 时使用的自定义模板，占位符形如 {filename} */
  custom: string
}

/** 短语写入输入框的位置：append 接在已有内容末尾 / prepend 放到开头 / replace 清空后仅写入短语 */
export type PhraseInsertMode = 'append' | 'prepend' | 'replace'

export const PHRASE_MODES: PhraseInsertMode[] = ['append', 'prepend', 'replace']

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
  /** 每次下载前弹系统「另存为」询问保存位置；默认关=静默保存到下载目录（重名自动编号） */
  askDownloadPath: boolean
  /** 静默下载的保存目录；空=系统「下载」目录；「另存为」的默认路径也用它 */
  downloadDir: string
  /** 项目新产物提醒总开关：开启=项目里全部提醒（默认）；关闭=只提醒 notifyProjects 里勾选的项目 */
  notifyAll: boolean
  /** 项目新产物提醒：accountId -> 开启提醒的项目 id 列表；notifyAll 开启时不生效 */
  notifyProjects: Record<string, string[]>
}

/** 登录服务器地址（登录页可改） */
export interface AuthSettings {
  serverUrl: string
}

const NAMING_MODES: NamingMode[] = ['filename', 'prefix', 'dated', 'custom']

/** 清洗项目提醒配置：只保留 accountId -> 去重后的 projectId 字符串数组 */
function sanitizeNotifyProjects(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string[]> = {}
  for (const [acc, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue
    const ids = [...new Set(list.filter((x): x is string => typeof x === 'string' && !!x))]
    if (ids.length) out[acc] = ids
  }
  return out
}

/**
 * 解析持久化的激活服务器地址：未设置或仍是历史默认地址（老版本写入的）时，
 * 跟随新默认地址完成静默迁移；用户手动改成过其他地址则保留其选择。
 */
function resolveAuthServerUrl(raw: unknown): string {
  const v = typeof raw === 'string' ? raw.trim() : ''
  return !v || v === AUTH_SERVER_LEGACY ? AUTH_SERVER_DEFAULT : v
}

/** 全局应用设置：settings.json 单文件持久化（同步文件命名规则 + 快捷短语填入规则） */
export class SettingsStore {
  private file: string
  settings: AppSettings

  constructor(dir: string) {
    this.file = path.join(dir, 'settings.json')
    this.settings = this.load()
  }

  private load(): AppSettings {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<AppSettings> | null
      const n = raw?.naming
      const ph = raw?.phrase
      const au = raw?.auth
      return {
        naming: {
          mode: n && NAMING_MODES.includes(n.mode) ? n.mode : 'filename',
          custom: typeof n?.custom === 'string' ? n.custom.slice(0, 100) : ''
        },
        phrase: {
          mode: ph && PHRASE_MODES.includes(ph.mode) ? ph.mode : 'append',
          autoSend: ph?.autoSend === true
        },
        auth: {
          serverUrl: resolveAuthServerUrl(au?.serverUrl)
        },
        notifyAll: raw?.notifyAll !== false,
        askDownloadPath: raw?.askDownloadPath === true,
        downloadDir:
          typeof raw?.downloadDir === 'string' ? raw.downloadDir.trim() : '',
        notifyProjects: sanitizeNotifyProjects(raw?.notifyProjects)
      }
    } catch {
      return {
        naming: { mode: 'filename', custom: '' },
        phrase: { mode: 'append', autoSend: false },
        auth: { serverUrl: AUTH_SERVER_DEFAULT },
        notifyAll: true,
        askDownloadPath: false,
        downloadDir: '',
        notifyProjects: {}
      }
    }
  }

  update(naming: NamingSettings): AppSettings {
    this.settings = {
      ...this.settings,
      naming: {
        mode: NAMING_MODES.includes(naming.mode) ? naming.mode : 'filename',
        custom: naming.custom.replace(/[\r\n]/g, '').trim().slice(0, 100)
      }
    }
    this.save()
    return this.settings
  }

  updatePhrase(phrase: PhraseSettings): AppSettings {
    this.settings = {
      ...this.settings,
      phrase: {
        mode: PHRASE_MODES.includes(phrase.mode) ? phrase.mode : 'append',
        autoSend: phrase.autoSend === true
      }
    }
    this.save()
    return this.settings
  }

  /** 整体替换项目提醒配置（入口已按账号/项目整理成合法结构） */
  updateNotifyProjects(p: Record<string, string[]>): AppSettings {
    this.settings = {
      ...this.settings,
      notifyProjects: sanitizeNotifyProjects(p)
    }
    this.save()
    return this.settings
  }

  /** 项目提醒总开关 */
  updateNotifyAll(on: boolean): AppSettings {
    this.settings = {
      ...this.settings,
      notifyAll: on === true
    }
    this.save()
    return this.settings
  }

  /** 下载位置询问开关：开=每次下载弹「另存为」；关=静默存「下载」目录 */
  updateDownloadAsk(on: boolean): AppSettings {
    this.settings = {
      ...this.settings,
      askDownloadPath: on === true
    }
    this.save()
    return this.settings
  }

  /** 静默下载目录：空字符串=恢复为系统「下载」目录 */
  updateDownloadDir(dir: string): AppSettings {
    this.settings = {
      ...this.settings,
      downloadDir: typeof dir === 'string' ? dir.trim() : ''
    }
    this.save()
    return this.settings
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2))
    fs.renameSync(tmp, this.file)
  }
}
