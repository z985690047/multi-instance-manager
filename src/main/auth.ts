import { net } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { deviceFingerprint, deviceName } from './device'
import { AUTH_SERVER_DEFAULT } from './store'

/** 激活请求超时（毫秒） */
const ACTIVATE_TIMEOUT_MS = 10_000

/** 凭证有效期 10 年（与服务器 TOKEN_DAYS 对齐） */
const TOKEN_DAYS = 3650

/**
 * 服务器 /api/activate 签发凭证的 Ed25519 验签公钥（SPKI DER，base64）。
 * 与 ref_project webui/activation.py 的签名密钥配对；部署到 NAS 时须携带
 * .auth/activation_sign_key.pem，否则服务端重新生成的密钥对与本公钥不一致。
 */
const PUBLIC_KEY_B64 = 'MCowBQYDK2VwAyEATBi3dvvbY/8p8G/+68HWKQ/S78SKy0G650yWvLY2KTM='

interface ActivationRecord {
  code: string
  deviceId: string
  token: string
  issuedAt: number
}

export interface ActivationResult {
  ok: boolean
  code?: string
  error?: string
}

/** 归一化服务器地址：去尾斜杠；必须是 http/https，否则返回空串 */
export function normalizeServerUrl(raw: string): string {
  const t = (raw || '').trim().replace(/\/+$/, '')
  return /^https?:\/\/.+/i.test(t) ? t : ''
}

let cachedPubKey: crypto.KeyObject | null = null
function verifyKey(): crypto.KeyObject {
  if (!cachedPubKey) {
    cachedPubKey = crypto.createPublicKey({
      key: Buffer.from(PUBLIC_KEY_B64, 'base64'),
      format: 'der',
      type: 'spki'
    })
  }
  return cachedPubKey
}

function b64urlDecode(s: string): Buffer {
  return Buffer.from(s, 'base64url')
}

/** 校验 token 签名与有效期；payload 结构与服务器 issue_token 一致 */
function verifyToken(token: string): { code: string; deviceId: string } | null {
  try {
    const [b64p, b64s] = token.split('.')
    if (!b64p || !b64s) return null
    const payload = b64urlDecode(b64p)
    const sig = b64urlDecode(b64s)
    if (!crypto.verify(null, payload, verifyKey(), sig)) return null
    const data = JSON.parse(payload.toString('utf8')) as {
      code?: string
      device_id?: string
      exp?: number
    }
    if (!data.code || !data.device_id) return null
    if (typeof data.exp !== 'number' || data.exp < Date.now() / 1000) return null
    return { code: data.code, deviceId: data.device_id }
  } catch {
    return null
  }
}

/**
 * 激活门禁：activation.json 记录 { code, deviceId, token, issuedAt }。
 * token 为服务器 Ed25519 签名凭证（含激活码与设备指纹），本地验签通过且
 * token 内设备指纹与本机一致才视为已激活——整目录拷贝到其他机器会因
 * 指纹不符失效，手工伪造凭证因无法通过验签而失效。
 */
export class ActivationStore {
  private file: string
  code: string | null = null

  constructor(dir: string) {
    this.file = path.join(dir, 'activation.json')
    const rec = this.load()
    this.code = rec?.code ?? null
  }

  /** 读取并完整校验本地凭证：签名合法 + 未过期 + 设备指纹与本机一致 */
  private load(): ActivationRecord | null {
    const fp = deviceFingerprint()
    if (!fp) return null
    try {
      const rec = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<ActivationRecord>
      if (
        typeof rec.code !== 'string' ||
        typeof rec.deviceId !== 'string' ||
        typeof rec.token !== 'string'
      ) {
        return null
      }
      if (rec.deviceId !== fp) return null
      const verified = verifyToken(rec.token)
      if (!verified || verified.code !== rec.code || verified.deviceId !== fp) return null
      return rec as ActivationRecord
    } catch {
      return null
    }
  }

  private save(code: string, token: string): void {
    const rec: ActivationRecord = { code, deviceId: deviceFingerprint(), token, issuedAt: Date.now() }
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2))
    fs.renameSync(tmp, this.file)
    this.code = code
  }

  isActivated(): boolean {
    return !!this.load()
  }

  /** 清除本地激活凭证（服务器侧解绑/失效时） */
  invalidate(): void {
    try {
      fs.rmSync(this.file, { force: true })
    } catch {
      // ignore
    }
    this.code = null
  }

  /** 启动在线校验结果：ok=绑定有效；unbound=服务器已解绑/绑到其他设备；offline=网络不可达 */
  async verifyOnline(serverUrl: string): Promise<'ok' | 'unbound' | 'offline'> {
    const rec = this.load()
    const fp = deviceFingerprint()
    if (!rec || !fp) return 'unbound'
    const base = normalizeServerUrl(serverUrl) || AUTH_SERVER_DEFAULT
    try {
      const res = await net.fetch(`${base}/api/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: rec.code, device_id: fp }),
        signal: AbortSignal.timeout(ACTIVATE_TIMEOUT_MS)
      })
      if (res.ok) return 'ok'
      return res.status === 403 || res.status === 404 ? 'unbound' : 'offline'
    } catch {
      return 'offline'
    }
  }

  /**
   * 激活：POST {server}/api/activate {code, device_id, device_name}。
   * 服务器绑定激活码与设备指纹并签发 token；同码同设备幂等（重装后可重新激活）。
   */
  async activate(code: string, serverUrl: string): Promise<ActivationResult> {
    const fp = deviceFingerprint()
    if (!fp) return { ok: false, error: '无法读取设备标识，无法激活' }
    const clean = code.trim().toUpperCase()
    if (!clean) return { ok: false, error: '请输入激活码' }
    const base = normalizeServerUrl(serverUrl) || AUTH_SERVER_DEFAULT
    try {
      const res = await net.fetch(`${base}/api/activate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: clean, device_id: fp, device_name: deviceName() }),
        signal: AbortSignal.timeout(ACTIVATE_TIMEOUT_MS)
      })
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; code?: string; token?: string; detail?: string }
        | null
      if (res.ok && data?.ok && data.token) {
        this.save(String(data.code || clean), data.token)
        return { ok: true, code: String(data.code || clean) }
      }
      if (res.status === 403 || res.status === 404 || res.status === 400) {
        return { ok: false, error: data?.detail || '激活失败' }
      }
      return { ok: false, error: `激活服务异常（HTTP ${res.status}），请稍后重试` }
    } catch (err) {
      const timeout = err instanceof Error && err.name === 'TimeoutError'
      return {
        ok: false,
        error: timeout
          ? '连接激活服务器超时，请检查网络后重试'
          : '无法连接激活服务器，请检查网络后重试'
      }
    }
  }
}
