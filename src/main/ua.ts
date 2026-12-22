import { session, type Session } from 'electron'

/**
 * 豆包分区会话统一入口：所有需要账号分区的代码都从这里拿 session，
 * 确保 UA 伪装（去掉 productName / Electron 标识）恰好生效一次。
 *
 * 背景：Electron 默认 UA 形如 `...Chrome/126.0.0.0 Electron/31.0.0 Safari/537.36`，
 * 且各账号分区共享同一 UA 与指纹，属于服务端可聚类的强自动化特征。
 * 这里仅处理 HTTP 头层（服务端可见部分）：UA 伪装 + sec-ch-ua 系列客户端提示保持一致。
 */

/** 与 Chromium 内核版本一致的真实 Chrome UA（用 process.versions.chrome，避免 UA 与 TLS/JS 特性矛盾） */
export function chromeUA(): string {
  const plat =
    process.platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : process.platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7' // Chrome 在 macOS 上统一报 10_15_7
        : 'X11; Linux x86_64'
  return `Mozilla/5.0 (${plat}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`
}

function applyChromeUA(ses: Session): void {
  const flag = ses as Session & { __uaPatched?: boolean }
  if (flag.__uaPatched) return
  flag.__uaPatched = true

  const ua = chromeUA()
  ses.setUserAgent(ua)

  const major = process.versions.chrome.split('.')[0]
  const secChUa = `"Not/A)Brand";v="99", "Chromium";v="${major}", "Google Chrome";v="${major}"`
  const platform =
    process.platform === 'win32' ? '"Windows"' : process.platform === 'darwin' ? '"macOS"' : '"Linux"'

  // 注意：Electron 的 webRequest 每类监听器仅允许注册一个（后注册覆盖先注册），
  // 全项目目前仅此处使用 onBeforeSendHeaders；后续新增同类型监听时必须合并进来。
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const h = details.requestHeaders
    h['User-Agent'] = ua
    h['sec-ch-ua'] = secChUa
    h['sec-ch-ua-mobile'] = '?0'
    h['sec-ch-ua-platform'] = platform
    callback({ requestHeaders: h })
  })
}

export function doubaoSession(id: string): Session {
  const ses = session.fromPartition(`persist:doubao_${id}`)
  applyChromeUA(ses)
  return ses
}
