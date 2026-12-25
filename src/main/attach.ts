import { app, net, type WebContents } from 'electron'
import { doubaoSession } from './ua'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import type { NamingSettings } from './store'

type PushFn = (channel: string, payload: unknown) => void
type DebuggerSession = WebContents['debugger']

/** 同步目标：chat=新开一个对话，task=新工作任务 */
export type AttachTarget = 'chat' | 'task'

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

/** 单份诊断日志大小上限 */
const MAX_LOG_BYTES = 2 * 1024 * 1024
/** 单个文件体积上限 */
const MAX_BYTES = 512 * 1024 * 1024
/** 粘贴兜底路径的上限（需要 base64 传给页面，过大不划算） */
const MAX_PASTE_BYTES = 48 * 1024 * 1024
/** 整体下载超时 */
const OVERALL_TIMEOUT = 10 * 60_000
/** 注入成功后保留临时文件的时长：Chromium 在上传读取时才打开文件，不能立即删除 */
const KEEP_MS = 15 * 60_000
const MAX_REDIRECTS = 5
/** zip 解压：最多保留的文件数（多目录 zip 每目录约 7 个文件，7+ 目录需要 50+） */
const MAX_ZIP_FILES = 100
/** zip 解压：解压后总大小上限，防止压缩炸弹 */
const MAX_ZIP_BYTES = 200 * 1024 * 1024
/** .txt 按文本注入时的字符上限，超出直接截断 */
const MAX_TEXT_CHARS = 200_000
/** 文本注入前固定追加的提示语（后接换行） */
/** 固定提示词后半段（与「图片/文件」措辞无关的部分；开头一句按模式拼接） */
const TEXT_PROMPT_TAIL =
  '使用 Seedance 2.0 mini 模型，输出 720P。所有参数均已明确，不要提问、不要确认、不要追问，也不要等待回复，立即开始生成。'

/* ---------------- 通用小工具 ---------------- */

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function fmtBytes(n: number): string {
  if (!n) return '0B'
  const units = ['B', 'KB', 'MB', 'GB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(i === 0 ? 0 : 1)}${units[i]}`
}

function errMsg(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === 'AbortError') return '请求已中断'
    const m = e.message || e.name
    if (/ENOTFOUND|EAI_AGAIN/.test(m)) return '域名解析失败'
    if (/ECONNREFUSED/.test(m)) return '连接被拒绝'
    if (/ETIMEDOUT|timed out/i.test(m)) return '连接超时'
    return m
  }
  return String(e)
}

function parseTarget(raw: string): URL {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new Error('链接格式不正确')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http/https 链接')
  return u
}

/* ---------------- 文件名 / 类型推断 ---------------- */

