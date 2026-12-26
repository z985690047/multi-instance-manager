import {
  BrowserWindow,
  Menu,
  clipboard,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type WebContents
} from 'electron'
import { IS_MAC } from './platform'

// macOS 中文习惯「拷贝」，Windows 习惯「复制」
const COPY = IS_MAC ? '拷贝' : '复制'
const COPY_LINK = IS_MAC ? '拷贝链接地址' : '复制链接地址'
const COPY_IMAGE = IS_MAC ? '拷贝图片' : '复制图片'
const COPY_IMAGE_URL = IS_MAC ? '拷贝图片地址' : '复制图片地址'

/**
 * 通用右键上下文菜单：Electron 默认对 webContents 的右键不做任何响应，
 * 这里统一挂接中文编辑菜单（剪切/拷贝/粘贴等），覆盖主窗口 UI、豆包账号视图
 * 与设置/同步/登录等弹窗。
 * 菜单项 click 一律显式调用对应 webContents 的编辑命令而非 menu role：
 * WebContentsView 的键盘焦点语义与窗口菜单 role 不一致，显式调用才能保证
 * 命令精确落在弹出菜单的那个 webContents 上。
 */
export function attachContextMenu(wc: WebContents, window?: BrowserWindow): void {
  wc.on('context-menu', (_e, params) => {
    const menu = buildContextMenu(wc, params)
    const w = window ?? BrowserWindow.fromWebContents(wc)
    if (!w || w.isDestroyed()) return
    // 不传 x/y：原生菜单默认弹出在鼠标当前位置，无需换算豆包视图在窗口内的偏移
    menu.popup({ window: w })
  })
}

function buildContextMenu(wc: WebContents, p: ContextMenuParams): Menu {
  const items: MenuItemConstructorOptions[] = []
  const f = p.editFlags

  if (p.isEditable) {
    // 输入框 / 富文本编辑区：完整编辑菜单，按当前状态禁用无效项
    items.push(
      { label: '撤销', enabled: f.canUndo, click: () => wc.undo() },
      { label: '重做', enabled: f.canRedo, click: () => wc.redo() },
      { type: 'separator' },
      { label: '剪切', enabled: f.canCut, click: () => wc.cut() },
      { label: COPY, enabled: f.canCopy, click: () => wc.copy() },
      { label: '粘贴', enabled: f.canPaste, click: () => wc.paste() },
      { type: 'separator' },
      { label: '全选', enabled: f.canSelectAll, click: () => wc.selectAll() }
    )
    return Menu.buildFromTemplate(items)
  }

  if (p.linkURL) {
    items.push({ label: COPY_LINK, click: () => clipboard.writeText(p.linkURL) })
  }
  if (p.mediaType === 'image' && p.srcURL) {
    items.push(
      { label: COPY_IMAGE, click: () => wc.copyImageAt(p.x, p.y) },
      { label: COPY_IMAGE_URL, click: () => clipboard.writeText(p.srcURL) }
    )
  }
  if (p.selectionText) {
    if (items.length) items.push({ type: 'separator' })
    items.push({ label: COPY, enabled: f.canCopy, click: () => wc.copy() })
  }
  if (!items.length) {
    // 空白区域兜底：保证任何位置右键都有响应
    items.push({ label: '全选', click: () => wc.selectAll() })
  }
  return Menu.buildFromTemplate(items)
}
