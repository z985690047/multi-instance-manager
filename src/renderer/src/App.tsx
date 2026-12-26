import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  Account,
  ArtifactItem,
  AttachEvent,
  DownloadEvent,
  NamingMode,
  NamingSettings,
  NotifyProjectsData,
  Phrase,
  PhraseInsertMode,
  PhraseSettings,
  Presence,
  TabInfo,
  UpdateSnapshot
} from './env.d'

const PRESENCE_META: Record<Presence, { label: string; className: string }> = {
  logged: { label: '已登录', className: 'ok' },
  guest: { label: '未登录', className: 'off' },
  expired: { label: '已过期', className: 'warn' },
  unknown: { label: '检测中', className: 'off' }
}

function fmtBytes(n: number): string {
  if (!n) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`
}

/** 产物时间显示：当天只显示时分；更早的补上「月日 时分」 */
function fmtTime(t: number): string {
  const d = new Date(t)
  const now = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  return sameDay ? hm : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`
}

/** 产物按生成时间倒序（最新在前），避免到达先后影响排序 */
function sortArtifacts(list: ArtifactItem[]): ArtifactItem[] {
  return [...list].sort((a, b) => b.time - a.time)
}

/** 命名预设（与主进程 NAMING_TEMPLATES 保持一致） */
const NAMING_PRESETS: {
  mode: Exclude<NamingMode, 'custom'>
  label: string
  tpl: string
  desc: string
}[] = [
  { mode: 'filename', label: '纯文件名', tpl: '{filename}', desc: '黑豆视频' },
  { mode: 'prefix', label: '生成前缀', tpl: '生成{filename}', desc: '生成黑豆视频' },
  { mode: 'dated', label: '文件名+日期', tpl: '{filename}-{MMDD}', desc: '黑豆视频-1218' }
]

/** 快捷短语写入位置选项（与主进程 PHRASE_MODES 保持一致） */
const PHRASE_MODE_OPTIONS: {
  mode: PhraseInsertMode
  label: string
  desc: string
  sample: string
}[] = [
  { mode: 'append', label: '追加到末尾', desc: '保留输入框已有内容，短语接在后面', sample: '已有内容 + 短语' },
  { mode: 'prepend', label: '插入到开头', desc: '保留输入框已有内容，短语放到前面', sample: '短语 + 已有内容' },
  { mode: 'replace', label: '替换已有内容', desc: '清空输入框后仅填入短语', sample: '仅短语' }
]

/** 渲染层预览用的占位符替换（与主进程 applyNamingTemplate 规则一致） */
function previewNaming(tpl: string, filename = '黑豆视频.zip'): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const now = new Date()
  const map: Record<string, string> = {
    filename: filename.replace(/\.[^.]+$/, ''),
    ext: filename.match(/\.([^.]+)$/)?.[1] ?? '',
    date: `${now.getMonth() + 1}-${now.getDate()}`,
    MMDD: `${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`
  }
  return tpl.replace(/\{(\w+)\}/g, (m, k: string) => map[k] ?? m)
}

function Avatar({ name, color, size = 26 }: { name: string; color: string; size?: number }) {
  return (
    <span className="avatar" style={{ background: color, width: size, height: size, fontSize: size * 0.46 }}>
      {name.slice(0, 1)}
    </span>
  )
}

/**
 * 无 cover_url 的视频封面：用 video 元素自身取首帧。
 * preload=metadata 只加载头部，seek 到极小时刻触发解码一帧，不会下载完整文件；
 * 失败（编解码不支持、跨域受限等）退回文件名占位。
 */
function VideoThumb({
  src,
  name,
  time,
  project,
  onOpen
}: {
  src: string
  name: string
  time: string
  project?: string
  onOpen: () => void
}) {
  const [failed, setFailed] = useState(false)
  const [ready, setReady] = useState(false)
  const settled = useRef(false)

  useEffect(() => {
    if (ready || failed) return
    const timer = window.setTimeout(() => {
      if (!settled.current) setFailed(true)
    }, 8000)
    return () => window.clearTimeout(timer)
  }, [ready, failed])

  const markReady = (): void => {
    if (settled.current) return
    settled.current = true
    setReady(true)
  }

  return (
    <div className="art-thumb video" onClick={onOpen}>
      {failed ? (
        <span className="vname">{name}</span>
      ) : (
        <video
          className="art-cover"
          src={src}
          preload="metadata"
          muted
          playsInline
          style={{ opacity: ready ? 1 : 0 }}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget
            // 定位到 0：30fps 下 0.1s 已经是第 3 帧
            try {
              v.currentTime = 0
            } catch {
              // ignore
            }
            // 部分浏览器在 currentTime 已是 0 时不触发 seeked，用 0.001s 兜底，
            // 仍在第一帧时长内，关键帧对齐后依旧解码第 1 帧
            window.setTimeout(() => {
              if (settled.current) return
              try {
                v.currentTime = 0.001
              } catch {
                // ignore
              }
            }, 120)
          }}
          onSeeked={markReady}
          onError={() => setFailed(true)}
        />
      )}
      <span className="play">▶</span>
      {project && <span className="art-proj">{project}</span>}
      <span className="art-time">{time}</span>
    </div>
  )
}

/**
 * 图片卡片缩略图：依次尝试 thumb（主进程 base64）→ thumbSrc（接口短链）→ url（签名直链）。
 * 单个来源失败自动降级到下一个（短链可能因无 Cookie 失败，签名直链公开可访问）；
 * 全部失败才显示「无法预览」。媒体通道产物只有签名 URL，此前永远停在「图片加载中…」。
 */
function ImageThumb({ a, onOpen }: { a: ArtifactItem; onOpen: () => void }) {
  const chain = [a.thumb, a.thumbSrc, a.url].filter((s): s is string => !!s)
  const chainKey = chain.join('\u0000')
  const [idx, setIdx] = useState(0)
  useEffect(() => {
    setIdx(0)
  }, [chainKey])
  const src = chain[idx]
  return (
    <div className="art-thumb" onClick={onOpen}>
      {src ? (
        <img src={src} alt={a.filename} onError={() => setIdx((i) => i + 1)} />
      ) : (
        <span className="art-pending">无法预览</span>
      )}
      {a.projectName && <span className="art-proj">{a.projectName}</span>}
      <span className="art-time">{fmtTime(a.time)}</span>
    </div>
  )
}

// 从 localStorage 读取持久化的面板宽度，越界/非法值回退到默认并钳制
const initW = (key: string, fallback: number, min: number, max: number): number => {
  const raw = localStorage.getItem(key)
  if (!raw) return fallback
  const v = Number(raw)
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback
}

