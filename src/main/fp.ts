import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 每账号硬件指纹噪声：Canvas / WebGL / AudioContext / hardwareConcurrency。
 *
 * 稳定性硬约束：seed 由 accountId 派生（FNV-1a），账号不删则 seed 永久不变；
 * 所有噪声均为确定性函数（同一输入永远同一输出），绝不用 Math.random / Date.now，
 * 同一账号跨会话、跨天、跨重启指纹完全一致，避免「指纹每天变」反而暴露。
 *
 * 注入方式：webPreferences.preload 指向运行时生成的 fp-preload.js（sandbox 环境），
 * preload 从 process.argv 读 additionalArguments 里的 seed，经 webFrame.executeJavaScript
 * 把 hook 注入主世界——contextIsolation 下 preload 世界直接改原型页面看不到。
 */

/** 主世界指纹 hook 脚本；__GPU_LIST__ 在生成时按平台替换 */
const HOOK_SRC = `(function (seed) {
'use strict'
if (!seed) return
var S = 0x811c9dc5
for (var i = 0; i < seed.length; i++) { S ^= seed.charCodeAt(i); S = Math.imul(S, 16777619) >>> 0 }
function nz(a, b, c) {
  var h = (S ^ Math.imul(a | 0, 2654435761)) >>> 0
  h = Math.imul(h ^ (b | 0), 2246822519) >>> 0
  h = Math.imul(h ^ (c | 0), 3266489917) >>> 0
  return ((h ^ (h >>> 15)) >>> 0) % 3 - 1
}

// ---- Canvas 2D：per-pixel ±1 噪声，输入含原像素值，不同内容噪声 pattern 不同 ----
var MAX_PX = 1048576
var origGetImageData = CanvasRenderingContext2D.prototype.getImageData
function addPxNoise(data, w, h) {
  if (w * h > MAX_PX) return
  for (var i = 0; i < data.length; i++) data[i] = data[i] + nz((w * 73856093) ^ (h * 19349663), i, data[i])
}
CanvasRenderingContext2D.prototype.getImageData = function () {
  var img = origGetImageData.apply(this, arguments)
  try { addPxNoise(img.data, img.width, img.height) } catch (e) {}
  return img
}
var origToDataURL = HTMLCanvasElement.prototype.toDataURL
var origToBlob = HTMLCanvasElement.prototype.toBlob
function noisedClone(canvas) {
  var ctx = null
  try { ctx = canvas.getContext('2d') } catch (e) {}
  if (!(ctx instanceof CanvasRenderingContext2D)) return canvas
  if (canvas.width < 1 || canvas.height < 1) return canvas
  try {
    var img = origGetImageData.call(ctx, 0, 0, canvas.width, canvas.height)
    addPxNoise(img.data, canvas.width, canvas.height)
    var c2 = document.createElement('canvas')
    c2.width = canvas.width
    c2.height = canvas.height
    c2.getContext('2d').putImageData(img, 0, 0)
    return c2
  } catch (e) { return canvas }
}
HTMLCanvasElement.prototype.toDataURL = function () {
  var c = noisedClone(this)
  return c === this ? origToDataURL.apply(this, arguments) : origToDataURL.apply(c, arguments)
}
HTMLCanvasElement.prototype.toBlob = function () {
  return origToBlob.apply(noisedClone(this), arguments)
}

// ---- WebGL：伪装 renderer 字符串 + readPixels 噪声；toDataURL 路径有黑帧风险，透传原生 ----
var GL_REND = 0x9463
var GPU_LIST = __GPU_LIST__
var fakeRenderer = GPU_LIST[S % GPU_LIST.length]
function hookGL(proto) {
  if (!proto) return
  var origGetParam = proto.getParameter
  proto.getParameter = function (p) {
    if (p === GL_REND) return fakeRenderer
    return origGetParam.apply(this, arguments)
  }
  var origRead = proto.readPixels
  proto.readPixels = function () {
    origRead.apply(this, arguments)
    try {
      var px = arguments[6]
      if (px && px.length) addPxNoise(px, arguments[2], arguments[3])
    } catch (e) {}
  }
}
if (typeof WebGLRenderingContext !== 'undefined') hookGL(WebGLRenderingContext.prototype)
if (typeof WebGL2RenderingContext !== 'undefined') hookGL(WebGL2RenderingContext.prototype)

// ---- AudioContext：±1e-7 量级噪声，WeakSet 防同一 buffer 重复加噪累积 ----
var marked = new WeakSet()
function addAudioNoise(data) {
  if (marked.has(data)) return
  marked.add(data)
  for (var i = 0; i < data.length; i++) {
    var v = Math.round(data[i] * 1e7)
    data[i] = data[i] + nz(v, i, 7) * 1e-7
  }
}
var origGCD = AudioBuffer.prototype.getChannelData
AudioBuffer.prototype.getChannelData = function () {
  var data = origGCD.apply(this, arguments)
  try { if (data && data.length) addAudioNoise(data) } catch (e) {}
  return data
}
var origCFC = AudioBuffer.prototype.copyFromChannel
AudioBuffer.prototype.copyFromChannel = function () {
  origCFC.apply(this, arguments)
  try {
    var d = arguments[0]
    if (d && d.length) addAudioNoise(d)
  } catch (e) {}
}

// ---- hardwareConcurrency：按 seed 从常见核数中取 ----
try {
  var cores = [4, 6, 8, 10, 12, 16][S % 6]
  Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', {
    get: function () { return cores },
    configurable: true
  })
  if (typeof WorkerNavigator !== 'undefined') {
    Object.defineProperty(WorkerNavigator.prototype, 'hardwareConcurrency', {
      get: function () { return cores },
      configurable: true
    })
  }
} catch (e) {}
})`