/** MIME -> 可接受的扩展名；下载后按真实 MIME 纠正扩展名，避免盲信 URL 路径 */
const MIME_EXTS: Array<{ mime: string; exts: string[] }> = [
  { mime: 'image/png', exts: ['.png'] },
  { mime: 'image/jpeg', exts: ['.jpg', '.jpeg'] },
  { mime: 'image/gif', exts: ['.gif'] },
  { mime: 'image/webp', exts: ['.webp'] },
  { mime: 'image/bmp', exts: ['.bmp'] },
  { mime: 'image/avif', exts: ['.avif'] },
  { mime: 'image/svg+xml', exts: ['.svg'] },
  { mime: 'video/mp4', exts: ['.mp4', '.m4v'] },
  { mime: 'video/quicktime', exts: ['.mov'] },
  { mime: 'video/webm', exts: ['.webm'] },
  { mime: 'video/x-matroska', exts: ['.mkv'] },
  { mime: 'audio/mpeg', exts: ['.mp3'] },
  { mime: 'audio/wav', exts: ['.wav'] },
  { mime: 'audio/x-wav', exts: ['.wav'] },
  { mime: 'audio/mp4', exts: ['.m4a'] },
  { mime: 'application/pdf', exts: ['.pdf'] },
  { mime: 'application/zip', exts: ['.zip'] },
  { mime: 'application/x-zip-compressed', exts: ['.zip'] },
  { mime: 'application/x-rar-compressed', exts: ['.rar'] },
  { mime: 'application/vnd.rar', exts: ['.rar'] },
  { mime: 'application/x-7z-compressed', exts: ['.7z'] },
  { mime: 'application/gzip', exts: ['.gz'] },
  { mime: 'application/x-tar', exts: ['.tar'] },
  { mime: 'application/msword', exts: ['.doc'] },
  { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', exts: ['.docx'] },
  { mime: 'application/vnd.ms-excel', exts: ['.xls'] },
  { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', exts: ['.xlsx'] },
  { mime: 'application/vnd.ms-powerpoint', exts: ['.ppt'] },
  { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', exts: ['.pptx'] },
  { mime: 'text/plain', exts: ['.txt'] },
  { mime: 'text/csv', exts: ['.csv'] },
  { mime: 'text/markdown', exts: ['.md'] },
  { mime: 'application/json', exts: ['.json'] }
]

function extsOfMime(mime: string): string[] {
  return MIME_EXTS.find((m) => m.mime === mime)?.exts ?? []
}

function sanitizeName(raw: string): string {
  let name = raw
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
  if (!name) name = `file-${Date.now()}`
  if (name.length > 120) {
    const ext = path.extname(name)
    name = name.slice(0, Math.max(1, 120 - ext.length)) + ext
  }
  return name
}

function filenameFromDisposition(cd: string | null): string | null {
  if (!cd) return null
  const star = cd.match(/filename\*\s*=\s*([^;]+)/i)
  if (star) {
    const v = star[1].trim().replace(/^"|"$/g, '')
    const m = v.match(/^([^']*)'[^']*'(.*)$/)
    const encoded = m ? m[2] : v
    try {
      return decodeURIComponent(encoded)
    } catch {
      return encoded
    }
  }
  const quoted = cd.match(/filename\s*=\s*"([^"]*)"/i)
  if (quoted) return quoted[1]
  const plain = cd.match(/filename\s*=\s*([^;]+)/i)
  return plain ? plain[1].trim() : null
}

function nameFromUrl(u: URL): string {
  const seg = u.pathname.split('/').filter(Boolean).pop() ?? ''
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

/** Content-Disposition / URL 名 + 真实 MIME 综合定名，MIME 与扩展名冲突时以 MIME 为准 */
function finalizeName(raw: string, mime: string): string {
  let name = sanitizeName(raw)
  const exts = extsOfMime(mime)
  if (!exts.length) return name
  const ext = path.extname(name).toLowerCase()
  if (!ext) return name + exts[0]
  if (!exts.includes(ext)) return name.slice(0, name.length - ext.length) + exts[0]
  return name
}

async function uniqueFilePath(dir: string, filename: string): Promise<string> {
  const ext = path.extname(filename)
  const stem = path.basename(filename, ext)
  let p = path.join(dir, filename)
  let n = 1
  while (fs.existsSync(p)) {
    p = path.join(dir, `${stem}-${n++}${ext}`)
  }
  return p
}

/* ---------------- zip 解压（纯 Node，避免引入依赖或依赖系统 unzip） ---------------- */

interface ZipEntry {
  name: string
  method: number
  compSize: number
  uncompSize: number
  localOffset: number
}

/** 读取 zip 中央目录，返回条目列表（不支持 ZIP64） */
function readZipEntries(buf: Buffer): ZipEntry[] {
  const sigEocd = 0x06054b50
  const sigCd = 0x02014b50
  const minPos = Math.max(0, buf.length - 65557)
  let eocd = -1
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === sigEocd) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件')
  const count = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('暂不支持 ZIP64 格式的压缩包')
  const entries: ZipEntry[] = []
  let p = cdOffset
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== sigCd) break
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    entries.push({
      name,
      method: buf.readUInt16LE(p + 10),
      compSize: buf.readUInt32LE(p + 20),
      uncompSize: buf.readUInt32LE(p + 24),
      localOffset: buf.readUInt32LE(p + 42)
    })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/** 解出单个条目内容（支持 store / deflate） */
function readZipEntryData(buf: Buffer, entry: ZipEntry): Buffer {
  const p = entry.localOffset
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) {
    throw new Error(`zip 条目损坏：${entry.name}`)
  }
  const nameLen = buf.readUInt16LE(p + 26)
  const extraLen = buf.readUInt16LE(p + 28)
  const start = p + 30 + nameLen + extraLen
  const data = buf.subarray(start, start + entry.compSize)
  if (entry.method === 0) return Buffer.from(data)
  if (entry.method === 8) {
    return zlib.inflateRawSync(data, { maxOutputLength: MAX_ZIP_BYTES })
  }
  throw new Error(`暂不支持 zip 压缩方式 ${entry.method}（${entry.name}）`)
}

/** 仅保留安全的文件名（扁平化，去掉目录与隐藏文件） */
function safeZipName(raw: string): string | null {
  const base = raw.split(/[\\/]/).filter(Boolean).pop() ?? ''
  if (!base || base.startsWith('.') || raw.startsWith('__MACOSX/')) return null
  return sanitizeName(base)
}

/** zip 条目的根目录名：`dirA/x.mp4` -> 'dirA'；根下散落文件 / __MACOSX / 隐藏目录返回 null */
function zipRootDir(raw: string): string | null {
  if (raw.startsWith('__MACOSX/')) return null
  const parts = raw.split(/[\\/]/).filter(Boolean)
  if (parts.length < 2) return null
  const first = parts[0]
  if (!first || first.startsWith('.') || first.startsWith('__MACOSX')) return null
  return first
}

/** 扩展名 -> MIME，用于解压后的文件注入 */
function mimeOfName(name: string): string {
  const ext = path.extname(name).toLowerCase()
  const hit = MIME_EXTS.find((m) => m.exts.includes(ext))
  return hit?.mime ?? 'application/octet-stream'
}

function isZipName(name: string, mime: string): boolean {
  return path.extname(name).toLowerCase() === '.zip' || /zip/.test(mime)
}

function isTextName(name: string): boolean {
  return path.extname(name).toLowerCase() === '.txt'
}

/** 读取 .txt 文本内容（UTF-8，去 BOM；长度限制由 injectText 统一处理） */
async function readTextContent(filePath: string): Promise<string> {
  const raw = await fsp.readFile(filePath, 'utf8')
  return raw.replace(/^\uFEFF/, '')
}

/** 命名预设对应的模板（与渲染层 NAMING_PRESETS 保持一致）；custom 模板存于设置里 */
const NAMING_TEMPLATES: Record<Exclude<NamingSettings['mode'], 'custom'>, string> = {
  filename: '{filename}',
  prefix: '生成{filename}',
  dated: '{filename}-{MMDD}'
}

/** 模板占位符替换：{filename} 文件名去扩展名、{ext} 扩展名、{date}/{time}/{MMDD} 日期时间 */
function applyNamingTemplate(tpl: string, filename: string, now = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const map: Record<string, string> = {
    filename: path.basename(filename, path.extname(filename)).trim(),
    ext: path.extname(filename).replace(/^\./, ''),
    date: `${now.getMonth() + 1}-${now.getDate()}`,
    MMDD: `${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`
  }
  return tpl.replace(/\{(\w+)\}/g, (m, k: string) => map[k] ?? m)
}

/* ---------------- 页面注入表达式 ---------------- */

const FIND_FILE_INPUT = `(() => {
  const list = Array.from(document.querySelectorAll('input[type="file"]'));
  return list.find((n) => !n.disabled) || null;
})()`

/** 定位并点击附件按钮；返回命中的选择器与节点信息，便于诊断 */
const CLICK_UPLOAD = `(() => {
  const sels = [
    '[data-testid*="upload"]',
    '[data-testid*="attach"]',
    'button[aria-label*="上传"]',
    '[role="button"][aria-label*="上传"]',
    'button[aria-label*="附件"]',
    '[role="button"][aria-label*="附件"]',
    'button[title*="上传"]',
    'button[title*="附件"]'
  ];
  for (const s of sels) {
    const nodes = Array.from(document.querySelectorAll(s));
    const el = nodes.find((n) => {
      const tid = n.getAttribute('data-testid') || '';
      return tid !== 'chat_input_input' && !tid.includes('attachment_file_item');
    });
    if (el && typeof el.click === 'function') {
      el.click();
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      return {
        selector: s,
        tag: el.tagName.toLowerCase(),
        testid: el.getAttribute('data-testid'),
        aria: el.getAttribute('aria-label'),
        title: el.getAttribute('title'),
        rect: r ? [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] : null,
        html: (el.outerHTML || '').slice(0, 300)
      };
    }
  }
  return null;
})()`

/** 兜底：向 tiptap 编辑器合成 paste / drop 事件（支持多个文件），并回传完整诊断信息 */
const PASTE_INTO_EDITOR = `async (itemsJson) => {
  const items = JSON.parse(itemsJson);
  const container = document.querySelector('[data-testid="chat_input_input"]');
  // 关键：ProseMirror 的事件监听挂在真正的 contenteditable 根节点 .ProseMirror 上，
  // chat_input_input 只是外层容器，事件不会向下冒泡到编辑器，必须直接派发到根节点
  const editor = document.querySelector('.tiptap.ProseMirror')
    || (container ? container.querySelector('[contenteditable="true"]') : null)
    || container;
  if (!editor) return { status: 'no-editor' };
  try { editor.focus(); } catch (e) { /* ignore */ }
  try {
    // 真实附件节点：attachment_area / attachment-video-card / attachment-delete-btn。
    // attachment_file_item 是旧版结构，线上页面已不再使用，仅作兼容保留。
    const signal = () => {
      const q = (s) => document.querySelectorAll(s).length;
      return {
        fileItem: q('[data-testid="attachment_file_item"]'),
        area: q('[data-testid="attachment_area"]'),
        videoCard: q('[data-testid*="attachment-video-card"]'),
        imageCard: q('[data-testid*="attachment-image-card"]'),
        fileCard: q('[data-testid*="attachment-file-card"]'),
        deleteBtn: q('[data-testid="attachment-delete-btn"]'),
        uploading: q('[data-testid*="upload-progress"], [data-testid*="uploading"], [data-testid*="attachment_loading"], [class*="uploading"]')
      };
    };
    const attached = (s, b) => s.fileItem > b.fileItem || s.area > b.area
      || s.videoCard > b.videoCard || s.imageCard > b.imageCard
      || s.fileCard > b.fileCard || s.deleteBtn > b.deleteBtn
      || s.uploading > b.uploading;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitSignal = async (baseline, deadline) => {
      let state = signal();
      while (!attached(state, baseline) && Date.now() < deadline) {
        await sleep(100);
        state = signal();
      }
      return { hit: attached(state, baseline), state: state };
    };
    const attachNodes = () => Array.from(document.querySelectorAll('[data-testid*="attach"]'))
      .map((n) => n.getAttribute('data-testid')).slice(0, 20);
    const before = signal();
    const active = document.activeElement;
    const files = items.map((it) => {
      const bin = atob(it.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new File([bytes], it.name, { type: it.mime || 'application/octet-stream' });
    });
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    const diag = {
      editorTag: editor.tagName.toLowerCase(),
      editorCls: (editor.getAttribute('class') || '').slice(0, 120),
      editorIsProseMirror: editor.classList.contains('ProseMirror'),
      editorContentEditable: !!editor.isContentEditable,
      editorTextBefore: (editor.textContent || '').slice(0, 200),
      activeIsEditor: !!active && (active === editor || editor.contains(active)),
      activeDesc: active ? ((active.tagName || '') + ' ' + (active.getAttribute('data-testid') || '') + ' ' + (active.getAttribute('class') || '')).slice(0, 160) : '',
      fileSize: files.reduce((n, f) => n + f.size, 0),
      fileType: files.map((f) => f.type).join(','),
      fileCount: files.length,
      dtItems: dt.items.length,
      signalsBefore: before,
      attachNodesBefore: attachNodes()
    };
    editor.dispatchEvent(new ClipboardEvent('paste', {
      bubbles: true, cancelable: true, clipboardData: dt
    }));
    // 上传中可能只有 loading/进度节点，给足 2s 观察窗口再判断是否需要 drop 兜底
    let result = await waitSignal(before, Date.now() + 2000);
    let via = result.hit ? 'paste' : '';
    if (!result.hit) {
      editor.dispatchEvent(new DragEvent('drop', {
        bubbles: true, cancelable: true, dataTransfer: dt
      }));
      result = await waitSignal(before, Date.now() + 3000);
      via = result.hit ? 'drop' : '';
    }
    return Object.assign({}, diag, {
      status: result.hit ? 'ok' : 'no-effect',
      via: via || 'none',
      signalsAfter: result.state,
      attachNodesAfter: attachNodes(),
      editorTextAfter: (editor.textContent || '').slice(0, 200)
    });
  } catch (e) {
    return { status: 'error', error: String(e) };
  }
}`

/** 把纯文本写入 tiptap 编辑器（不生成附件）：优先 paste，未生效再退回 insertText。
 *  mode：append 光标移到末尾后写入（默认）/ prepend 写到开头 / replace 全选清空后写入；
 *  autoSend：写入成功后模拟回车发送，以输入框被清空为发送成功判定，未确认时 sent=false。
 *  供快捷短语功能执行：wc.executeJavaScript(`(${PASTE_TEXT_INTO_EDITOR})(${JSON.stringify(text)}, ${JSON.stringify(mode)}, ${autoSend})`)；
 *  同步文件注入仅传 text，按默认 append 行为写入。 */
export const PASTE_TEXT_INTO_EDITOR = `async (text, mode = 'append', autoSend = false) => {
  const container = document.querySelector('[data-testid="chat_input_input"]');
  const editor = document.querySelector('.tiptap.ProseMirror')
    || (container ? container.querySelector('[contenteditable="true"]') : null)
    || container;
  if (!editor) return { status: 'no-editor' };
  const before = (editor.textContent || '').length;
  try { editor.focus(); } catch (e) { /* ignore */ }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 按写入位置摆放光标/选区：append 移到末尾、prepend 移到开头、replace 全选后清空
  try {
    const sel = window.getSelection();
    if (sel) {
      // 光标精确落在文本节点上：元素边界的 offset 是子节点索引，部分编辑器读取会产生位置歧义
      const textNodeAt = (pos) => {
        const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
        let node = null;
        let last = null;
        while ((node = walker.nextNode())) {
          last = node;
          if (pos === 'start') return node;
        }
        return last;
      };
      if (mode === 'replace') {
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete');
      } else {
        const tn = textNodeAt(mode === 'prepend' ? 'start' : 'end');
        const range = document.createRange();
        if (tn) {
          range.setStart(tn, mode === 'prepend' ? 0 : tn.length);
          range.collapse(true);
        } else {
          range.selectNodeContents(editor);
          range.collapse(mode === 'prepend');
        }
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  } catch (e) { /* ignore */ }
  // ProseMirror 接管 paste 且按其「内部选区」决定插入位置；它对 DOM selectionchange 有约 20ms 的防抖同步。
  // 程序化改光标/清空后立即 paste 会抢在同步之前执行，导致 prepend/replace 落在原光标处（末尾），故先等待同步完成。
  await sleep(120);
  let via = '';
  try {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    editor.dispatchEvent(new ClipboardEvent('paste', {
      bubbles: true, cancelable: true, clipboardData: dt
    }));
    via = 'paste';
  } catch (e) { /* ignore */ }
  const deadline = Date.now() + 1500;
  let after = before;
  // replace 以「写入后有内容」为生效判定（清空后写入）；其余以长度增加判定
  const hit = () => (mode === 'replace' ? after > 0 : after > before);
  while (Date.now() < deadline) {
    after = (editor.textContent || '').length;
    if (hit()) break;
    await sleep(100);
  }
  if (!hit()) {
    try {
      const ok = document.execCommand('insertText', false, text);
      if (ok) via = 'insertText';
    } catch (e) { /* ignore */ }
    await sleep(150);
    after = (editor.textContent || '').length;
  }
  if (!hit()) return { status: 'no-effect', via: via || 'none', before, after };
  // 自动发送：先派发回车，输入框未被清空再尝试点发送按钮；以文本清空为发送成功信号
  let sent = false;
  if (autoSend) {
    const empty = () => !(editor.textContent || '').trim();
    try {
      const opts = { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 };
      editor.dispatchEvent(new KeyboardEvent('keydown', opts));
      editor.dispatchEvent(new KeyboardEvent('keyup', opts));
    } catch (e) { /* ignore */ }
    await sleep(500);
    if (empty()) {
      sent = true;
    } else {
      try {
        const btn = Array.from(document.querySelectorAll('button')).find((b) => {
          if (b.disabled) return false;
          const label = (b.getAttribute('aria-label') || b.getAttribute('title') || '').toLowerCase();
          return /发送|send/.test(label);
        });
        if (btn) btn.click();
      } catch (e) { /* ignore */ }
      const deadline2 = Date.now() + 2000;
      while (Date.now() < deadline2) {
        if (empty()) { sent = true; break; }
        await sleep(150);
      }
    }
  }
  return { status: 'ok', via: via || 'none', before, after, sent };
}`

/** 页面结构快照：file input、附件按钮候选、编辑器容器、附件条目与全量 testid 计数 */
const SNAPSHOT_JS = `(() => {
  const slice = (s, n) => (s || '').replace(/\\s+/g, ' ').slice(0, n);
  const short = (el, n) => { try { return slice(el.outerHTML || '', n) } catch (e) { return '' } };
  const rect = (el) => { try { const r = el.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] } catch (e) { return null } };
  const attr = (el, k) => el.getAttribute(k);
  const base = (el) => ({
    tag: el.tagName ? el.tagName.toLowerCase() : '',
    testid: attr(el, 'data-testid'),
    aria: attr(el, 'aria-label'),
    title: attr(el, 'title'),
    cls: slice(attr(el, 'class'), 100),
    rect: rect(el)
  });
  const editor = document.querySelector('[data-testid="chat_input_input"]') || document.querySelector('.tiptap.ProseMirror');
  const composer = editor ? (editor.closest('form') || (editor.parentElement && editor.parentElement.parentElement && editor.parentElement.parentElement.parentElement) || null) : null;
  const inComposer = (el) => !!(composer && composer.contains(el));
  const chain = (el, n) => {
    const out = []; let p = el;
    for (let i = 0; p && i < n; i++) { out.push(base(p)); p = p.parentElement }
    return out;
  };
  const inputs = Array.from(document.querySelectorAll('input[type="file"]')).map((el) => ({
    tag: 'input',
    type: attr(el, 'type'),
    accept: attr(el, 'accept'),
    multiple: el.hasAttribute('multiple'),
    hidden: el.hasAttribute('hidden'),
    disabled: !!el.disabled,
    style: slice(attr(el, 'style'), 120),
    testid: attr(el, 'data-testid'),
    aria: attr(el, 'aria-label'),
    title: attr(el, 'title'),
    cls: slice(attr(el, 'class'), 100),
    rect: rect(el),
    files: el.files ? el.files.length : -1,
    fileNames: el.files ? Array.from(el.files).map((f) => f.name + ':' + f.size + ':' + f.type) : [],
    inEditor: !!(editor && editor.contains(el)),
    inComposer: inComposer(el),
    nearestInteractive: (() => { const p = el.closest('button, [role="button"], label, form, [data-testid]'); return p ? base(p) : null })(),
    ancestors: chain(el.parentElement, 4),
    html: short(el, 600)
  }));

  const kw = /attach|upload|\\u9644\\u4ef6|\\u4e0a\\u4f20/i;
  const candidates = [];
  for (const el of document.querySelectorAll('[data-testid], [aria-label], [title]')) {
    const label = [attr(el, 'data-testid'), attr(el, 'aria-label'), attr(el, 'title')].filter(Boolean).join(' | ');
    if (!label || !kw.test(label)) continue;
    candidates.push(Object.assign({}, base(el), {
      label: label,
      text: slice(el.textContent, 60),
      inComposer: inComposer(el),
      html: short(el, 300),
      parentHtml: el.parentElement ? short(el.parentElement, 500) : ''
    }));
    if (candidates.length >= 30) break;
  }

  const composerButtons = composer ? Array.from(composer.querySelectorAll('button, [role="button"]')).slice(0, 30).map((el) => Object.assign({}, base(el), {
    text: slice(el.textContent, 60),
    html: short(el, 240)
  })) : [];

  const items = Array.from(document.querySelectorAll('[data-testid="attachment_file_item"]')).map((el) => ({ html: short(el, 500), text: slice(el.textContent, 160) }));
  const attachNodes = Array.from(document.querySelectorAll('[data-testid*="attach"]')).slice(0, 20).map((el) => ({ testid: attr(el, 'data-testid'), text: slice(el.textContent, 120) }));
  const messageAreas = Array.from(document.querySelectorAll('[data-testid*="message"], [class*="message-list"], [class*="messageList"]')).slice(0, 10).map((el) => ({
    testid: attr(el, 'data-testid'),
    cls: slice(attr(el, 'class'), 100),
    childCount: el.childElementCount,
    textLen: (el.textContent || '').length,
    tail: slice((el.textContent || '').slice(-200), 200)
  }));

  const testids = {};
  for (const el of document.querySelectorAll('[data-testid]')) {
    const t = attr(el, 'data-testid');
    if (t) testids[t] = (testids[t] || 0) + 1;
  }

  const active = document.activeElement;
  return {
    at: new Date().toISOString(),
    url: location.href,
    readyState: document.readyState,
    viewport: [innerWidth, innerHeight],
    activeElement: active ? Object.assign({}, base(active), { isEditor: !!(editor && (editor === active || editor.contains(active))) }) : null,
    editor: editor ? Object.assign({}, base(editor), {
      childCount: editor.childElementCount,
      text: slice(editor.textContent, 200),
      ancestors: chain(editor.parentElement, 6)
    }) : null,
    composerHtml: composer ? short(composer, 1500) : '',
    inputs: inputs,
    candidates: candidates,
    composerButtons: composerButtons,
    attachmentItems: items,
    attachNodes: attachNodes,
    messageAreas: messageAreas,
    testids: Object.entries(testids).sort((a, b) => b[1] - a[1]).slice(0, 60)
  };
})()`

interface DownloadedFile {
  path: string
  filename: string
  mime: string
  size: number
}

/** zip 内按根目录分组的文件集合（多目录 -> 多对话用） */
interface ZipGroup {
  dir: string
  files: DownloadedFile[]
}

interface ZipExtraction {
  /** 全部解压文件（拍平视图，单目录压缩包沿用） */
  files: DownloadedFile[]
  /** 按根目录分组；根下散落文件不进组（多对话模式下按需求忽略） */
  groups: ZipGroup[]
}

interface Job {
  ac: AbortController
  cancelled: boolean
}

interface NewTaskState {
  editorReady: boolean
  path: string
  pathIsNew: boolean
  /** 当前输入区是否为「工作任务」模式 */
  flowMode: boolean
  /** 工作任务模式特征按钮（general-agent-*）可见数 */
  flowButtons: number
  /** 输入区工具条模式按钮（chat_input_action_mode）文案，工作任务模式显示「云电脑」 */
  actionModeText: string
  /** 输入区占位文案，用于小屏兜底识别工作任务模式 */
  placeholder: string
  /** 对话/工作切换器（conversation-mode-switch）是否停在「工作」档 */
  workSwitchActive: boolean
  hasText: boolean
  hasAttachment: boolean
  href: string
}

interface NewTaskCandidate {
  tag: string
  testid: string | null
  aria: string | null
  title: string | null
  text: string
  hit: string
  x: number
  y: number
  disabled: boolean
  html: string
}

/** 输入区是否为「工作任务」模式：宽屏按钮 / 工具条「云电脑」 / 工作档 / 占位文案，任一命中即可 */
function isWorkTaskComposer(s: NewTaskState): boolean {
  return (
    s.flowMode ||
    s.actionModeText.includes('云电脑') ||
    s.workSwitchActive ||
    s.placeholder.includes('创建任务')
  )
}

/** 当前页面是否已处于「新工作任务」状态，以及编辑器是否就绪 */
const NEW_TASK_STATE = `(() => {
  const editor = document.querySelector('.tiptap.ProseMirror')
    || document.querySelector('[data-testid="chat_input_input"] [contenteditable="true"]');
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 };
  const countVisible = (sel) => {
    let n = 0;
    for (const el of document.querySelectorAll(sel)) if (visible(el)) n++;
    return n;
  };
  const path = location.pathname.replace(/\\/+$/, '');
  // 实机验证（2026-11-25）：已有工作任务对话的 URL 是 /chat/<会话id>，输入区同样是
  // flowMode（general-agent-*），所以「是否新任务页」只能看 URL，不能看输入区特征。
  // flow_chat_guidance_page 在两种对话页的 DOM 里都存在，也不能作为判据。
  const flowButtons = countVisible('[data-testid="general-agent-plugin-button"], [data-testid="general-agent-skill-button"]');
  // 工具条模式按钮（云电脑）：testid 固定、小屏下也渲染（2026-11-27 实机验证）
  const actionMode = document.querySelector('[data-testid="chat_input_action_mode"]');
  const actionModeText = actionMode && visible(actionMode) ? (actionMode.textContent || '').replace(/\\s+/g, '') : '';
  const placeholder = editor
    ? (editor.getAttribute('data-placeholder') || (editor.querySelector('[data-placeholder]') && editor.querySelector('[data-placeholder]').getAttribute('data-placeholder')) || '')
    : '';
  // 对话/工作切换器：data-active 标记当前档位，小屏下也渲染（2026-11-27 实机验证）
  const workSwitch = document.querySelector('[data-testid="conversation-mode-switch"] [data-active="true"]');
  const workSwitchActive = !!workSwitch && (workSwitch.textContent || '').trim() === '工作';
  return {
    editorReady: !!editor && !!editor.isContentEditable && visible(editor),
    path: location.pathname,
    pathIsNew: path === '/chat',
    flowMode: flowButtons > 0,
    flowButtons,
    actionModeText,
    placeholder,
    workSwitchActive,
    hasText: !!(editor && (editor.textContent || '').trim().length),
    hasAttachment: !!document.querySelector('[data-testid="attachment_area"], [data-testid="attachment_file_item"]'),
    href: location.href
  };
})()`

/** 按可见文案「新工作任务」定位按钮，data-testid 只作兜底；返回可见候选与点击坐标 */
const FIND_NEW_TASK = `(() => {
  const target = '新工作任务';
  const norm = (s) => (s || '').replace(/\\s+/g, '');
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 };
  const seen = new Set();
  const out = [];
  for (const el of document.querySelectorAll('button, [role="button"], a, [data-testid]')) {
    if (seen.has(el)) continue;
    const testid = el.getAttribute('data-testid') || '';
    const aria = el.getAttribute('aria-label');
    const title = el.getAttribute('title');
    const text = norm(el.textContent);
    const byLabel = norm(aria) === target || norm(title) === target;
    const byText = text.includes(target) && text.length <= target.length + 8;
    const byTid = /new[-_]?task|new[-_]?chat/i.test(testid);
    if (!byLabel && !byText && !byTid) continue;
    seen.add(el);
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    out.push({
      tag: el.tagName.toLowerCase(), testid: testid, aria: aria, title: title,
      text: text.slice(0, 24),
      hit: byLabel ? 'label' : byText ? 'text' : 'testid',
      x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
      html: (el.outerHTML || '').slice(0, 240)
    });
  }
  const rank = { label: 0, text: 1, testid: 2 };
  out.sort((a, b) => rank[a.hit] - rank[b.hit]);
  return out;
})()`

/** 找不到按钮时 dump 可见按钮，便于确认真实文案与 testid */
const DUMP_BUTTONS = `(() => {
  const out = [];
  for (const el of document.querySelectorAll('button, [role="button"], a, [data-testid]')) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const text = (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    const testid = el.getAttribute('data-testid');
    const aria = el.getAttribute('aria-label');
    const title = el.getAttribute('title');
    if (!testid && !aria && !title && !text) continue;
    out.push({ tag: el.tagName.toLowerCase(), testid: testid, aria: aria, title: title, text: text });
    if (out.length >= 60) break;
  }
  return out;
})()`

/** 附件区上传状态：busy 表示仍在上传（loading/进度/spin 特征），count 为附件卡数量 */
const ATTACHMENT_UPLOAD_STATE = `(() => {
  const area = document.querySelector('[data-testid="attachment_area"]');
  if (!area) return { busy: false, count: 0 };
  const busy = area.querySelectorAll('[class*="loading"], [class*="uploading"], [class*="progress"], .animate-spin').length > 0;
  const count = area.querySelectorAll('[data-testid="attachment_file_item"], [data-testid="attachment-video-card"], [data-testid="attachment-image-card"], [data-testid="attachment-file-card"]').length;
  return { busy: !!busy, count };
})()`

/**
 * 侧栏是否展开：豆包收起侧栏不是压窄容器，而是整体平移出视口（rect.x 为负、宽度不变），
 * 所以判定必须看容器右缘是否进入视口（right > 60）；未渲染同样视为未展开。
 */
const SIDEBAR_WIDE_CHECK = `(() => {
  const side = document.querySelector('[data-testid="chat_route_layout_leftside_nav"], [data-testid="flow_chat_sidebar"], [data-testid="chat_list_wrapper"]');
  if (!side) return false;
  const r = side.getBoundingClientRect();
  return r.width > 150 && r.right > 60;
})()`

/**
 * 侧栏可导航条目列表（保存普通模式草稿用）：
 * 输入区有内容时点「新工作任务」会把草稿存成工作模式；实测点侧栏任意对话条目或
 * 功能菜单（工作台/资料库等）都会把当前内容保存为普通模式草稿并切换过去。
 * 优先历史对话条目（点击后 URL 变为 /chat/<id>），菜单兜底（历史对话可能为空），
 * 草稿条目（标题带「[草稿]」前缀）靠后；排除「新对话/新工作任务/创建新项目」。
 * 侧栏收起（容器平移出视口）时条目都在屏幕外，点击坐标无效，必须返回空走展开逻辑；
 * 可见性判定同时要求元素完整落在视口内。
 */
const FIND_SIDEBAR_TARGETS = `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, '');
  const inView = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.x >= 0 && r.right <= window.innerWidth && r.y >= 0 && r.bottom <= window.innerHeight;
  };
  const side = document.querySelector('[data-testid="chat_route_layout_leftside_nav"], [data-testid="flow_chat_sidebar"], [data-testid="chat_list_wrapper"]');
  if (!side) return [];
  const sr = side.getBoundingClientRect();
  if (sr.width <= 150 || sr.right <= 60) return [];
  const EXCLUDE = ['新对话', '新工作任务', '创建新项目'];
  const seen = new Set();
  const out = [];
  for (const el of side.querySelectorAll('[data-testid="conversation-list-v2-item"], a[href], [role="menuitem"], button')) {
    if (!inView(el)) continue;
    const r = el.getBoundingClientRect();
    const key = Math.round(r.x) + ':' + Math.round(r.y);
    if (seen.has(key)) continue;
    const text = norm(el.textContent);
    if (!text || EXCLUDE.includes(text)) continue;
    seen.add(key);
    const conv = el.tagName === 'A' && (el.getAttribute('href') || '').startsWith('/chat/');
    out.push({ draft: text.startsWith('[草稿]'), conv, text: text.slice(0, 40), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
    if (out.length >= 16) break;
  }
  const w = (c) => (c.draft ? 2 : c.conv ? 0 : 1);
  return out.sort((a, b) => w(a) - w(b));
})()`

/**
 * 左上角侧栏展开按钮（⌘B 快捷键无效时的兜底入口）：
 * 只在视口左上角小区域内找可点击元素，带侧栏相关 aria/title 的优先、图标尺寸优先，
 * 排除「新对话/新工作任务」与屏幕外元素；命中与否靠点击后侧栏宽度重查验证。
 */
const FIND_SIDEBAR_TOGGLE = `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, '');
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 };
  const out = [];
  for (const el of document.querySelectorAll('button, [role="button"], [aria-label], [title]')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.x < 0 || r.y < 0 || r.x > 160 || r.y > 110) continue;
    const label = norm((el.getAttribute('aria-label') || '') + (el.getAttribute('title') || ''));
    if (label.includes('新对话') || label.includes('新工作任务')) continue;
    const area = r.width * r.height;
    if (area < 40 || area > 2500) continue;
    const prio = /侧栏|边栏|sidebar|收起|展开|菜单/.test(label) ? 0 : 1;
    out.push({ label: (label || norm(el.textContent)).slice(0, 20), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), prio, area });
  }
  out.sort((a, b) => (a.prio - b.prio) || (a.area - b.area));
  return out.slice(0, 4);
})()`

/** 侧栏「新对话」入口：class 含 nav-link-，文案「新对话」（快捷键 ⇧⌘K） */
const FIND_NEW_CHAT = `(() => {
  const target = '新对话';
  const norm = (s) => (s || '').replace(/\\s+/g, '');
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 };
  const seen = new Set();
  const out = [];
  for (const el of document.querySelectorAll('[class*="nav-link-"], button, [role="button"], a')) {
    const text = norm(el.textContent);
    if (seen.has(el) || !text.includes(target) || text.length > target.length + 8) continue;
    seen.add(el);
    if (!visible(el)) continue;
    const cls = el.getAttribute('class') || '';
    const r = el.getBoundingClientRect();
    out.push({
      tag: el.tagName.toLowerCase(),
      testid: el.getAttribute('data-testid'),
      aria: el.getAttribute('aria-label'),
      title: el.getAttribute('title'),
      text: text.slice(0, 24),
      hit: cls.includes('nav-link-') ? 'nav-link' : 'text',
      navLink: cls.includes('nav-link-'),
      x: Math.round(r.x + r.width / 2),
      y: Math.round(r.y + r.height / 2),
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
      html: (el.outerHTML || '').slice(0, 240)
    });
  }
  out.sort((a, b) => Number(b.navLink) - Number(a.navLink));
  return out;
})()`

/** 点击「新工作任务」后等待任务页输入区就绪的超时 */
const NEW_TASK_TIMEOUT = 10_000

/** 快捷键触发后等待页面切换的超时；没生效就走点击兜底 */
const SHORTCUT_TIMEOUT = 3_000

export class AttachmentManager {
  private push: PushFn
  private getView: (accountId: string) => WebContents | null
  private jobs = new Map<string, Job>()
  private logFile: string
  private getNaming: () => NamingSettings

  constructor(
    push: PushFn,
    getView: (accountId: string) => WebContents | null,
    userDataDir: string,
    getNaming: () => NamingSettings
  ) {
    this.push = push
    this.getView = getView
    this.getNaming = getNaming
    this.logFile = path.join(userDataDir, 'attach-debug.log')
  }

  /** 按设置把同步文件名解析成对话/任务命名；结果为空时回退文件名 */
  private resolveName(filename: string): string {
    const n = this.getNaming()
    const tpl = n.mode === 'custom' ? n.custom : NAMING_TEMPLATES[n.mode]
    const name = applyNamingTemplate(tpl, filename)
      .replace(/[\r\n]/g, '')
      .trim()
      .slice(0, 60)
    return name || path.basename(filename, path.extname(filename)).trim() || '视频'
  }

  /** 追加诊断日志；单文件超过 2MB 时滚动为 attach-debug.log.1，只保留一份历史 */
  private dlog(jobId: string, accountId: string, msg: string): void {
    try {
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > MAX_LOG_BYTES) {
        const rotated = `${this.logFile}.1`
        try {
          fs.rmSync(rotated, { force: true })
        } catch {
          // 旧历史删除失败不阻塞
        }
        fs.renameSync(this.logFile, rotated)
      }
      fs.appendFileSync(this.logFile, `${new Date().toISOString()} [${accountId}/${jobId}] ${msg}\n`)
    } catch {
      // 日志写入失败不影响同步主流程
    }
  }

  /** 取消某个账号正在进行的同步（下载阶段可中断） */
  cancel(accountId: string): boolean {
    const job = this.jobs.get(accountId)
    if (!job) return false
    job.cancelled = true
    job.ac.abort()
    return true
  }

  /**
   * 进入「新工作任务」：同步目标为任务时需要先切到任务页。
   * 已在新任务页则不重复点击，避免清空用户正在编辑的内容。
   */
  private async enterNewTask(
    wc: WebContents,
    jobId: string,
    accountId: string,
    signal: AbortSignal
  ): Promise<void> {
    const evalState = async (): Promise<NewTaskState | null> => {
      try {
        return (await wc.executeJavaScript(NEW_TASK_STATE, false)) as NewTaskState
      } catch (e) {
        this.dlog(jobId, accountId, `[new-task] state probe error: ${errMsg(e)}`)
        return null
      }
    }

    const state = await evalState()
    if (state) this.dlog(jobId, accountId, `[new-task] state ${JSON.stringify(state)}`)
    // 任务模式确认，按可靠度排序：general-agent-* 按钮（宽屏）> 工具条显示「云电脑」
    // > 切换器停在「工作」> 占位文案含「创建任务」。后三者小屏下也成立（2026-11-27 实机验证）。
    // 只有「新任务页（/chat，不带会话 id）+ 任务模式 + 编辑器就绪」才算已就绪。
    // 已有工作任务对话（/chat/<会话id>）同样是 flowMode，实机日志已证实：
    // 旧判据在这里直接 skip click，文件被注入了当前已有对话。
    if (state && state.editorReady && state.pathIsNew && isWorkTaskComposer(state)) {
      this.dlog(jobId, accountId, '[new-task] already on new-task page in work-task mode, skip click')
      return
    }
    if (state && isWorkTaskComposer(state) && !state.pathIsNew) {
      this.dlog(
        jobId,
        accountId,
        `[new-task] 当前是已有对话 ${state.path}，需要点「新工作任务」另开新对话`
      )
    }
    if (state && state.hasText) {
      this.dlog(jobId, accountId, '[new-task] current page has draft text')
    }
    // 新任务页上有未发送内容时，点击切换会丢失草稿，直接报错；
    // 已有对话页里的附件属于会话历史，不能据此阻止另开新任务
    if (state && (state.hasText || (state.hasAttachment && state.pathIsNew))) {
      throw new Error('未能切换到新工作任务：当前对话有未发送内容，请先发送或清空后再同步')
    }

    let lastState: NewTaskState | null = state
    // 统一等待：编辑器就绪 + 新任务页 URL + 任务模式特征（按钮或占位文案）
    const waitReady = async (timeoutMs: number, via: string): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (signal.aborted) throw new Error('已取消')
        if (wc.isDestroyed()) throw new Error('账号页面已关闭，无法切换新工作任务')
        await delay(200)
        const s = await evalState()
        if (s) lastState = s
        if (s && s.editorReady && s.pathIsNew && isWorkTaskComposer(s)) {
          this.dlog(jobId, accountId, `[new-task] flow editor ready at ${s.path} via ${via}`)
          return true
        }
      }
      return false
    }

    // 优先页面快捷键（mac ⌘J / win Ctrl+J）：CDP 注入按键不依赖系统窗口焦点，
    // 也不受侧栏布局与小屏折叠影响；点击只作兜底。modifier 位掩码 Ctrl=2、Meta=4。
    const triggerShortcut = async (): Promise<boolean> => {
      const useMeta = process.platform === 'darwin'
      try {
        wc.focus()
      } catch {
        // 渲染进程焦点失败不阻塞，CDP 按键通常仍会送达
      }
      const key = { key: 'j', code: 'KeyJ', windowsVirtualKeyCode: 74, modifiers: useMeta ? 4 : 2 }
      const dbg = this.debuggerFor(wc)
      if (dbg) {
        try {
          await dbg.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyDown' })
          await dbg.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
          this.dlog(
            jobId,
            accountId,
            `[new-task] shortcut dispatched via CDP (${useMeta ? 'Cmd' : 'Ctrl'}+J)`
          )
          return true
        } catch (e) {
          this.dlog(jobId, accountId, `[new-task] CDP shortcut error: ${errMsg(e)}`)
        }
      }
      // CDP 不可用时退化 Electron 输入事件（同样注入渲染层，不依赖系统焦点）
      try {
        const mod: Array<'command' | 'control'> = [useMeta ? 'command' : 'control']
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'j', modifiers: mod })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'j', modifiers: mod })
        this.dlog(jobId, accountId, `[new-task] shortcut dispatched via sendInputEvent (${mod[0]}+J)`)
        return true
      } catch (e) {
        this.dlog(jobId, accountId, `[new-task] sendInputEvent shortcut error: ${errMsg(e)}`)
        return false
      }
    }
    if ((await triggerShortcut()) && (await waitReady(SHORTCUT_TIMEOUT, 'shortcut'))) return
    this.dlog(jobId, accountId, '[new-task] shortcut unavailable or no effect, fallback to click')
    // 「新工作任务」按钮在侧栏内，收起时点不到：先尝试展开
    if ((await this.evalJs<boolean>(wc, SIDEBAR_WIDE_CHECK)) !== true) {
      this.dlog(jobId, accountId, '[new-task] sidebar collapsed, expanding before click')
      if (!(await this.ensureSidebarVisible(wc, jobId, accountId, signal))) {
        throw new Error('未能切换到新工作任务：侧栏收起且无法自动展开，请手动展开侧栏后重试')
      }
    }

    let candidates: NewTaskCandidate[] = []
    try {
      candidates = (await wc.executeJavaScript(FIND_NEW_TASK, false)) as NewTaskCandidate[]
    } catch (e) {
      this.dlog(jobId, accountId, `[new-task] find button error: ${errMsg(e)}`)
    }
    this.dlog(jobId, accountId, `[new-task] candidates ${JSON.stringify(candidates)}`)
    const hit = candidates.find((c) => !c.disabled)
    if (!hit) {
      try {
        const dump = await wc.executeJavaScript(DUMP_BUTTONS, false)
        this.dlog(jobId, accountId, `[new-task] button dump ${JSON.stringify(dump)}`)
      } catch {
        // ignore
      }
      throw new Error(`未能切换到新工作任务：未找到「新工作任务」按钮（诊断日志：${this.logFile}）`)
    }

    const dbg = this.debuggerFor(wc)
    let clicked = false
    if (dbg) {
      try {
        await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hit.x, y: hit.y })
        await dbg.sendCommand('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: hit.x,
          y: hit.y,
          button: 'left',
          buttons: 1,
          clickCount: 1
        })
        await dbg.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: hit.x,
          y: hit.y,
          button: 'left',
          buttons: 0,
          clickCount: 1
        })
        clicked = true
        this.dlog(
          jobId,
          accountId,
          `[new-task] clicked via CDP mouse at ${hit.x},${hit.y} (hit=${hit.hit})`
        )
      } catch (e) {
        this.dlog(jobId, accountId, `[new-task] CDP click error: ${errMsg(e)}`)
      }
    }
    if (!clicked) {
      // debugger 不可用时退化为页面内 click（普通按钮可用，Radix 类组件可能无效）
      try {
        const ok = await wc.executeJavaScript(
          `(() => {
            const target = '新工作任务';
            const norm = (s) => (s || '').replace(/\\s+/g, '');
            for (const el of document.querySelectorAll('button, [role="button"], a, [data-testid]')) {
              const text = norm(el.textContent);
              const testid = el.getAttribute('data-testid') || '';
              if (norm(el.getAttribute('aria-label')) === target || norm(el.getAttribute('title')) === target
                || (text.includes(target) && text.length <= target.length + 8)
                || /new[-_]?task|new[-_]?chat/i.test(testid)) {
                el.click();
                return true;
              }
            }
            return false;
          })()`,
          true
        )
        clicked = ok === true
        this.dlog(jobId, accountId, `[new-task] fallback page click => ${clicked}`)
      } catch (e) {
        this.dlog(jobId, accountId, `[new-task] fallback click error: ${errMsg(e)}`)
      }
    }

    if (!(await waitReady(NEW_TASK_TIMEOUT, 'click'))) {
      this.dlog(jobId, accountId, `[new-task] wait timeout, lastState=${JSON.stringify(lastState)}`)
      // 超时时转储页面按钮，便于下次豆包改版时直接定位新特征
      try {
        const dump = await wc.executeJavaScript(DUMP_BUTTONS, false)
        this.dlog(jobId, accountId, `[new-task] timeout button dump ${JSON.stringify(dump)}`)
      } catch {
        // ignore
      }
      const s = lastState
      throw new Error(
        `未能切换到新工作任务：触发后未确认进入任务输入区（URL ${s?.path ?? '未知'}，flow按钮=${
          s?.flowButtons ?? '-'
        }，工具条="${s?.actionModeText ?? '-'}"，占位="${s?.placeholder ?? '-'}"；诊断日志：${this.logFile}）`
      )
    }
  }

  /**
   * 进入「新对话」：同步目标为对话时，点侧栏「新对话」（⇧⌘K）另开一个普通对话。
   * 已在新对话页且处于对话模式时不重复点击，避免清空用户正在编辑的内容。
   */
  private async enterNewChat(
    wc: WebContents,
    jobId: string,
    accountId: string,
    signal: AbortSignal
  ): Promise<void> {
    const evalState = async (): Promise<NewTaskState | null> => {
      try {
        return (await wc.executeJavaScript(NEW_TASK_STATE, false)) as NewTaskState
      } catch (e) {
        this.dlog(jobId, accountId, `[new-chat] state probe error: ${errMsg(e)}`)
        return null
      }
    }

    const state = await evalState()
    if (state) this.dlog(jobId, accountId, `[new-chat] state ${JSON.stringify(state)}`)
    // 新对话就绪：新对话页（/chat）+ 普通对话模式 + 编辑器就绪
    const isChatReady = (s: NewTaskState): boolean =>
      s.editorReady && s.pathIsNew && !isWorkTaskComposer(s)
    if (state && isChatReady(state)) {
      this.dlog(jobId, accountId, '[new-chat] already on new chat page in chat mode, skip click')
      return
    }
    // 当前页有未发送内容时点击「新对话」会丢失，直接报错（与切换新工作任务一致）
    if (state && (state.hasText || (state.hasAttachment && state.pathIsNew))) {
      this.dlog(jobId, accountId, '[new-chat] current page has unsent content')
      throw new Error('未能切换到新对话：当前对话有未发送内容，请先发送或清空后再同步')
    }

    let lastState: NewTaskState | null = state
    const waitReady = async (timeoutMs: number, via: string): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (signal.aborted) throw new Error('已取消')
        if (wc.isDestroyed()) throw new Error('账号页面已关闭，无法切换新对话')
        await delay(200)
        const s = await evalState()
        if (s) lastState = s
        if (s && isChatReady(s)) {
          this.dlog(jobId, accountId, `[new-chat] chat editor ready at ${s.path} via ${via}`)
          return true
        }
      }
      return false
    }

    // 优先页面快捷键 ⇧⌘K（Windows 为 Shift+Ctrl+K），点击只作兜底
    const triggerShortcut = async (): Promise<boolean> => {
      const useMeta = process.platform === 'darwin'
      try {
        wc.focus()
      } catch {
        // 渲染进程焦点失败不阻塞，CDP 按键通常仍会送达
      }
      const key = {
        key: 'K',
        code: 'KeyK',
        windowsVirtualKeyCode: 75,
        modifiers: (useMeta ? 4 : 2) | 8
      }
      const dbg = this.debuggerFor(wc)
      if (dbg) {
        try {
          await dbg.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyDown' })
          await dbg.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
          this.dlog(
            jobId,
            accountId,
            `[new-chat] shortcut dispatched via CDP (${useMeta ? 'Cmd+Shift' : 'Ctrl+Shift'}+K)`
          )
          return true
        } catch (e) {
          this.dlog(jobId, accountId, `[new-chat] CDP shortcut error: ${errMsg(e)}`)
        }
      }
      try {
        const modifiers: Array<'command' | 'control' | 'shift'> = [
          useMeta ? 'command' : 'control',
          'shift'
        ]
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers })
        this.dlog(jobId, accountId, '[new-chat] shortcut dispatched via sendInputEvent')
        return true
      } catch (e) {
        this.dlog(jobId, accountId, `[new-chat] sendInputEvent shortcut error: ${errMsg(e)}`)
        return false
      }
    }
    if ((await triggerShortcut()) && (await waitReady(SHORTCUT_TIMEOUT, 'shortcut'))) return
    this.dlog(jobId, accountId, '[new-chat] shortcut unavailable or no effect, fallback to click')
    // 「新对话」按钮在侧栏内，收起时点不到：先尝试展开
    if ((await this.evalJs<boolean>(wc, SIDEBAR_WIDE_CHECK)) !== true) {
      this.dlog(jobId, accountId, '[new-chat] sidebar collapsed, expanding before click')
      if (!(await this.ensureSidebarVisible(wc, jobId, accountId, signal))) {
        throw new Error('未能切换到新对话：侧栏收起且无法自动展开，请手动展开侧栏后重试')
      }
    }

    let candidates: NewTaskCandidate[] = []
    try {
      candidates = (await wc.executeJavaScript(FIND_NEW_CHAT, false)) as NewTaskCandidate[]
    } catch (e) {
      this.dlog(jobId, accountId, `[new-chat] find button error: ${errMsg(e)}`)
    }
    this.dlog(jobId, accountId, `[new-chat] candidates ${JSON.stringify(candidates)}`)
    const hit = candidates.find((c) => !c.disabled)
    if (!hit) {
      try {
        const dump = await wc.executeJavaScript(DUMP_BUTTONS, false)
        this.dlog(jobId, accountId, `[new-chat] button dump ${JSON.stringify(dump)}`)
      } catch {
        // ignore
      }
      throw new Error(`未能切换到新对话：未找到「新对话」按钮（诊断日志：${this.logFile}）`)
    }

    const dbg = this.debuggerFor(wc)
    let clicked = false
    if (dbg) {
      try {
        await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hit.x, y: hit.y })
        await dbg.sendCommand('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: hit.x,
          y: hit.y,
          button: 'left',
          buttons: 1,
          clickCount: 1
        })
        await dbg.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: hit.x,
          y: hit.y,
          button: 'left',
          buttons: 0,
          clickCount: 1
        })
        clicked = true
        this.dlog(
          jobId,
          accountId,
          `[new-chat] clicked via CDP mouse at ${hit.x},${hit.y} (hit=${hit.hit})`
        )
      } catch (e) {
        this.dlog(jobId, accountId, `[new-chat] CDP click error: ${errMsg(e)}`)
      }
    }
    if (!clicked) {
      // debugger 不可用时退化为页面内 click
      try {
        const ok = await wc.executeJavaScript(
          `(() => {
            const target = '新对话';
            const norm = (s) => (s || '').replace(/\\s+/g, '');
            const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 };
            for (const el of document.querySelectorAll('[class*="nav-link-"], button, [role="button"], a')) {
              const text = norm(el.textContent);
              if (!visible(el) || !text.includes(target) || text.length > target.length + 8) continue;
              el.click();
              return true;
            }
            return false;
          })()`,
          true
        )
        clicked = ok === true
        this.dlog(jobId, accountId, `[new-chat] fallback page click => ${clicked}`)
      } catch (e) {
        this.dlog(jobId, accountId, `[new-chat] fallback click error: ${errMsg(e)}`)
      }
    }

    if (!(await waitReady(NEW_TASK_TIMEOUT, 'click'))) {
      this.dlog(jobId, accountId, `[new-chat] wait timeout, lastState=${JSON.stringify(lastState)}`)
      try {
        const dump = await wc.executeJavaScript(DUMP_BUTTONS, false)
        this.dlog(jobId, accountId, `[new-chat] timeout button dump ${JSON.stringify(dump)}`)
      } catch {
        // ignore
      }
      const s = lastState
      throw new Error(
        `未能切换到新对话：触发后未确认进入对话输入区（URL ${s?.path ?? '未知'}，工具条="${
          s?.actionModeText ?? '-'
        }"，占位="${s?.placeholder ?? '-'}"；诊断日志：${this.logFile}）`
      )
    }
  }

  /**
   * 等待附件区上传稳定：无 loading/进度特征且附件卡数量连续两次采样一致。
   * 多对话推进时在切换前调用，确保草稿保存时附件已传完；超时放行不阻塞主流程。
   */
  private async waitUploadSettled(
    wc: WebContents,
    jobId: string,
    accountId: string,
    signal: AbortSignal,
    timeoutMs = 90_000
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs
    let lastCount = -1
    let stable = 0
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Error('已取消')
      if (wc.isDestroyed()) throw new Error('账号页面已关闭')
      await delay(500)
      let s: { busy: boolean; count: number } | null = null
      try {
        s = (await wc.executeJavaScript(ATTACHMENT_UPLOAD_STATE, false)) as {
          busy: boolean
          count: number
        }
      } catch {
        s = null
      }
      if (!s) continue
      if (!s.busy && s.count > 0 && s.count === lastCount) {
        stable++
        if (stable >= 2) {
          this.dlog(jobId, accountId, `[upload] settled count=${s.count}`)
          return
        }
      } else {
        stable = 0
      }
      lastCount = s.count
    }
    this.dlog(jobId, accountId, `[upload] settle wait timeout (${timeoutMs}ms), proceeding`)
  }

  /* ------------- 多对话草稿保存辅助 ------------- */

  /** CDP 鼠标点击指定坐标（move+press+release 真实事件序列，Radix 组件可用） */
  private async clickPoint(wc: WebContents, x: number, y: number): Promise<void> {
    const dbg = this.debuggerFor(wc)
    if (!dbg) throw new Error('调试协议不可用，无法点击页面元素')
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await dbg.sendCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1
    })
    await dbg.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1
    })
  }

  private async evalJs<T>(wc: WebContents, expr: string): Promise<T | null> {
    try {
      return (await wc.executeJavaScript(expr, false)) as T
    } catch {
      return null
    }
  }

  /**
   * 通过点击侧栏条目保存当前普通模式草稿：
   * 输入区有内容时点「新工作任务」会把草稿存成工作模式；实测点侧栏任意对话条目或
   * 功能菜单都会把当前内容保存为普通模式草稿并切换过去。优先历史对话条目，菜单兜底
   * （历史对话可能为空）；候选为空或全部无效时先尝试展开收起的侧栏（⌘B + 点展开按钮），
   * 失败报错前把侧栏恢复为收起状态；成功路径保持侧栏展开（后续「新对话」按钮需要它）。
   * 导航成功以 path 变化为准（对话条目 -> /chat/<id>，菜单 -> 功能页），不要求编辑器就绪。
   */
  private async saveDraftViaSidebar(
    wc: WebContents,
    jobId: string,
    accountId: string,
    signal: AbortSignal
  ): Promise<void> {
    let toggled = false
    let idx = 0
    let guard = 0
    while (guard++ < 24) {
      if (signal.aborted) throw new Error('已取消')
      if (wc.isDestroyed()) throw new Error('账号页面已关闭')
      const items =
        (await this.evalJs<{
          draft: boolean
          conv: boolean
          text: string
          x: number
          y: number
        }[]>(wc, FIND_SIDEBAR_TARGETS)) ?? []
      if (!items.length || idx >= items.length) {
        if (toggled) break
        toggled = true
        this.dlog(
          jobId,
          accountId,
          `[draft] no/used-up sidebar items (${items.length}), trying to expand sidebar`
        )
        const ok = await this.ensureSidebarVisible(wc, jobId, accountId, signal)
        if (!ok) break
        idx = 0 // 展开后从头尝试候选
        continue
      }
      const c = items[idx++]
      this.dlog(
        jobId,
        accountId,
        `[draft] try sidebar item ${idx} (${c.conv ? '对话' : c.draft ? '草稿' : '菜单'}) at ${c.x},${c.y} text=${c.text.slice(0, 30)}`
      )
      const before = (await this.evalJs<NewTaskState>(wc, NEW_TASK_STATE))?.path ?? ''
      await this.clickPoint(wc, c.x, c.y)
      const deadline = Date.now() + 5000
      let navigated = false
      while (Date.now() < deadline) {
        if (signal.aborted) throw new Error('已取消')
        if (wc.isDestroyed()) throw new Error('账号页面已关闭')
        await delay(200)
        const st = await this.evalJs<NewTaskState>(wc, NEW_TASK_STATE)
        if (st && st.path && st.path !== before) {
          navigated = true
          break
        }
      }
      if (navigated) {
        this.dlog(jobId, accountId, `[draft] saved via sidebar item, path ${before} -> changed`)
        await delay(600)
        return
      }
      this.dlog(jobId, accountId, `[draft] click did not navigate (path=${before}), try next`)
    }
    if (toggled) await this.dispatchCmdB(wc, jobId, accountId, 'sendInputEvent')
    throw new Error(
      `未能通过侧栏保存草稿（候选无效或侧栏无法展开，诊断日志：${this.logFile}）`
    )
  }

  /**
   * 确保侧栏展开：⌘B 两个注入通道逐个试（每发一次就验证宽度，避免连发两次互相抵消），
   * 快捷键都无效再点击左上角展开按钮逐个验证；返回侧栏是否真正展开。
   */
  private async ensureSidebarVisible(
    wc: WebContents,
    jobId: string,
    accountId: string,
    signal: AbortSignal
  ): Promise<boolean> {
    const wide = (): Promise<boolean> =>
      this.evalJs<boolean>(wc, SIDEBAR_WIDE_CHECK).then((v) => v === true)
    for (const channel of ['sendInputEvent', 'cdp'] as const) {
      if (signal.aborted) throw new Error('已取消')
      if (wc.isDestroyed()) throw new Error('账号页面已关闭')
      await this.dispatchCmdB(wc, jobId, accountId, channel)
      await delay(900)
      if (await wide()) {
        this.dlog(jobId, accountId, `[draft] sidebar expanded via ${channel} Cmd+B`)
        return true
      }
      this.dlog(jobId, accountId, `[draft] Cmd+B via ${channel} had no effect`)
    }
    const btns =
      (await this.evalJs<{ label: string; x: number; y: number }[]>(
        wc,
        FIND_SIDEBAR_TOGGLE
      )) ?? []
    for (const b of btns) {
      if (signal.aborted) throw new Error('已取消')
      if (wc.isDestroyed()) throw new Error('账号页面已关闭')
      this.dlog(
        jobId,
        accountId,
        `[draft] click sidebar toggle at ${b.x},${b.y} label=${b.label}`
      )
      await this.clickPoint(wc, b.x, b.y)
      await delay(900)
      if (await wide()) {
        this.dlog(jobId, accountId, '[draft] sidebar expanded via toggle button')
        return true
      }
    }
    this.dlog(jobId, accountId, '[draft] sidebar expand failed (shortcuts + toggle button)')
    return false
  }

  /** 发送一次 ⌘B（win Ctrl+B）；channel 指定注入方式，单次发送避免连发两次互相抵消 */
  private async dispatchCmdB(
    wc: WebContents,
    jobId: string,
    accountId: string,
    channel: 'sendInputEvent' | 'cdp'
  ): Promise<void> {
    const useMeta = process.platform === 'darwin'
    const mod: Array<'command' | 'control'> = [useMeta ? 'command' : 'control']
    try {
      wc.focus()
    } catch {
      // 渲染进程焦点失败不阻塞，注入按键通常仍会送达
    }
    if (channel === 'cdp') {
      const dbg = this.debuggerFor(wc)
      if (!dbg) {
        this.dlog(jobId, accountId, '[draft] CDP unavailable for Cmd+B')
        return
      }
      const key = { key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, modifiers: useMeta ? 4 : 2 }
      try {
        await dbg.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyDown' })
        await dbg.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
        this.dlog(jobId, accountId, '[draft] Cmd+B dispatched via CDP')
      } catch (e) {
        this.dlog(jobId, accountId, `[draft] CDP Cmd+B error: ${errMsg(e)}`)
      }
      return
    }
    try {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'b', modifiers: mod })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'b', modifiers: mod })
      this.dlog(jobId, accountId, '[draft] Cmd+B dispatched via sendInputEvent')
    } catch (e) {
      this.dlog(jobId, accountId, `[draft] sendInputEvent Cmd+B error: ${errMsg(e)}`)
    }
  }

  /**
   * 完整流程：校验链接 ->（按目标打开新对话/新工作任务）-> 流式下载到临时文件 -> 注入当前可见的对话页输入框。
   * target=chat 时另开一个新对话；target=task 时切到新工作任务。
   * 新对话模式下若 zip 内含多个根目录，按目录拆成多个普通模式新对话草稿：
   * 每组注入后点侧栏对话条目切换走（内容自动存为普通模式草稿）再点「新对话」回来，最后一组留在输入框。
   * 只接受当前激活账号的可见视图，不使用隐藏临时视图。
   */
  async attachFromUrl(
    accountId: string,
    rawUrl: string,
    target: AttachTarget = 'task'
  ): Promise<{ ok: boolean; reason?: string }> {
    const jobId = `at_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    let safeUrl = rawUrl
    try {
      const u = new URL(rawUrl)
      safeUrl = u.origin + u.pathname
    } catch {
      // ignore
    }
    this.dlog(jobId, accountId, `=== attach start url=${safeUrl} ===`)
    const fail = (reason: string, filePath?: string): { ok: false; reason: string } => {
      this.push('attach:event', {
        id: jobId,
        accountId,
        status: 'failed',
        reason,
        filePath
      } satisfies AttachEvent)
      return { ok: false, reason }
    }

    if (this.jobs.has(accountId)) return fail('该账号正在同步文件，请稍候')
    const wc = this.getView(accountId)
    if (!wc || wc.isDestroyed()) return fail('请先打开并切换到该账号的标签页')

    let url: URL
    try {
      url = parseTarget(rawUrl)
    } catch (e) {
      return fail(errMsg(e))
    }

    const ac = new AbortController()
    const job: Job = { ac, cancelled: false }
    this.jobs.set(accountId, job)
    const timer = setTimeout(() => ac.abort(), OVERALL_TIMEOUT)

    let downloaded: DownloadedFile | null = null
    let extractedFiles: DownloadedFile[] = []
    try {
      // 顺序要求：先准备好目标输入区，再下载，最后注入
      if (target === 'task') {
        this.push('attach:event', {
          id: jobId,
          accountId,
          status: 'switching',
          filename: '新工作任务'
        } satisfies AttachEvent)
        await this.enterNewTask(wc, jobId, accountId, ac.signal)
      } else {
        this.push('attach:event', {
          id: jobId,
          accountId,
          status: 'switching',
          filename: '新对话'
        } satisfies AttachEvent)
        await this.enterNewChat(wc, jobId, accountId, ac.signal)
      }
      downloaded = await this.download(url, accountId, jobId, ac.signal)
      this.dlog(
        jobId,
        accountId,
        `downloaded path=${downloaded.path} size=${downloaded.size} mime=${downloaded.mime}`
      )
      if (wc.isDestroyed()) throw new Error('账号页面已关闭，无法注入')

      this.push('attach:event', {
        id: jobId,
        accountId,
        status: 'injecting',
        filename: downloaded.filename
      } satisfies AttachEvent)

      // 新对话模式：zip 先解压，.txt 解析成文本注入而不是当作附件
      const chat = target === 'chat'
      const convoName = this.resolveName(downloaded.filename)
      if (chat && isZipName(downloaded.filename, downloaded.mime)) {
        const extraction = await this.extractZip(downloaded.path, accountId, jobId)
        extractedFiles = extraction.files
        if (extraction.groups.length >= 2) {
          // 多目录压缩包：每个根目录对应一个新对话草稿。
          // 豆包保留草稿的唯一方式：输入区有内容时点「新工作任务」（保存草稿）再点「新对话」。
          const groups = extraction.groups
          this.dlog(
            jobId,
            accountId,
            `[zip] multi-dir mode: ${groups.length} dirs -> ${groups.length} conversations`
          )
          for (let i = 0; i < groups.length; i++) {
            const g = groups[i]
            this.push('attach:event', {
              id: jobId,
              accountId,
              status: 'injecting',
              filename: `${g.dir} (${i + 1}/${groups.length})`
            } satisfies AttachEvent)
            const texts: string[] = []
            const attachFiles: DownloadedFile[] = []
            for (const f of g.files) {
              if (isTextName(f.filename)) {
                texts.push(await readTextContent(f.path))
                await fsp.unlink(f.path).catch(() => {})
              } else {
                attachFiles.push(f)
              }
            }
            // 对话命名按需求用目录名本身
            const dirName = g.dir.replace(/[\r\n]/g, '').trim().slice(0, 60) || convoName
            if (i > 0) await delay(500)
            if (texts.length)
              await this.injectText(wc, texts.join('\n\n'), dirName, 'chat', jobId, accountId)
            if (attachFiles.length) await this.inject(wc, attachFiles, jobId, accountId)
            for (const f of attachFiles) this.scheduleCleanup(f.path, wc, KEEP_MS)
            if (i < groups.length - 1) {
              // 切换保存草稿前：等附件传完 + 确认输入区确有内容，防止静默失败丢组
              if (attachFiles.length) await this.waitUploadSettled(wc, jobId, accountId, ac.signal)
              const st = (await wc.executeJavaScript(NEW_TASK_STATE, false)) as
                | NewTaskState
                | undefined
              if (!st || (!st.hasText && !st.hasAttachment)) {
                throw new Error(`目录「${g.dir}」内容未能注入（输入区为空），已停止后续对话创建`)
              }
              // 点侧栏对话条目切换走：当前内容自动保存为普通模式草稿
              // （不能用「新工作任务」推进，那会把草稿存成工作模式）
              await this.saveDraftViaSidebar(wc, jobId, accountId, ac.signal)
              await this.enterNewChat(wc, jobId, accountId, ac.signal)
            }
          }
        } else {
          // 单目录 / 无目录：沿用拍平注入
          const texts: string[] = []
          const attachFiles: DownloadedFile[] = []
          for (const f of extraction.files) {
            if (isTextName(f.filename)) {
              texts.push(await readTextContent(f.path))
              await fsp.unlink(f.path).catch(() => {})
            } else {
              attachFiles.push(f)
            }
          }
          if (!texts.length && !attachFiles.length) throw new Error('压缩包内没有可注入的文件')
          if (texts.length)
            await this.injectText(wc, texts.join('\n\n'), convoName, 'chat', jobId, accountId)
          if (attachFiles.length) await this.inject(wc, attachFiles, jobId, accountId)
          for (const f of attachFiles) this.scheduleCleanup(f.path, wc, KEEP_MS)
        }
        this.scheduleCleanup(downloaded.path, wc, KEEP_MS)
      } else if (chat && isTextName(downloaded.filename)) {
        const text = await readTextContent(downloaded.path)
        await this.injectText(wc, text, convoName, 'chat', jobId, accountId)
        await fsp.unlink(downloaded.path).catch(() => {})
      } else {
        // 工作任务模式：附件注入前先写入固定提示词（与对话模式同一命名句）
        if (target === 'task') await this.injectText(wc, '', convoName, 'task', jobId, accountId)
        await this.inject(wc, [downloaded], jobId, accountId)
        // 注入成功也不能立刻删除：Chromium 在真正上传读取时才打开文件
        this.scheduleCleanup(downloaded.path, wc, KEEP_MS)
      }
      this.push('attach:event', {
        id: jobId,
        accountId,
        status: 'done',
        filename: downloaded.filename
      } satisfies AttachEvent)
      return { ok: true }
    } catch (e) {
      const msg = job.cancelled
        ? '已取消'
        : ac.signal.aborted
          ? `下载超时（超过 ${Math.round(OVERALL_TIMEOUT / 60_000)} 分钟）`
          : errMsg(e)
      if (downloaded) {
        for (const f of extractedFiles) this.scheduleCleanup(f.path, wc, 30 * 60_000)
        this.scheduleCleanup(downloaded.path, wc, 30 * 60_000)
        this.dlog(jobId, accountId, `FAILED: ${msg} (file kept: ${downloaded.path})`)
        return fail(`${msg}（文件已保留：${downloaded.path}）`, downloaded.path)
      }
      this.dlog(jobId, accountId, `FAILED: ${msg}`)
      return fail(msg)
    } finally {
      clearTimeout(timer)
      this.jobs.delete(accountId)
    }
  }

  /* ---------------- 下载 ---------------- */

  /**
   * 单跳请求。
   * 默认用主进程会话（不带任何 Cookie，避免把账号数据泄露给任意站点）；
   * 仅当服务端明确要求登录态（401/403）时，才用该账号视图所在 session
   * （persist:doubao_<id>，含该分区里登录过的站点 Cookie）重试一次。
   * 重定向由调用方逐跳处理，Cookie 策略每一跳保持一致。
   */
  private async fetchHop(
    current: URL,
    accountId: string,
    jobId: string,
    signal: AbortSignal
  ): Promise<Response> {
    const res = await net.fetch(current.toString(), { signal, redirect: 'manual' })
    if (res.status !== 401 && res.status !== 403) return res
    this.dlog(
      jobId,
      accountId,
      `[download] ${current.host} -> ${res.status}, retry with account session`
    )
    void res.body?.cancel().catch(() => {})
    try {
      const ses = doubaoSession(accountId)
      const retry = await ses.fetch(current.toString(), { signal, redirect: 'manual' })
      this.dlog(jobId, accountId, `[download] session retry -> ${retry.status}`)
      return retry
    } catch (e) {
      this.dlog(jobId, accountId, `[download] session retry failed: ${errMsg(e)}`)
      throw new Error(`该链接需要登录态，使用该账号登录信息重试也失败：${errMsg(e)}`)
    }
  }

  private async download(
    start: URL,
    accountId: string,
    jobId: string,
    signal: AbortSignal
  ): Promise<DownloadedFile> {
    let current = start
    let res: Response | null = null

    // 手动跟随重定向：自动 net.fetch 不跟 30x（避免跨域语义差异），逐跳换 URL 继续请求
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      res = await this.fetchHop(current, accountId, jobId, signal)
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location')
        void res.body?.cancel().catch(() => {})
        if (!loc) throw new Error('重定向响应缺少 Location')
        current = new URL(loc, current)
        if (current.protocol !== 'http:' && current.protocol !== 'https:') {
          throw new Error('重定向到了不受支持的协议')
        }
        continue
      }
      break
    }

    if (!res) throw new Error('请求失败')
    if ([301, 302, 303, 307, 308].includes(res.status)) throw new Error('重定向次数过多')
    if (!res.ok) {
      // 实机验证：nas.hnluchuan.com 的 /scenes-export 无 Cookie 时返回
      // 401 {"detail":"未登录或登录已过期"}；HEAD 为 405，改 UA/Referer/Accept 均无效，
      // 前端脚本也无 Authorization/localStorage token，说明鉴权完全依赖登录 Cookie。
      // 上方的 fetchHop 已用账号 session 重试过一次，仍 401 即该会话里没有该站点登录态。
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `该链接需要登录态（服务器返回 ${res.status}）：服务器要求该站点的登录 Cookie，当前账号会话中没有有效登录态`
        )
      }
      throw new Error(`服务器返回 ${res.status}${res.statusText ? ' ' + res.statusText : ''}`)
    }
    if (!res.body) throw new Error('服务器响应无内容')

    const mime = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    const total = Number(res.headers.get('content-length') ?? 0) || 0
    if (total > MAX_BYTES) throw new Error(`文件大小超过上限 ${fmtBytes(MAX_BYTES)}`)

    const rawName =
      filenameFromDisposition(res.headers.get('content-disposition')) ||
      nameFromUrl(current) ||
      `file-${Date.now()}`
    const filename = finalizeName(rawName, mime)

    const dir = path.join(app.getPath('temp'), 'doubao-attach', accountId)
    await fsp.mkdir(dir, { recursive: true })
    const filePath = await uniqueFilePath(dir, filename)
    const finalName = path.basename(filePath)

    this.push('attach:event', {
      id: jobId,
      accountId,
      status: 'downloading',
      filename: finalName,
      received: 0,
      total
    } satisfies AttachEvent)

    let received = 0
    let lastPush = 0
    const emitProgress = (n: number): void => {
      this.push('attach:event', {
        id: jobId,
        accountId,
        status: 'downloading',
        filename: finalName,
        received: n,
        total
      } satisfies AttachEvent)
    }
    const counter = new Transform({
      transform(
        chunk: Buffer,
        _enc: BufferEncoding,
        cb: (error?: Error | null, data?: Buffer) => void
      ): void {
        received += chunk.length
        if (received > MAX_BYTES) {
          cb(new Error(`文件大小超过上限 ${fmtBytes(MAX_BYTES)}`))
          return
        }
        const now = Date.now()
        if (now - lastPush >= 250) {
          lastPush = now
          emitProgress(received)
        }
        cb(null, chunk)
      }
    })

    try {
      await pipeline(
        Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream),
        counter,
        fs.createWriteStream(filePath)
      )
    } catch (e) {
      await fsp.unlink(filePath).catch(() => {})
      throw e
    }

    const stat = await fsp.stat(filePath)
    if (!stat.size) {
      await fsp.unlink(filePath).catch(() => {})
      throw new Error('下载内容为空')
    }
    return { path: filePath, filename: finalName, mime, size: stat.size }
  }

  /* ---------------- zip 解压 / 文本注入 ---------------- */

  /** 解压 zip 到临时目录，返回可注入的文件；跳过目录/隐藏文件，限制文件数与总大小 */
  private async extractZip(
    zipPath: string,
    accountId: string,
    jobId: string
  ): Promise<ZipExtraction> {
    const buf = await fsp.readFile(zipPath)
    const entries = readZipEntries(buf)
    const baseDir = path.join(app.getPath('temp'), 'doubao-attach', accountId)
    await fsp.mkdir(baseDir, { recursive: true })
    const outDir = await fsp.mkdtemp(path.join(baseDir, 'zip-'))
    const out: DownloadedFile[] = []
    const groups = new Map<string, DownloadedFile[]>()
    let total = 0
    for (const entry of entries) {
      if (entry.name.endsWith('/')) continue
      const name = safeZipName(entry.name)
      if (!name) continue
      const root = zipRootDir(entry.name)
      if (out.length >= MAX_ZIP_FILES) {
        this.dlog(jobId, accountId, `[zip] 超过文件数上限 ${MAX_ZIP_FILES}，忽略剩余条目`)
        break
      }
      if (entry.uncompSize > MAX_ZIP_BYTES - total) {
        this.dlog(
          jobId,
          accountId,
          `[zip] 解压后总大小将超过 ${fmtBytes(MAX_ZIP_BYTES)}，忽略 ${entry.name}`
        )
        continue
      }
      let data: Buffer
      try {
        data = readZipEntryData(buf, entry)
      } catch (e) {
        this.dlog(jobId, accountId, `[zip] 跳过 ${entry.name}: ${errMsg(e)}`)
        continue
      }
      total += data.length
      const filePath = await uniqueFilePath(outDir, name)
      await fsp.writeFile(filePath, data)
      const file: DownloadedFile = {
        path: filePath,
        filename: path.basename(filePath),
        mime: mimeOfName(name),
        size: data.length
      }
      out.push(file)
      if (root) {
        const list = groups.get(root)
        if (list) list.push(file)
        else groups.set(root, [file])
      }
    }
    const groupList = [...groups].map(([dir, files]) => ({ dir, files }))
    this.dlog(
      jobId,
      accountId,
      `[zip] extracted ${out.length}/${entries.length} files to ${outDir}, bytes=${total}, rootDirs=${
        groupList.map((g) => g.dir).join(',') || '-'
      }`
    )
    return { files: out, groups: groupList }
  }

  /** 把纯文本写入当前输入框（不生成附件）；kind 决定开头一句用「图片」还是「文件」 */
  private async injectText(
    wc: WebContents,
    body: string,
    convoName: string,
    kind: 'chat' | 'task',
    jobId: string,
    accountId: string
  ): Promise<void> {
    const truncated =
      body.length > MAX_TEXT_CHARS
        ? `${body.slice(0, MAX_TEXT_CHARS)}\n…（内容过长已截断）`
        : body
    const source = kind === 'chat' ? '图片' : '文件'
    const prompt = `请直接根据我上传的${source}生成视频，${TEXT_PROMPT_TAIL}请将该新对话命名为“${convoName}”。`
    const content = truncated ? `${truncated}\n\n${prompt}` : prompt
    const expr = `(${PASTE_TEXT_INTO_EDITOR})(${JSON.stringify(content)})`
    const result = (await wc.executeJavaScript(expr, true)) as
      | { status?: string; via?: string; error?: string }
      | undefined
    this.dlog(jobId, accountId, `[inject:text] ${JSON.stringify(result)}`)
    if (!result || result.status !== 'ok') {
      throw new Error('文字内容注入失败：未能在输入框写入文本（诊断日志：' + this.logFile + '）')
    }
  }

  /* ---------------- 注入 ---------------- */

  private debuggerFor(wc: WebContents): DebuggerSession | null {
    const dbg = wc.debugger
    try {
      if (!dbg.isAttached()) dbg.attach('1.3')
      return dbg
    } catch {
      return null
    }
  }

  /**
   * 注入阶梯（本轮只加诊断，策略不变）：
   * 1. input[type=file] -> DOM.setFileInputFiles
   * 2. 点击附件按钮，等待 input / Page.fileChooserOpened
   * 3. 向 tiptap 编辑器合成 paste/drop
   * 无论成功失败都会写 attach-debug.log，并在注入后 1s/3s/8s 采样页面变化
   */
  private async inject(
    wc: WebContents,
    files: DownloadedFile[],
    jobId: string,
    accountId: string
  ): Promise<void> {
    const paths = files.map((f) => f.path)
    const before = await this.snapshot(wc, jobId, accountId, 'before-inject')
    if (before) {
      this.dlog(
        jobId,
        accountId,
        `[inject] precheck inputs=${((before['inputs'] as unknown[]) ?? []).length} candidates=${
          ((before['candidates'] as unknown[]) ?? []).length
        } composerButtons=${((before['composerButtons'] as unknown[]) ?? []).length} editor=${
          before['editor'] ? 'yes' : 'no'
        } attachments=${((before['attachmentItems'] as unknown[]) ?? []).length}`
      )
    }

    let mode = ''
    const dbg = this.debuggerFor(wc)
    this.dlog(jobId, accountId, `[inject] debugger=${dbg ? 'ready' : 'unavailable'}`)
    try {
      if (dbg) {
        const objectId = await this.findFileInput(dbg)
        if (objectId) {
          this.dlog(
            jobId,
            accountId,
            `[inject] picked input: ${JSON.stringify(await this.describeNode(dbg, objectId))}`
          )
          const ok = await this.setFiles(dbg, { objectId }, paths)
          this.dlog(jobId, accountId, `[inject] DOM.setFileInputFiles(objectId) => ${ok}`)
          if (ok) {
            await delay(200)
            this.dlog(
              jobId,
              accountId,
              `[inject] input after set: ${JSON.stringify(await this.describeNode(dbg, objectId))}`
            )
            mode = 'file-input'
          }
        } else {
          this.dlog(jobId, accountId, '[inject] no input[type=file] in document')
        }
        if (!mode && (await this.pickViaUploadButton(dbg, paths, jobId, accountId))) {
          mode = 'picker'
        }
      }

      if (!mode) {
        const paste = await this.pasteIntoEditor(wc, files)
        this.dlog(jobId, accountId, `[inject] synthetic paste => ${JSON.stringify(paste)}`)
        if (paste.status !== 'ok') {
          const reason =
            paste.status === 'no-editor'
              ? '未找到豆包输入框，请确认当前处于对话页'
              : paste.status === 'error' || paste.status === 'too-large'
                ? `合成粘贴失败：${String(paste.error)}`
                : '合成粘贴未产生附件'
          throw new Error(`${reason}（诊断日志：${this.logFile}）`)
        }
        mode = 'paste'
      }
      this.dlog(jobId, accountId, `[inject] injected via ${mode}`)
    } finally {
      this.scheduleSnapshots(wc, jobId, accountId, mode || 'failed', before)
    }
  }

  private async findFileInput(dbg: DebuggerSession): Promise<string | null> {
    try {
      const r = (await dbg.sendCommand('Runtime.evaluate', {
        expression: FIND_FILE_INPUT,
        returnByValue: false
      })) as { result?: { objectId?: string; subtype?: string } }
      const id = r?.result?.objectId
      return r?.result?.subtype === 'null' ? null : id ?? null
    } catch {
      return null
    }
  }

  /** 描述当前选中的 input 节点（用于确认它到底属于哪个区域、是否真的被赋值） */
  private async describeNode(
    dbg: DebuggerSession,
    objectId: string
  ): Promise<Record<string, unknown> | null> {
    try {
      const r = (await dbg.sendCommand('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function () {
          const el = this;
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          const editor = document.querySelector('[data-testid="chat_input_input"]') || document.querySelector('.tiptap.ProseMirror');
          const composer = editor ? (editor.closest('form') || (editor.parentElement && editor.parentElement.parentElement && editor.parentElement.parentElement.parentElement)) : null;
          const host = el.closest('button, [role="button"], label, form, [data-testid]');
          return {
            tag: el.tagName ? el.tagName.toLowerCase() : '',
            testid: el.getAttribute('data-testid'),
            accept: el.getAttribute('accept'),
            multiple: el.hasAttribute('multiple'),
            hidden: el.hasAttribute('hidden'),
            style: (el.getAttribute('style') || '').slice(0, 120),
            files: el.files ? el.files.length : -1,
            fileNames: el.files ? Array.from(el.files).map((f) => f.name + ':' + f.size + ':' + f.type) : [],
            rect: r ? [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] : null,
            inEditor: !!(editor && editor.contains(el)),
            inComposer: !!(composer && composer.contains(el)),
            nearestInteractive: host ? { tag: host.tagName.toLowerCase(), testid: host.getAttribute('data-testid'), aria: host.getAttribute('aria-label'), cls: (host.getAttribute('class') || '').slice(0, 100) } : null,
            html: (el.outerHTML || '').slice(0, 600)
          };
        }`,
        returnByValue: true
      })) as { result?: { value?: unknown } }
      return (r?.result?.value as Record<string, unknown>) ?? null
    } catch {
      return null
    }
  }

  private async setFiles(
    dbg: DebuggerSession,
    target: { objectId?: string; backendNodeId?: number },
    filePaths: string[]
  ): Promise<boolean> {
    try {
      await dbg.sendCommand('DOM.setFileInputFiles', { files: filePaths, ...target })
      return true
    } catch {
      return false
    }
  }

  private async pickViaUploadButton(
    dbg: DebuggerSession,
    filePaths: string[],
    jobId: string,
    accountId: string
  ): Promise<boolean> {
    const seen: { backendNodeId: number } = { backendNodeId: 0 }
    const onMessage = (
      _e: Electron.Event,
      method: string,
      params: Record<string, unknown>
    ): void => {
      if (method === 'Page.fileChooserOpened') {
        seen.backendNodeId = Number(params['backendNodeId'] ?? 0)
        this.dlog(
          jobId,
          accountId,
          `[picker] Page.fileChooserOpened backendNodeId=${seen.backendNodeId} mode=${String(
            params['mode'] ?? ''
          )}`
        )
      }
    }

    try {
      try {
        await dbg.sendCommand('Page.enable')
      } catch {
        // 已启用时可能抛错，忽略
      }
      dbg.on('message', onMessage)
      try {
        await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true })
      } catch (e) {
        this.dlog(jobId, accountId, `[picker] intercept enable error: ${errMsg(e)}`)
        return false
      }

      const clicked = (await dbg.sendCommand('Runtime.evaluate', {
        expression: CLICK_UPLOAD,
        returnByValue: true,
        userGesture: true
      })) as { result?: { value?: unknown } }
      const info = clicked?.result?.value as Record<string, unknown> | null | undefined
      if (!info) {
        this.dlog(jobId, accountId, '[picker] no upload candidate matched any selector')
        return false
      }
      this.dlog(jobId, accountId, `[picker] clicked candidate: ${JSON.stringify(info)}`)

      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        if (seen.backendNodeId) {
          const ok = await this.setFiles(dbg, { backendNodeId: seen.backendNodeId }, filePaths)
          this.dlog(jobId, accountId, `[picker] setFiles(backendNodeId) => ${ok}`)
          if (ok) return true
        }
        const objectId = await this.findFileInput(dbg)
        if (objectId) {
          this.dlog(
            jobId,
            accountId,
            `[picker] input appeared: ${JSON.stringify(await this.describeNode(dbg, objectId))}`
          )
          const ok = await this.setFiles(dbg, { objectId }, filePaths)
          this.dlog(jobId, accountId, `[picker] setFiles(objectId) => ${ok}`)
          if (ok) return true
        }
        await delay(150)
      }
      this.dlog(jobId, accountId, '[picker] timed out waiting for input/fileChooser')
      return false
    } catch (e) {
      this.dlog(jobId, accountId, `[picker] error: ${errMsg(e)}`)
      return false
    } finally {
      try {
        await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false })
      } catch {
        // ignore
      }
      try {
        dbg.off('message', onMessage)
      } catch {
        // ignore
      }
    }
  }

  private async pasteIntoEditor(
    wc: WebContents,
    files: DownloadedFile[]
  ): Promise<{ status: string; via?: string; error?: string; [k: string]: unknown }> {
    const total = files.reduce((n, f) => n + f.size, 0)
    if (total > MAX_PASTE_BYTES) {
      return {
        status: 'too-large',
        error: `文件超过粘贴注入上限 ${fmtBytes(MAX_PASTE_BYTES)}`
      }
    }
    const items = await Promise.all(
      files.map(async (f) => ({
        name: f.filename,
        mime: f.mime || 'application/octet-stream',
        b64: (await fsp.readFile(f.path)).toString('base64')
      }))
    )
    const expr = `(${PASTE_INTO_EDITOR})(${JSON.stringify(JSON.stringify(items))})`
    const result = (await wc.executeJavaScript(expr, true)) as unknown
    if (result && typeof result === 'object') {
      return result as { status: string; via?: string; error?: string }
    }
    return { status: String(result) }
  }

  /* ---------------- 诊断快照 ---------------- */

  private async snapshot(
    wc: WebContents,
    jobId: string,
    accountId: string,
    tag: string
  ): Promise<Record<string, unknown> | null> {
    if (wc.isDestroyed()) {
      this.dlog(jobId, accountId, `[snapshot:${tag}] skipped (view destroyed)`)
      return null
    }
    try {
      const snap = (await wc.executeJavaScript(SNAPSHOT_JS, false)) as Record<string, unknown>
      this.dlog(jobId, accountId, `[snapshot:${tag}] ${JSON.stringify(snap)}`)
      return snap
    } catch (e) {
      this.dlog(jobId, accountId, `[snapshot:${tag}] error: ${errMsg(e)}`)
      return null
    }
  }

  /** 注入后 1s / 3s / 8s 各采样一次，并对比 testid 计数变化 */
  private scheduleSnapshots(
    wc: WebContents,
    jobId: string,
    accountId: string,
    mode: string,
    before: Record<string, unknown> | null
  ): void {
    for (const ms of [1000, 3000, 8000]) {
      const timer = setTimeout(() => {
        void (async () => {
          const snap = await this.snapshot(wc, jobId, accountId, `${mode}+${ms}ms`)
          if (snap) this.logDiff(jobId, accountId, ms, before, snap)
        })()
      }, ms)
      timer.unref?.()
    }
  }

  private logDiff(
    jobId: string,
    accountId: string,
    ms: number,
    before: Record<string, unknown> | null,
    after: Record<string, unknown>
  ): void {
    const toMap = (snap: Record<string, unknown> | null): Map<string, number> => {
      const list = (snap?.['testids'] as [string, number][] | undefined) ?? []
      return new Map(list)
    }
    const b = toMap(before)
    const a = toMap(after)
    const changes: string[] = []
    for (const [k, v] of a) {
      const old = b.get(k) ?? 0
      if (v !== old) changes.push(`${k}: ${old}->${v}`)
    }
    for (const [k, v] of b) if (!a.has(k)) changes.push(`${k}: ${v}->0`)
    const countOf = (snap: Record<string, unknown> | null, key: string): number =>
      ((snap?.[key] as unknown[] | undefined) ?? []).length
    this.dlog(
      jobId,
      accountId,
      `[diff:${ms}ms] attachments ${countOf(before, 'attachmentItems')}->${countOf(
        after,
        'attachmentItems'
      )} attachNodes ${countOf(before, 'attachNodes')}->${countOf(after, 'attachNodes')} inputs ${countOf(
        before,
        'inputs'
      )}->${countOf(after, 'inputs')} messageAreas ${countOf(
        before,
        'messageAreas'
      )}->${countOf(after, 'messageAreas')} testidChanges=${
        changes.slice(0, 40).join('; ') || 'none'
      }`
    )
  }

  /** 延迟清理临时文件：上传读取/视图销毁/超时任一条件到达后删除 */
  private scheduleCleanup(filePath: string, wc: WebContents, ttl: number): void {
    const remove = (): void => {
      void fsp.unlink(filePath).catch(() => {})
    }
    const timer = setTimeout(remove, ttl)
    timer.unref?.()
    try {
      wc.once('destroyed', () => {
        clearTimeout(timer)
        remove()
      })
    } catch {
      // ignore
    }
  }
}