/** 设置面板内容：渲染在独立设置窗口（#settings hash 路由），左侧分类 tab，右侧设置内容 */
function SettingsContent({ onClose }: { onClose: () => void }) {
  const api = window.api
  const [tab, setTab] = useState<
    'naming' | 'phrase' | 'notify' | 'download' | 'account' | 'about'
  >('naming')
  const [naming, setNaming] = useState<NamingSettings | null>(null)
  const [phrase, setPhrase] = useState<PhraseSettings | null>(null)
  // 「下载」：每次下载前弹「另存为」询问保存位置 + 静默下载目录（空=系统「下载」）
  const [dlAsk, setDlAsk] = useState(false)
  const [dlDir, setDlDir] = useState('')
  const [version, setVersion] = useState('')
  const [savedTip, setSavedTip] = useState(false)
  const [actCode, setActCode] = useState<string | null>(null)
  // 在线更新状态（关于页展示与操作）
  const [upSnap, setUpSnap] = useState<UpdateSnapshot | null>(null)
  // 「新产物提醒」：各账号已识别项目 + 已开启提醒的项目 + 账号名映射
  const [notify, setNotify] = useState<NotifyProjectsData | null>(null)
  const [accNames, setAccNames] = useState<Record<string, string>>({})
  const tipTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    void api.getSettings().then((s) => {
      setNaming({ mode: s.naming.mode, custom: s.naming.custom })
      setPhrase(s.phrase ?? { mode: 'append', autoSend: false })
      setDlAsk(s.askDownloadPath === true)
      setDlDir(typeof s.downloadDir === 'string' ? s.downloadDir : '')
      setVersion(s.version ?? '')
    })
    void api.authStatus().then((s) => setActCode(s.activated ? s.code : null))
    void api.listAccounts().then((list) => {
      const m: Record<string, string> = {}
      for (const a of list) m[a.id] = a.name
      setAccNames(m)
    })
    void api.getNotifyProjects().then(setNotify)
    // 更新状态：初始拉取快照（事件可能先于订阅），再订阅后续推送
    void api.updateSnapshot().then(setUpSnap)
    const offUpd = api.onUpdate(setUpSnap)
    return () => {
      if (tipTimer.current) clearTimeout(tipTimer.current)
      offUpd()
    }
  }, [api])


  // 独立窗口：Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const flashSaved = (): void => {
    setSavedTip(true)
    if (tipTimer.current) clearTimeout(tipTimer.current)
    tipTimer.current = setTimeout(() => setSavedTip(false), 1600)
  }

  const save = (next: NamingSettings): void => {
    setNaming(next)
    void api.setNaming(next).then(flashSaved)
  }

  const savePhrase = (next: PhraseSettings): void => {
    setPhrase(next)
    void api.setPhraseSettings(next).then(flashSaved)
  }

  // 总开关：开=项目里全部提醒；关=只提醒白名单里的项目
  const toggleNotifyAll = (on: boolean): void => {
    setNotify((prev) => (prev ? { ...prev, notifyAll: on } : prev))
    void api.setNotifyAll(on).then(flashSaved)
  }

  // 更改静默下载目录：弹系统目录选择器，选中后立即保存生效
  const pickDownloadDir = (): void => {
    void api.pickDownloadDir().then((dir) => {
      if (!dir) return
      setDlDir(dir)
      void api.setDownloadDir(dir).then(flashSaved)
    })
  }
  // 恢复默认下载目录（系统「下载」）
  const resetDownloadDir = (): void => {
    setDlDir('')
    void api.setDownloadDir('').then(flashSaved)
  }

  // 白名单增删：先本地更新再提交（主进程会推送同步到主窗口）
  const addNotifyName = (acc: string, name: string): void => {
    const n = name.trim()
    if (!n) return
    setNotify((prev) => {
      if (!prev) return prev
      const list = (prev.enabled[acc] ?? []).includes(n)
        ? (prev.enabled[acc] ?? [])
        : [...(prev.enabled[acc] ?? []), n]
      return { ...prev, enabled: { ...prev.enabled, [acc]: list } }
    })
    void api.addNotifyProject(acc, n).then(flashSaved)
  }
  const removeNotifyName = (acc: string, name: string): void => {
    setNotify((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        enabled: { ...prev.enabled, [acc]: (prev.enabled[acc] ?? []).filter((x) => x !== name) }
      }
    })
    void api.removeNotifyProject(acc, name).then(flashSaved)
  }

  if (!naming || !phrase) return null

  // 关于页更新状态文案与操作按钮
  const updPct =
    upSnap && upSnap.total > 0 ? Math.round((upSnap.received / upSnap.total) * 100) : null
  const doCheck = (): void => void api.checkForUpdates()
  const doDownload = (): void => void api.downloadUpdate()
  let updState = '点击「检查更新」获取最新版本'
  let updBtn: { label: string; fn: () => void; disabled?: boolean } | null = {
    label: '检查更新',
    fn: doCheck
  }
  if (upSnap) {
    if (upSnap.status === 'checking') {
      updState = '正在检查更新…'
      updBtn = { label: '检查中…', fn: doCheck, disabled: true }
    } else if (upSnap.status === 'none') {
      updState = '已是最新版本'
    } else if (upSnap.status === 'available') {
      updState = `发现新版本 ${upSnap.latest}`
      updBtn = { label: '立即更新', fn: doDownload }
    } else if (upSnap.status === 'downloading') {
      updState = updPct !== null ? `正在下载新版本 ${upSnap.latest}（${updPct}%）` : '正在下载新版本…'
      updBtn = { label: '更新中…', fn: doDownload, disabled: true }
    } else if (upSnap.status === 'ready') {
      updState = '安装包已下载，打开后拖入「应用程序」完成安装'
      updBtn = { label: '打开安装包', fn: () => api.installUpdate() }
    } else if (upSnap.status === 'downloaded') {
      updState = `新版本 ${upSnap.latest} 已就绪，重启后自动完成安装`
      updBtn = { label: '重启并安装', fn: () => api.installUpdate() }
    } else if (upSnap.status === 'error') {
      updState = upSnap.error || '操作失败'
      updBtn = upSnap.latest
        ? { label: '重试下载', fn: doDownload }
        : { label: '重试检查', fn: doCheck }
    }
  }

  const tpl =
    naming.mode === 'custom'
      ? naming.custom || '{filename}'
      : (NAMING_PRESETS.find((p) => p.mode === naming.mode)?.tpl ?? '{filename}')

  return (
    <div className="settings-frame">
      <header className="settings-head">
        <span className="settings-title">设置</span>
          {savedTip && <span className="settings-saved">已自动保存</span>}
          <button className="settings-close" onClick={onClose} title="关闭">
            ×
          </button>
        </header>
        <div className="settings-body">
          <nav className="settings-side">
            <button className={tab === 'naming' ? 'on' : ''} onClick={() => setTab('naming')}>
              同步文件命名
            </button>
            <button className={tab === 'phrase' ? 'on' : ''} onClick={() => setTab('phrase')}>
              快捷短语
            </button>
            <button className={tab === 'notify' ? 'on' : ''} onClick={() => setTab('notify')}>
              新产物提醒
            </button>
            <button className={tab === 'download' ? 'on' : ''} onClick={() => setTab('download')}>
              下载
            </button>
            <button className={tab === 'account' ? 'on' : ''} onClick={() => setTab('account')}>
              账号
            </button>
            <button className={tab === 'about' ? 'on' : ''} onClick={() => setTab('about')}>
              关于
            </button>
          </nav>
          <section className="settings-main">
            {tab === 'naming' && (
              <>
                <p className="settings-desc">
                  同步文件到新对话 / 新任务时，按以下规则把文件名解析成对话命名，写入提示词。
                </p>
                <div className="settings-opts">
                  {NAMING_PRESETS.map((p) => (
                    <label key={p.mode} className={`settings-opt ${naming.mode === p.mode ? 'on' : ''}`}>
                      <input
                        type="radio"
                        name="naming-mode"
                        checked={naming.mode === p.mode}
                        onChange={() => save({ ...naming, mode: p.mode })}
                      />
                      <span className="opt-main">
                        <span className="opt-label">{p.label}</span>
                        <span className="opt-desc">{p.desc}</span>
                      </span>
                      <code className="opt-tpl">{p.tpl}</code>
                    </label>
                  ))}
                  <label className={`settings-opt custom ${naming.mode === 'custom' ? 'on' : ''}`}>
                    <input
                      type="radio"
                      name="naming-mode"
                      checked={naming.mode === 'custom'}
                      onChange={() => save({ ...naming, mode: 'custom' })}
                    />
                    <span className="opt-main">
                      <span className="opt-label">自定义模板</span>
                      <span className="opt-desc">支持占位符，见下方说明</span>
                    </span>
                  </label>
                  {naming.mode === 'custom' && (
                    <input
                      className="settings-input"
                      autoFocus
                      placeholder="例如：生成{filename}-{MMDD}"
                      value={naming.custom}
                      onChange={(e) => setNaming({ ...naming, custom: e.target.value })}
                      onBlur={() => save(naming)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                      }}
                    />
                  )}
                </div>
                <div className="settings-hint">
                  占位符：<code>{'{filename}'}</code> 文件名（去扩展名）、<code>{'{ext}'}</code>{' '}
                  扩展名、<code>{'{date}'}</code> 日期、<code>{'{MMDD}'}</code> 月日、
                  <code>{'{time}'}</code> 时间
                </div>
                <div className="settings-preview">
                  示例：黑豆视频.zip → <b>{previewNaming(tpl) || '（空）'}</b>
                </div>
                <div className="settings-foot">
                  <button
                    className="settings-reset"
                    onClick={() => save({ mode: 'filename', custom: '' })}
                  >
                    恢复默认
                  </button>
                </div>
              </>
            )}
            {tab === 'phrase' && (
              <>
                <p className="settings-desc">
                  在素材面板点击短语时，按以下规则把短语填入当前账号豆包页面的输入框。
                </p>
                <div className="settings-group">写入位置</div>
                <div className="settings-opts">
                  {PHRASE_MODE_OPTIONS.map((p) => (
                    <label key={p.mode} className={`settings-opt ${phrase.mode === p.mode ? 'on' : ''}`}>
                      <input
                        type="radio"
                        name="phrase-mode"
                        checked={phrase.mode === p.mode}
                        onChange={() => savePhrase({ ...phrase, mode: p.mode })}
                      />
                      <span className="opt-main">
                        <span className="opt-label">{p.label}</span>
                        <span className="opt-desc">{p.desc}</span>
                      </span>
                      <code className="opt-tpl">{p.sample}</code>
                    </label>
                  ))}
                </div>
                <div className="settings-group">发送行为</div>
                <label className={`settings-opt ${phrase.autoSend ? 'on' : ''}`}>
                  <input
                    type="checkbox"
                    checked={phrase.autoSend}
                    onChange={(e) => savePhrase({ ...phrase, autoSend: e.target.checked })}
                  />
                  <span className="opt-main">
                    <span className="opt-label">填入后自动发送</span>
                    <span className="opt-desc">
                      填入成功后模拟回车发送消息；未能确认发送成功时会在短语面板提示
                    </span>
                  </span>
                </label>
                <div className="settings-hint">
                  示例：输入框已有 <code>画一只猫</code>，短语为 <code>赛博朋克风格</code> ——
                  追加 → <b>画一只猫赛博朋克风格</b>、前置 → <b>赛博朋克风格画一只猫</b>、
                  替换 → <b>赛博朋克风格</b>
                </div>
                <div className="settings-foot">
                  <button
                    className="settings-reset"
                    onClick={() => savePhrase({ mode: 'append', autoSend: false })}
                  >
                    恢复默认
                  </button>
                </div>
              </>
            )}
            {tab === 'notify' && (
              <>
                <p className="settings-desc">
                  项目里的对话产出新图片 / 视频时按下方规则提醒；不在任何项目里的对话始终提醒。
                </p>
                {notify && (
                  <label className={`settings-opt ${notify.notifyAll ? 'on' : ''}`}>
                    <input
                      type="checkbox"
                      checked={notify.notifyAll}
                      onChange={(e) => toggleNotifyAll(e.target.checked)}
                    />
                    <span className="opt-main">
                      <span className="opt-label">项目新产物提醒（总开关）</span>
                      <span className="opt-desc">
                        开启：所有项目的新产物都提醒；关闭：只提醒下方手动添加的项目
                      </span>
                    </span>
                  </label>
                )}
                {notify &&
                  Object.entries(accNames).map(([acc, accName]) => {
                    const names = notify.enabled[acc] ?? []
                    const disabled = notify.notifyAll
                    return (
                      <div key={acc} className="notify-acc">
                        <div className="settings-group">{accName} 的提醒项目</div>
                        <div className="notify-list">
                          {names.length === 0 && (
                            <span className="notify-empty">
                              {disabled ? '总开关开启，全部提醒' : '暂无，添加项目名后才会提醒'}
                            </span>
                          )}
                          {names.map((n) => (
                            <span key={n} className="notify-chip" title={n}>
                              <span>{n}</span>
                              {!disabled && (
                                <button
                                  type="button"
                                  title="移除"
                                  onClick={() => removeNotifyName(acc, n)}
                                >
                                  ×
                                </button>
                              )}
                            </span>
                          ))}
                        </div>
                        <input
                          className="settings-input"
                          placeholder="输入项目名，回车添加（与豆包里显示的名称一致）"
                          disabled={disabled}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              const el = e.target as HTMLInputElement
                              addNotifyName(acc, el.value)
                              el.value = ''
                            }
                          }}
                        />
                      </div>
                    )
                  })}
                <div className="settings-hint">
                  白名单按项目名匹配（与产物角标显示的项目名一致）；项目名未识别出来的新产物不会提醒。
                </div>
              </>
            )}
            {tab === 'download' && (
              <>
                <p className="settings-desc">产物面板下载与豆包页面内下载的保存方式。</p>
                <label className={`settings-opt ${dlAsk ? 'on' : ''}`}>
                  <input
                    type="checkbox"
                    checked={dlAsk}
                    onChange={(e) => {
                      setDlAsk(e.target.checked)
                      void api.setDownloadAsk(e.target.checked).then(flashSaved)
                    }}
                  />
                  <span className="opt-main">
                    <span className="opt-label">每次下载前询问保存位置</span>
                    <span className="opt-desc">
                      开启后每次下载弹系统「另存为」，选位置和文件名；关闭则自动保存到下方目录，重名自动编号
                    </span>
                  </span>
                </label>
                <div className="settings-group">保存位置</div>
                <div className="dl-dir-row">
                  <span className="dl-dir-path" title={dlDir || undefined}>
                    {dlDir || '系统「下载」目录（默认）'}
                  </span>
                  <button className="settings-reset" onClick={pickDownloadDir}>
                    更改…
                  </button>
                  {dlDir && (
                    <button className="settings-reset" onClick={resetDownloadDir}>
                      恢复默认
                    </button>
                  )}
                </div>
                <div className="settings-hint">
                  询问保存位置时，「另存为」也默认打开这里的目录；下载完成后可在右下角提示里打开文件位置。
                </div>
              </>
            )}
            {tab === 'account' && (
              <div className="settings-account">
                <div className="account-avatar">{(actCode || '?').charAt(0)}</div>
                <div className="account-info">
                  <div className="account-name">{actCode || '未激活'}</div>
                  <div className="account-state">{actCode ? '已激活 · 已绑定此设备' : '未激活'}</div>
                </div>
              </div>
            )}
            {tab === 'about' && (
              <div className="settings-about">
                <div className="about-name">豆包多开管理器</div>
                <div className="about-ver">版本 {version || '—'}</div>
                <div className="about-update">
                  <span className="about-upd-state">{updState}</span>
                  {updBtn && (
                    <button
                      className="about-upd-btn"
                      onClick={updBtn.fn}
                      disabled={updBtn.disabled}
                    >
                      {updBtn.label}
                    </button>
                  )}
                </div>
                <p>多账号豆包桌面端管理工具：账号多开、文件同步、素材与产物面板。</p>
              </div>
            )}
          </section>
        </div>
    </div>
  )
}

