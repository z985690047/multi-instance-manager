import { execSync } from 'node:child_process'
import crypto from 'node:crypto'

let cached: string | null = null

/** 原始设备唯一标识（macOS: IOPlatformUUID / Windows: MachineGuid / Linux: machine-id） */
function rawDeviceId(): string {
  const p = process.platform
  try {
    if (p === 'darwin') {
      const out = execSync('ioreg -rd1 -c IOPlatformExpertDevice', { encoding: 'utf8' })
      const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)
      if (m) return m[1]
    } else if (p === 'win32') {
      const out = execSync(
        'reg query HKLM\\SOFTWARE\\Microsoft\\Cryptography /v MachineGuid',
        { encoding: 'utf8' }
      )
      const m = out.match(/MachineGuid\s+REG_SZ\s+(\S+)/)
      if (m) return m[1]
    } else {
      return execSync('cat /etc/machine-id', { encoding: 'utf8' }).trim()
    }
  } catch {
    // 读取失败时返回空串，激活会被拒绝（无法生成设备指纹）
  }
  return ''
}

/**
 * 设备指纹：对系统唯一标识做 SHA-256 后截断，上报与本地比对均用该指纹，
 * 不落盘原始 UUID。拷贝激活目录到其他机器时指纹不一致，凭证即失效。
 */
export function deviceFingerprint(): string {
  if (cached) return cached
  const raw = rawDeviceId()
  cached = raw
    ? crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32)
    : ''
  return cached
}

/** 设备昵称（主机名），仅用于服务器侧展示哪台设备占了激活码 */
export function deviceName(): string {
  try {
    return execSync('hostname', { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}