/** macOS / Windows 常见真实 GPU 名，主进程按平台注入 */
const GPU_LIST =
  process.platform === 'win32'
    ? [
        'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x2503) Direct3D11 (vs_5_0, ps_5_0, D3D11), D3D11)',
        'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x3E98) Direct3D11 (vs_5_0, ps_5_0, D3D11), D3D11)',
        'ANGLE (AMD, AMD Radeon RX 6600 (0x73BA) Direct3D11 (vs_5_0, ps_5_0, D3D11), D3D11)'
      ]
    : [
        'Apple M1',
        'Apple M1 Pro',
        'Apple M1 Max',
        'Apple M2',
        'Apple M2 Pro',
        'Apple M3',
        'Intel Iris OpenGL Engine',
        'Intel(R) Iris(TM) Plus Graphics 645'
      ]

function buildPreloadSrc(): string {
  const hookSrc = HOOK_SRC.replace('__GPU_LIST__', JSON.stringify(GPU_LIST))
  return `try {
  var seed = ''
  var argv = (typeof process !== 'undefined' && process.argv) || []
  for (var i = 0; i < argv.length; i++) {
    if (argv[i].indexOf('--doubao-fp-seed=') === 0) { seed = decodeURIComponent(argv[i].slice(18)); break }
  }
  require('electron').webFrame
    .executeJavaScript(${JSON.stringify(hookSrc)} + '(' + JSON.stringify(seed) + ')', false)
    .catch(function () {})
} catch (e) {}`
}

let cachedPath: string | null = null

/** 生成（或按内容升级）fp-preload.js，返回 preload 路径 */
export function ensureFpPreload(): string {
  if (cachedPath) return cachedPath
  const p = path.join(app.getPath('userData'), 'fp-preload.js')
  const src = buildPreloadSrc()
  try {
    if (!fs.existsSync(p) || fs.readFileSync(p, 'utf8') !== src) fs.writeFileSync(p, src)
  } catch {
    // ignore：写入失败时下次启动重试
  }
  cachedPath = p
  return p
}

/** 每账号视图的 seed 参数：accountId 经 encodeURIComponent 保证 argv 安全 */
export function fpPreloadArgs(id: string): string[] {
  return [`--doubao-fp-seed=${encodeURIComponent(id)}`]
}