/** 同步文件面板内容：渲染在独立同步窗口（#sync hash 路由），框架样式复用设置窗口 */
function SyncContent({ onClose }: { onClose: () => void }) {
  const api = window.api
  const [url, setUrl] = useState('')
  const [target, setTarget] = useState<'chat' | 'task'>('chat')

  // 独立窗口：Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // 提交后立即关窗口，与旧表单行为一致：失败原因经 attach:event 推给主窗口 toast 展示
  const submit = (): void => {
    const u = url.trim()
    if (!u) return
    void api.syncSubmit(u, target)
    onClose()
  }

  return (
    <div className="settings-frame">
      <header className="settings-head">
        <span className="settings-title">同步文件</span>
        <button className="settings-close" onClick={onClose} title="关闭">
          ×
        </button>
      </header>
      <form
        className="sync-form"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <div className="sync-field">
          <span className="sync-label">文件链接</span>
          <input
            autoFocus
            placeholder="粘贴文件直链（http/https），回车同步"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </div>
        <div className="sync-field">
          <span className="sync-label">同步目标</span>
          <div className="sync-target" role="group" aria-label="同步目标">
            <button
              type="button"
              className={target === 'chat' ? 'on' : ''}
              title="新开一个对话并同步文件"
              onClick={() => setTarget('chat')}
            >
              新对话
            </button>
            <button
              type="button"
              className={target === 'task' ? 'on' : ''}
              title="同步到新工作任务"
              onClick={() => setTarget('task')}
            >
              新任务
            </button>
          </div>
        </div>
        {target === 'chat' && (
          <div className="sync-hint">zip 含多个根目录时，会按目录自动创建多个新对话；根目录下的散落文件忽略</div>
        )}
        <div className="sync-foot">
          <button type="button" className="sync-cancel" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="sync-ok" disabled={!url.trim()}>
            同步
          </button>
        </div>
      </form>
    </div>
  )
}

/**
 * 激活面板：渲染在独立激活窗口（#login hash 路由）。
 * 进入场景：① 首次使用/重新激活：输入激活码绑定设备；② 已激活设备启动联网
 * 核验失败（已解绑/断网）时弹出，显示对应错误提示并支持重新激活。核验通过
 * 时不显示本窗口，直接进入主界面。
 */
function LoginContent() {
  const api = window.api
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  // 启动在线校验结果：先拉取（防事件早于订阅丢失）再订阅后续推送
  useEffect(() => {
    void api.getVerifyResult().then((r) => {
      if (r) setError(r === 'unbound' ? '该激活码已解绑或已绑定其他设备，请重新激活' : '无法连接激活服务器，请检查网络后重试')
    })
    return api.onVerifyResult((r) => {
      setError(r === 'unbound' ? '该激活码已解绑或已绑定其他设备，请重新激活' : '无法连接激活服务器，请检查网络后重试')
    })
  }, [api])

  const submit = async (): Promise<void> => {
    if (busy) return
    if (!code.trim()) {
      setError('请输入激活码')
      return
    }
    setBusy(true)
    setError('')
    try {
      const r = await api.activate(code)
      if (r.ok) {
        // 回执主进程关闭激活窗、启动主应用；本窗口即将销毁，不再恢复按钮态
        api.enterApp()
        return
      }
      setError(r.error || '激活失败，请重试')
    } catch {
      setError('激活失败，请重试')
    }
    setBusy(false)
  }

  return (
    <div className="settings-frame login-frame">
      <header className="settings-head">
        <span className="settings-title">激活</span>
        <button className="settings-close" onClick={() => api.quitAuth()} title="退出程序">
          ×
        </button>
      </header>
      <form
        className="login-form"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className="login-brand">
          <span className="login-logo">豆</span>
          <div className="login-name">豆包多开管理器</div>
          <div className="login-sub">激活后开始使用</div>
        </div>
        <div className="login-field">
          <input
            autoFocus
            placeholder="XXXX-XXXX-XXXX-XXXX"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
          />
        </div>
        {error && <div className="login-error">{error}</div>}
        <button type="submit" className="login-ok" disabled={busy || !code.trim()}>
          {busy ? '激活中…' : '激活'}
        </button>
      </form>
    </div>
  )
}

export default function App() {
  const api = window.api
  const isMac = api.platform === 'darwin'

  // 独立窗口：同一渲染入口按 hash 路由只渲染对应面板（该窗口内 hash 恒定，前置 return 稳定）
  if (location.hash === '#login') {
    return (
      <div className="app app-settings">
        <LoginContent />
      </div>
    )
  }
  if (location.hash === '#settings') {
    return (
      <div className="app app-settings">
        <SettingsContent onClose={() => void api.closeSettings()} />
      </div>
    )
  }
  if (location.hash === '#sync') {
    return (
      <div className="app app-settings">
        <SyncContent onClose={() => void api.closeSync()} />
      </div>
    )
  }

  const [accounts, setAccounts] = useState<Account[]>([])
  const [tabs, setTabs] = useState<TabInfo['tabs']>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [presence, setPresence] = useState<Record<string, Presence>>({})
  const [search, setSearch] = useState('')
  const [adding, setAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [downloads, setDownloads] = useState<DownloadEvent[]>([])
  // 应用更新：toast 展示与操作；updDismissed 记录用户已关闭的「状态:版本」组合，避免定时检查重复打扰
  const [updateSnap, setUpdateSnap] = useState<UpdateSnapshot | null>(null)
  const [updDismissed, setUpdDismissed] = useState<string | null>(null)
  const [artToasts, setArtToasts] = useState<ArtifactItem[]>([])
  const [attaches, setAttaches] = useState<AttachEvent[]>([])
  // 项目提醒配置（toast 过滤用）；null=尚未加载完成，放行避免漏提醒
  const [notifyCfg, setNotifyCfg] = useState<{
    notifyAll: boolean
    enabled: Record<string, string[]>
  } | null>(null)
  const notifyRef = useRef<{ notifyAll: boolean; enabled: Record<string, string[]> } | null>(null)
  notifyRef.current = notifyCfg
  const [phrases, setPhrases] = useState<Phrase[]>([])
  const [phraseText, setPhraseText] = useState('')
  const [phraseEditId, setPhraseEditId] = useState<string | null>(null)
  const [phraseEditText, setPhraseEditText] = useState('')
  const [phraseMsg, setPhraseMsg] = useState<string | null>(null)
  const phraseMsgTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([])
  const [panelOpen, setPanelOpen] = useState(true)
  const [artFilter, setArtFilter] = useState<string>('all')
  const [artKindFilter, setArtKindFilter] = useState<'all' | 'image' | 'video'>('all')
  const [panelTab, setPanelTab] = useState<'preview' | 'artifacts' | 'phrases'>('artifacts')
  const [pvItem, setPvItem] = useState<ArtifactItem | null>(null)
  const [pvZoom, setPvZoom] = useState(75)
  const [panelW, setPanelW] = useState(() => initW('ui.panelW', 355, 200, 720))
  const [sideW, setSideW] = useState(() => initW('ui.sideW', 232, 120, 230))
  const dragRef = useRef<{ startX: number; startW: number; target: 'side' | 'panel'; lastW: number } | null>(null)
  const viewRef = useRef<HTMLDivElement>(null)

  // 拖拽面板边缘调整宽度
  const startSideResize = (e: React.MouseEvent): void => {
    dragRef.current = { startX: e.clientX, startW: sideW, target: 'side', lastW: sideW }
    document.body.style.cursor = 'col-resize'
    e.preventDefault()
  }

  const startResize = (e: React.MouseEvent): void => {
    dragRef.current = { startX: e.clientX, startW: panelW, target: 'panel', lastW: panelW }
    document.body.style.cursor = 'col-resize'
    e.preventDefault()
  }

  useEffect(() => {
    const move = (e: MouseEvent): void => {
      const d = dragRef.current
      if (!d) return
      if (d.target === 'side') {
        const w = Math.min(230, Math.max(120, d.startW + (e.clientX - d.startX)))
        d.lastW = w
        setSideW(w)
      } else {
        const w = Math.min(720, Math.max(200, d.startW - (e.clientX - d.startX)))
        d.lastW = w
        setPanelW(w)
      }
    }
    const up = (): void => {
      const d = dragRef.current
      if (d) {
        localStorage.setItem(d.target === 'side' ? 'ui.sideW' : 'ui.panelW', String(d.lastW))
      }
      dragRef.current = null
      document.body.style.cursor = ''
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
  }, [])

  // 点击产物 → 切到预览 tab 并居中展示
  const openPreview = (a: ArtifactItem): void => {
    setPvItem(a)
    setPvZoom(75)
    setPanelTab('preview')
  }
  const pvIdx = artifacts.findIndex((x) => x.id === pvItem?.id)

  // 应用更新 toast：初始拉快照（事件可能先于订阅），再订阅推送
  useEffect(() => {
    api.updateSnapshot().then(setUpdateSnap)
    return api.onUpdate(setUpdateSnap)
  }, [])

  // 预览视频进入原生全屏时，临时移除豆包 WebContentsView（原生视图永远盖住 DOM 全屏层），退出全屏时再挂回
  useEffect(() => {
    const onFsChange = (): void => {
      void api.setOverlay(!!document.fullscreenElement)
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange)
      if (document.fullscreenElement) void api.setOverlay(false) // 卸载兜底，避免视图丢失
    }
  }, [])

  useEffect(() => {
    api.listAccounts().then(setAccounts)
    api.listPhrases().then(setPhrases)
    api.listArtifacts().then((list) => setArtifacts(sortArtifacts(list)))
    api.getTabs().then((t) => {
      setTabs(t.tabs)
      setActiveId(t.activeId)
    })
    // 项目提醒配置：初始拉一次，设置面板改动后由主进程推送
    api.getNotifyProjects().then((d) => setNotifyCfg({ notifyAll: d.notifyAll, enabled: d.enabled }))
    const offNP = api.onNotifyProjects((d) => setNotifyCfg(d))
    const offA = api.onAccounts((d) => setAccounts(d as Account[]))
    const offArt = api.onArtifactEvent((raw) => {
      const item = raw as ArtifactItem
      setArtifacts((prev) =>
        prev.some((x) => x.id === item.id) ? prev : sortArtifacts([item, ...prev])
      )
    })
    const offArtU = api.onArtifactUpdate((raw) => {
      const item = raw as ArtifactItem
      setArtifacts((prev) => prev.map((x) => (x.id === item.id ? item : x)))
    })
    // 刚生成的新产物 → toast 提醒（历史回放的产物走 artifact:event，不触发这个通道）；
    // 项目对话：总开关关时只弹白名单项目（按项目名匹配；配置未加载完成时放行）
    const offArtN = api.onArtifactNew((raw) => {
      const item = raw as ArtifactItem
      const cfg = notifyRef.current
      if (item.projectId && cfg && !cfg.notifyAll) {
        const names = cfg.enabled[item.accountId] ?? []
        if (!item.projectName || !names.includes(item.projectName)) return
      }
      setArtToasts((prev) => (prev.some((x) => x.id === item.id) ? prev : [...prev, item]))
      const t = setTimeout(() => {
        setArtToasts((prev) => prev.filter((x) => x.id !== item.id))
        timers.delete(t)
      }, 6000)
      timers.add(t)
    })
    const offArtC = api.onArtifactCleared(() => setArtifacts([]))
    const offT = api.onTabs((d) => {
      const t = d as TabInfo
      setTabs(t.tabs)
      setActiveId(t.activeId)
    })
    const offP = api.onPresence((d) => setPresence((prev) => ({ ...prev, ...(d as Record<string, Presence>) })))
    // 挂载后主动拉一次：弥补主进程启动早期推送早于订阅导致的丢失
    api.getPresence().then((p) => setPresence((prev) => ({ ...prev, ...p })))
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const offAt = api.onAttach((ev) => {
      setAttaches((prev) => {
        const idx = prev.findIndex((x) => x.id === ev.id)
        if (idx === -1) return [...prev, ev]
        const next = [...prev]
        next[idx] = ev
        return next
      })
      if (ev.status === 'done' || ev.status === 'failed') {
        const t = setTimeout(() => {
          setAttaches((prev) => prev.filter((x) => x.id !== ev.id))
          timers.delete(t)
        }, ev.status === 'done' ? 6000 : 12000)
        timers.add(t)
      }
    })
    const offD = api.onDownload((raw) => {
      const ev = raw as DownloadEvent
      setDownloads((prev) => {
        const idx = prev.findIndex((t) => t.savePath === ev.savePath)
        if (idx === -1) return [...prev, ev]
        const next = [...prev]
        next[idx] = ev
        return next
      })
      if (ev.status === 'done' || ev.status === 'failed') {
        const t = setTimeout(() => {
          setDownloads((prev) => prev.filter((x) => x.savePath !== ev.savePath))
          timers.delete(t)
        }, ev.status === 'done' ? 6000 : 9000)
        timers.add(t)
      }
    })

    const ro = new ResizeObserver(() => {
      const el = viewRef.current
      if (!el) return
      const r = el.getBoundingClientRect()
      api.setBounds({ x: r.x, y: r.y, width: r.width, height: r.height })
    })
    if (viewRef.current) ro.observe(viewRef.current)

    return () => {
      offA()
      offT()
      offP()
      offD()
      offArt()
      offArtU()
      offArtN()
      offArtC()
      offAt()
      offNP()
      timers.forEach(clearTimeout)
      ro.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const filtered = useMemo(() => {
    const kw = search.trim().toLowerCase()
    const list = kw ? accounts.filter((a) => a.name.toLowerCase().includes(kw)) : accounts
    return [...list].sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  }, [accounts, search])

  const openCount = tabs.length
  const loggedCount = accounts.filter((a) => presence[a.id] === 'logged').length
  const accMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts])
  const artList = useMemo(
    () =>
      artifacts.filter(
        (a) =>
          (artFilter === 'all' || a.accountId === artFilter) &&
          (artKindFilter === 'all' || a.kind === artKindFilter)
      ),
    [artifacts, artFilter, artKindFilter]
  )

  // 调试用：产物面板每次变化都在 DevTools 控制台打印一次完整数据，便于核对字段
  useEffect(() => {
    const list = artifacts
    console.log(`[产物面板] 列表变化 ${list.length} 条`, list)
    console.table(
      list.map((a) => ({
        id: a.id,
        账号: accMap.get(a.accountId)?.name ?? a.accountId,
        accountId: a.accountId,
        kind: a.kind,
        文件名: a.filename,
        大小: a.size,
        时间: new Date(a.time).toLocaleString(),
        convId: a.convId ?? '',
        prompt: a.prompt ?? '',
        thumb: a.thumb ? `${a.thumb.length} chars` : '',
        thumbSrc: a.thumbSrc ?? '',
        url: a.url
      }))
    )
  }, [artifacts, accMap])

  // 当前账号正在同步的任务：标题栏按钮同步显示进度，避免面板收起时看不到反馈
  const syncJob = attaches.find(
    (a) =>
      a.accountId === activeId &&
      (a.status === 'switching' || a.status === 'downloading' || a.status === 'injecting')
  )
  const syncLabel = syncJob
    ? syncJob.status === 'switching'
      ? '切换中…'
      : syncJob.status === 'injecting'
        ? '送入中…'
        : syncJob.total
          ? `同步中 ${Math.round(((syncJob.received ?? 0) / syncJob.total) * 100)}%`
          : '下载中…'
    : '同步文件'

const handleAdd = async (): Promise<void> => {
    if (!newName.trim()) {
      setAdding(false)
      return
    }
    await api.addAccount(newName)
    setNewName('')
    setAdding(false)
  }

  const handleRename = async (id: string): Promise<void> => {
    if (editName.trim()) await api.renameAccount(id, editName)
    setEditingId(null)
  }

  const handleDelete = async (a: Account): Promise<void> => {
    const ok = await api.confirm(`确定删除账号「${a.name}」？\n该账号的登录数据将一并清除，且不可恢复。`)
    if (ok) {
      await api.deleteAccount(a.id)
    }
  }

  /* ---------- 快捷短语 ---------- */

  // 标题栏按钮：面板收起或不在短语页时 → 展开并切到短语页；已在短语页 → 收起面板
  const togglePhrases = (): void => {
    if (panelOpen && panelTab === 'phrases') {
      setPanelOpen(false)
    } else {
      setPanelOpen(true)
      setPanelTab('phrases')
    }
  }

  useEffect(() => {
    return () => {
      if (phraseMsgTimer.current) clearTimeout(phraseMsgTimer.current)
    }
  }, [])

  const showPhraseMsg = (text: string): void => {
    if (phraseMsgTimer.current) clearTimeout(phraseMsgTimer.current)
    setPhraseMsg(text)
    phraseMsgTimer.current = setTimeout(() => {
      setPhraseMsg(null)
      phraseMsgTimer.current = null
    }, 4000)
  }

  const handleInsertPhrase = async (p: Phrase): Promise<void> => {
    if (!activeId || phraseEditId) return
    const res = await api.insertPhrase(activeId, p.text)
    if (res.status === 'ok') {
      // 开启自动发送时给出明确反馈：确认成功 / 未确认（页面可能未响应回车）
      if (res.autoSend) {
        showPhraseMsg(res.sent ? '已填入并发送' : '已填入，自动发送未确认，请检查输入框')
      } else {
        setPhraseMsg(null)
      }
      return
    }
    showPhraseMsg(
      res.status === 'no-editor'
        ? '当前页面没有输入框，请确认豆包页面已加载完成'
        : res.status === 'no-effect'
          ? '写入未生效，请重试'
          : res.status === 'no-view'
            ? '请先打开并切换到该账号'
            : `注入失败：${res.error ?? res.status}`
    )
  }

  const handleAddPhrase = async (): Promise<void> => {
    const t = phraseText.trim()
    if (!t) return
    const p = await api.addPhrase(t)
    if (p) {
      setPhrases((prev) => [...prev, p])
      setPhraseText('')
    }
  }

  const handleUpdatePhrase = async (id: string): Promise<void> => {
    const t = phraseEditText.trim()
    if (t) {
      const p = await api.updatePhrase(id, t)
      if (p) setPhrases((prev) => prev.map((x) => (x.id === id ? p : x)))
    }
    setPhraseEditId(null)
  }

  const handleDeletePhrase = async (id: string): Promise<void> => {
    await api.deletePhrase(id)
    setPhrases((prev) => prev.filter((x) => x.id !== id))
    if (phraseEditId === id) setPhraseEditId(null)
  }

  return (
    <div className="app">
      {/* 顶部：标签页栏 + 窗口控制 */}
      <header className={`titlebar ${isMac ? '' : 'win'}`}>
        {!isMac && <div className="app-title">豆包多开管理器</div>}
        <div className="tabstrip">
          {tabs.map((t) => (
            <div
              key={t.id}
              className={`tab ${t.id === activeId ? 'active' : ''}`}
              onClick={() => api.openAccount(t.id)}
              title={t.name}
            >
              <span className="tab-dot" style={{ background: t.color }} />
              <span className="tab-name">{t.name}</span>
              <span
                className="tab-close"
                onClick={(e) => {
                  e.stopPropagation()
                  api.closeTab(t.id)
                }}
              >
                ×
              </span>
            </div>
          ))}
        </div>
        <button
          className={`sync-btn ${syncJob ? 'active' : ''}`}
          disabled={!activeId || !!syncJob}
          title={activeId ? '把公网文件链接同步到新对话或新工作任务' : '请先打开账号'}
          onClick={() => void api.openSync()}
        >
          {syncJob ? (
            <span className="sync-spinner" />
          ) : (
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
              <path d="M7 1.5v7m0 0L4.4 5.9M7 8.5l2.6-2.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M2.2 9.2v1.4a1.4 1.4 0 001.4 1.4h6.8a1.4 1.4 0 001.4-1.4V9.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          )}
          {syncLabel}
        </button>
        <button
          className={`sync-btn phrase-btn ${panelOpen && panelTab === 'phrases' ? 'on' : ''}`}
          title={activeId ? '点击短语快速填入当前账号的输入框' : '点击短语快速填入输入框（需先打开账号）'}
          onClick={togglePhrases}
        >
          <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
            <path d="M2.5 3.5h9M2.5 7h6.5M2.5 10.5h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
          快捷短语
        </button>
        <button
          className={`panel-toggle ${panelOpen ? 'on' : ''}`}
          title="素材面板"
          onClick={() => setPanelOpen((v) => !v)}
        >
          <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
            <rect x="1" y="1" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.2" />
            <path d="M9 1v12" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
        <button className="panel-toggle" title="设置" onClick={() => void api.openSettings()}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="2" />
            <path
              d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        {!isMac && (
          <div className="win-controls">
            <button className="wc-btn" onClick={() => api.winControl('min')} title="最小化">
              <svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 5h10" stroke="currentColor" strokeWidth="1" /></svg>
            </button>
            <button className="wc-btn" onClick={() => api.winControl('max')} title="最大化/还原">
              <svg width="10" height="10" viewBox="0 0 10 10"><rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" /></svg>
            </button>
            <button className="wc-btn close" onClick={() => api.winControl('close')} title="关闭（隐藏到托盘）">
              <svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1" /></svg>
            </button>
          </div>
        )}
      </header>

      <div className="body">
        {/* 左侧：账号列表 */}
        <aside className="sidebar" style={{ width: sideW }}>
          <div className="side-head">
            {adding ? (
              <input
                className="add-input"
                autoFocus
                placeholder="账号名称，回车确认"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleAdd()
                  if (e.key === 'Escape') {
                    setAdding(false)
                    setNewName('')
                  }
                }}
                onBlur={() => void handleAdd()}
              />
            ) : (
              <button className="add-btn" onClick={() => setAdding(true)}>
                <svg width="12" height="12" viewBox="0 0 12 12"><path d="M6 1v10M1 6h10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
                添加账号
              </button>
            )}
          </div>

          <div className="search-box">
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
              <circle cx="6" cy="6" r="4.6" stroke="currentColor" strokeWidth="1.3" />
              <path d="M9.5 9.5L13 13" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
            <input placeholder="搜索账号" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>

          <div className="acc-list">
            {filtered.map((a) => {
              const p = PRESENCE_META[presence[a.id] ?? 'unknown']
              return (
                <div
                  key={a.id}
                  className={`acc-item ${a.id === activeId ? 'active' : ''}`}
                  onClick={() => api.openAccount(a.id)}
                  onDoubleClick={() => {
                    setEditingId(a.id)
                    setEditName(a.name)
                  }}
                >
                  <Avatar name={a.name} color={a.color} />
                  {editingId === a.id ? (
                    <input
                      className="rename-input"
                      autoFocus
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleRename(a.id)
                        if (e.key === 'Escape') setEditingId(null)
                      }}
                      onBlur={() => void handleRename(a.id)}
                      onClick={(e) => e.stopPropagation()}
                    />
                  ) : (
                    <>
                      <div className="acc-info">
                        <div className="acc-name">{a.name}</div>
                        <div className={`acc-status ${p.className}`}>
                          <span className="acc-status-text">
                            {p.label}
                            {a.nickname && presence[a.id] === 'logged' ? ` · ${a.nickname}` : ''}
                          </span>
                        </div>
                      </div>
                      <div className="acc-actions">
                        <button
                          title="重命名"
                          onClick={(e) => {
                            e.stopPropagation()
                            setEditingId(a.id)
                            setEditName(a.name)
                          }}
                        >
                          <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
                            <path d="M9.5 1.8l2.7 2.7L4.7 12H2V9.3l7.5-7.5z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                          </svg>
                        </button>
                        <button
                          title="删除"
                          className="danger"
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleDelete(a)
                          }}
                        >
                          <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
                            <path d="M2 3.5h10M5.5 3.5V2h3v1.5M3.5 3.5L4 12h6l.5-8.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )
            })}
            {!filtered.length && <div className="acc-empty">{accounts.length ? '没有匹配的账号' : '还没有账号，点击上方「添加账号」开始'}</div>}
          </div>

          <div className="side-foot">
            共 {accounts.length} 个账号 · {loggedCount} 已登录 · 已打开 {openCount}
          </div>
        </aside>

        <div className="sidebar-resizer" onMouseDown={startSideResize} />

        {/* 中间：网页容器 */}
        <main className="view-area" ref={viewRef}>
          {!activeId && (
            <div className="empty-state">
              <div className="empty-logo">豆</div>
              <h1>豆包多开管理器</h1>
              <p>每个账号拥有独立的隔离会话，登录互不干扰</p>
              <p className="sub">点击左侧账号打开标签页 · 关闭窗口会最小化到托盘</p>
            </div>
          )}
        </main>

        {/* 右侧：产物面板 */}
        {panelOpen && (
          <>
            <div className="panel-resizer" onMouseDown={startResize} />
            <aside className="art-panel" style={{ width: panelW }}>
            <div className="art-head">
              <div className="art-tabs">
                <button
                  className={panelTab === 'preview' ? 'on' : ''}
                  onClick={() => setPanelTab('preview')}
                >
                  <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
                    <rect x="1" y="2" width="12" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
                    <circle cx="4.8" cy="5.5" r="1.1" fill="currentColor" />
                    <path d="M2.5 10.5l3-3 2 2 2.5-2.5 1.5 1.5" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinejoin="round" />
                  </svg>
                  预览
                </button>
                <button
                  className={panelTab === 'artifacts' ? 'on' : ''}
                  onClick={() => setPanelTab('artifacts')}
                >
                  <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
                    <path d="M1.5 3.5A1.5 1.5 0 013 2h2.6l1.2 1.5H11A1.5 1.5 0 0112.5 5v5A1.5 1.5 0 0111 11.5H3A1.5 1.5 0 011.5 10V3.5z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                  </svg>
                  产物
                </button>
                <button
                  className={panelTab === 'phrases' ? 'on' : ''}
                  onClick={() => setPanelTab('phrases')}
                >
                  <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
                    <path d="M2.5 3h9M2.5 6.5h6.5M2.5 10h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                  </svg>
                  短语
                </button>
              </div>
            </div>
            {panelTab === 'artifacts' && (
              <div className="art-sub">
                <select
                  className="art-filter"
                  value={artFilter}
                  onChange={(e) => setArtFilter(e.target.value)}
                >
                  <option value="all">全部账号</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                <select
                  className="art-filter art-kind"
                  value={artKindFilter}
                  onChange={(e) => setArtKindFilter(e.target.value as 'all' | 'image' | 'video')}
                >
                  <option value="all">全部类型</option>
                  <option value="image">图片</option>
                  <option value="video">视频</option>
                </select>
                <button
                  className="art-clear"
                  onClick={() => {
                    void api.confirm('确定清空全部产物记录？已下载的本地文件不受影响').then((ok) => {
                      if (ok) api.clearArtifacts()
                    })
                  }}
                >
                  清空
                </button>
              </div>
            )}
            {panelTab === 'phrases' ? (
              <div className="phrase-tab">
                {phraseMsg && <div className="phrase-msg">{phraseMsg}</div>}
                <div className="phrase-list">
                  {phrases.map((p) =>
                    phraseEditId === p.id ? (
                      <div className="phrase-item editing" key={p.id}>
                        <textarea
                          autoFocus
                          className="phrase-edit"
                          value={phraseEditText}
                          onChange={(e) => setPhraseEditText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void handleUpdatePhrase(p.id)
                            if (e.key === 'Escape') setPhraseEditId(null)
                          }}
                        />
                        <div className="phrase-edit-row">
                          <button className="phrase-save" onClick={() => void handleUpdatePhrase(p.id)}>
                            保存
                          </button>
                          <button className="phrase-cancel" onClick={() => setPhraseEditId(null)}>
                            取消
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="phrase-item" key={p.id} onClick={() => void handleInsertPhrase(p)}>
                        <div className="phrase-text" title={p.text}>
                          {p.text}
                        </div>
                        <div className="phrase-actions">
                          <button
                            title="编辑"
                            onClick={(e) => {
                              e.stopPropagation()
                              setPhraseEditId(p.id)
                              setPhraseEditText(p.text)
                            }}
                          >
                            <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
                              <path d="M9.5 1.8l2.7 2.7L4.7 12H2V9.3l7.5-7.5z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                            </svg>
                          </button>
                          <button
                            className="danger"
                            title="删除"
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleDeletePhrase(p.id)
                            }}
                          >
                            <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
                              <path d="M2 3.5h10M5.5 3.5V2h3v1.5M3.5 3.5L4 12h6l.5-8.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          </button>
                        </div>
                      </div>
                    )
                  )}
                  {!phrases.length && <div className="phrase-empty">还没有短语，在下方添加后点击即可填入</div>}
                </div>
                <div className="phrase-add">
                  <textarea
                    className="phrase-input"
                    placeholder="输入短语内容（Ctrl/Cmd+Enter 添加）"
                    value={phraseText}
                    onChange={(e) => setPhraseText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void handleAddPhrase()
                    }}
                  />
                  <button
                    className="phrase-add-btn"
                    disabled={!phraseText.trim()}
                    onClick={() => void handleAddPhrase()}
                  >
                    添加
                  </button>
                </div>
              </div>
            ) : panelTab === 'preview' ? (
              pvItem ? (
                <div className="pv">
                  <div className="pv-stage">
                    {pvItem.kind === 'image' ? (
                      <img
                        src={`artifactstream://v/${pvItem.id}`}
                        alt={pvItem.filename}
                        style={{ transform: `scale(${pvZoom / 100})` }}
                      />
                    ) : (
                      <video src={`artifactstream://v/${pvItem.id}`} controls autoPlay />
                    )}
                  </div>
                  <div className="pv-bar">
                    <button
                      className="pv-ico"
                      disabled={pvIdx <= 0}
                      onClick={() => openPreview(artifacts[pvIdx - 1])}
                      title="上一个"
                    >
                      <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                        <path d="M8.8 3L5 7l3.8 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                    <span className="pv-count">
                      {pvIdx + 1}/{artifacts.length}
                    </span>
                    <button
                      className="pv-ico"
                      disabled={pvIdx < 0 || pvIdx >= artifacts.length - 1}
                      onClick={() => openPreview(artifacts[pvIdx + 1])}
                      title="下一个"
                    >
                      <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                        <path d="M5.2 3L9 7l-3.8 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                    {pvItem.kind === 'image' && (
                      <>
                        <i className="pv-sep" />
                        <button
                          className="pv-ico"
                          onClick={() => setPvZoom((z) => Math.max(25, z - 25))}
                          title="缩小"
                        >
                          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                            <path d="M3 7h8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                          </svg>
                        </button>
                        <span className="pv-count pv-zoom">{pvZoom}%</span>
                        <button
                          className="pv-ico"
                          onClick={() => setPvZoom((z) => Math.min(400, z + 25))}
                          title="放大"
                        >
                          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                            <path d="M7 3v8M3 7h8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                          </svg>
                        </button>
                      </>
                    )}
                    <i className="pv-sep" />
                    <button
                      className="pv-ico pv-dl"
                      onClick={() => void api.downloadArtifact(pvItem.id)}
                      title="下载"
                    >
                      <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                        <path d="M7 2v7m0 0L4.2 6.2M7 9l2.8-2.8M2.5 11.5h9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="art-empty">
                  暂无预览
                  <span>点击「产物」标签里的卡片即可预览</span>
                </div>
              )
            ) : (
              <div className="art-list">
              {artList.map((a) => {
                const acc = accMap.get(a.accountId)
                return (
                  <div className="art-card" key={a.id}>
                    {a.kind === 'image' ? (
                      <ImageThumb a={a} onOpen={() => openPreview(a)} />
                    ) : a.thumb ? (
                      <div className="art-thumb video" onClick={() => openPreview(a)}>
                        <img src={a.thumb} alt={a.filename} />
                        <span className="play">▶</span>
                        {a.projectName && <span className="art-proj">{a.projectName}</span>}
                        <span className="art-time">{fmtTime(a.time)}</span>
                      </div>
                    ) : (
                      <VideoThumb
                        src={`artifactstream://v/${a.id}?thumb=1`}
                        name={a.filename}
                        time={fmtTime(a.time)}
                        project={a.projectName}
                        onOpen={() => openPreview(a)}
                      />
                    )}
                    <div className="art-meta" title={a.filename}>
                      <span className="dot" style={{ background: acc?.color ?? '#ccc' }} title={acc?.name} />
                      <span className="aname">{acc?.name ?? '未知账号'}</span>
                      <button className="dl" onClick={() => void api.downloadArtifact(a.id)}>
                        下载
                      </button>
                    </div>
                    <div className="art-name" title={a.filename}>
                      {a.filename}
                    </div>
                  </div>
                )
              })}
              {!artList.length && (
                <div className="art-empty">
                  还没有产物
                  <span>在账号里生成图片/视频后，会自动出现在这里</span>
                </div>
              )}
              </div>
            )}
          </aside>
          </>
        )}
      </div>

      {/* 右下角：新产物提醒 + 下载提示 + 应用更新提示 */}
      <div className="toast-area">
        {(() => {
          const s = updateSnap
          if (!s) return null
          const key = `${s.status}:${s.latest ?? ''}`
          // available 由用户关闭后不重复弹（定时检查会重推同状态）；检查失败只在设置页反馈
          const toastable =
            ['available', 'downloading', 'ready', 'downloaded'].includes(s.status) ||
            (s.status === 'error' && !!s.latest)
          if (!toastable || updDismissed === key) return null
          const pct = s.total > 0 ? Math.round((s.received / s.total) * 100) : null
          const iconCls =
            s.status === 'error' ? 'err' : s.status === 'available' ? 'up' : s.status === 'downloading' ? 'run' : 'ok'
          const iconChar =
            s.status === 'error' ? '!' : s.status === 'available' ? '⬆' : s.status === 'downloading' ? '↓' : '✓'
          const name =
            s.status === 'available'
              ? `发现新版本 ${s.latest}`
              : s.status === 'downloading'
                ? `正在下载新版本 ${s.latest ?? ''}`
                : s.status === 'ready'
                  ? '安装包已就绪'
                  : s.status === 'downloaded'
                    ? `新版本 ${s.latest ?? ''} 已就绪`
                    : '更新下载失败'
          const meta =
            s.status === 'downloading' ? (pct !== null ? `${pct}%` : '下载中…') : s.status === 'available' ? '可更新' : s.status === 'error' ? '失败' : '待安装'
          let action: { label: string; fn: () => void } | null = null
          if (s.status === 'available') action = { label: '立即更新', fn: () => void api.downloadUpdate() }
          else if (s.status === 'ready' || s.status === 'downloaded') action = { label: s.status === 'ready' ? '打开安装包' : '重启并安装', fn: () => api.installUpdate() }
          else if (s.status === 'error') action = { label: '重试', fn: () => void api.downloadUpdate() }
          return (
            <div className={`toast upd ${s.status === 'error' ? 'failed' : ''}`}>
              <div className="toast-row">
                <span className={`toast-icon ${iconCls}`}>{iconChar}</span>
                <span className="toast-name">{name}</span>
                <span className="toast-meta">{meta}</span>
                <button
                  className="toast-upd-close"
                  title="关闭"
                  onClick={() => setUpdDismissed(key)}
                >
                  ×
                </button>
              </div>
              {s.status === 'available' && s.notes && <div className="toast-reason upd-notes">{s.notes}</div>}
              {s.status === 'error' && s.error && <div className="toast-reason">{s.error}</div>}
              {s.status === 'downloading' && (
                <>
                  <div className={`toast-bar${pct === null ? ' indeterminate' : ''}`}>
                    <i style={pct !== null ? { width: `${pct}%` } : undefined} />
                  </div>
                  <div className="toast-foot">
                    <span className="toast-bytes">
                      {s.total > 0 ? `${fmtBytes(s.received)} / ${fmtBytes(s.total)}` : `已下载 ${fmtBytes(s.received)}`}
                    </span>
                  </div>
                </>
              )}
              {action && (
                <div className="toast-foot">
                  <span />
                  <button className="toast-upd-btn" onClick={action.fn}>
                    {action.label}
                  </button>
                </div>
              )}
            </div>
          )
        })()}
        {artToasts.map((item) => (
          <div
            key={item.id}
            className="toast art-new"
            title="点击查看产物"
            onClick={() => {
              setPanelOpen(true)
              openPreview(item)
            }}
          >
            <div className="toast-row">
              <span className={`toast-icon ${item.kind === 'video' ? 'vid' : 'img'}`}>
                {item.kind === 'video' ? '▶' : '✦'}
              </span>
              <span className="toast-name">{item.filename}</span>
              <span className="toast-meta">{item.kind === 'video' ? '新视频已生成' : '新图片已生成'}</span>
            </div>
          </div>
        ))}
        {attaches.map((a) => {
          const pct = a.total && a.total > 0 ? Math.round(((a.received ?? 0) / a.total) * 100) : 0
          return (
            <div
              key={a.id}
              className={`toast ${a.status === 'failed' ? 'failed' : ''} ${a.status === 'done' ? 'done' : ''}`}
              title={a.reason ?? a.filePath ?? a.filename}
            >
              <div className="toast-row">
                <span
                  className={`toast-icon ${
                    a.status === 'failed' ? 'err' : a.status === 'done' ? 'ok' : 'run'
                  }`}
                >
                  {a.status === 'failed' ? '!' : a.status === 'done' ? '✓' : '↑'}
                </span>
                <span className="toast-name">{a.filename ?? '同步文件'}</span>
                <span className="toast-meta">
                  {a.status === 'switching' && '切换中…'}
                  {a.status === 'downloading' && (a.total ? `${pct}%` : '下载中…')}
                  {a.status === 'injecting' && '送入中…'}
                  {a.status === 'done' && '已注入'}
                  {a.status === 'failed' && '失败'}
                </span>
              </div>
              {a.status === 'failed' && a.reason && <div className="toast-reason">{a.reason}</div>}
              {a.status === 'downloading' && (
                <>
                  <div className="toast-bar">
                    <i style={{ width: `${pct}%` }} />
                  </div>
                  <div className="toast-foot">
                    <span className="toast-bytes">
                      {a.total
                        ? `${fmtBytes(a.received ?? 0)} / ${fmtBytes(a.total)}`
                        : `已下载 ${fmtBytes(a.received ?? 0)}`}
                    </span>
                    <button className="toast-cancel" onClick={() => api.cancelAttach(a.accountId)}>
                      取消
                    </button>
                  </div>
                </>
              )}
            </div>
          )
        })}
        {downloads.map((d) => {
          const known = d.total > 0
          const pct = known ? Math.round((d.received / d.total) * 100) : 0
          return (
            <div
              key={d.savePath}
              className={`toast ${d.status === 'failed' ? 'failed' : ''} ${d.status === 'done' ? 'done' : ''}`}
              title={d.status === 'done' ? '点击在访达中显示' : d.savePath}
              onClick={() => {
                if (d.status === 'done') api.revealDownload(d.savePath)
              }}
            >
              <div className="toast-row">
                <span
                  className={`toast-icon ${
                    d.status === 'failed' ? 'err' : d.status === 'done' ? 'ok' : 'run'
                  }`}
                >
                  {d.status === 'failed' ? '!' : d.status === 'done' ? '✓' : '↓'}
                </span>
                <span className="toast-name">{d.filename}</span>
                <span className="toast-meta">
                  {d.status === 'progressing' && (known ? `${pct}%` : `${fmtBytes(d.received)}`)}
                  {d.status === 'started' && '开始下载…'}
                  {d.status === 'done' && '已完成'}
                  {d.status === 'failed' && '下载失败'}
                </span>
              </div>
              {d.status !== 'done' && d.status !== 'failed' && (
                <>
                  <div className={`toast-bar${known ? '' : ' indeterminate'}`}>
                    <i style={known ? { width: `${pct}%` } : undefined} />
                  </div>
                  <div className="toast-foot">
                    <span className="toast-bytes">
                      {known
                        ? `${fmtBytes(d.received)} / ${fmtBytes(d.total)}`
                        : `${fmtBytes(d.received)} / 总长未知`}
                    </span>
                  </div>
                </>
              )}
              {d.status === 'done' && (
                <div className="toast-foot">
                  <span className="toast-bytes">{fmtBytes(d.total)}</span>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
