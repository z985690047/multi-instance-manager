import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  // electron-updater（dependencies）必须外置为运行时 require：其内部依赖动态
  // require 与自身 node_modules 结构，inline 进 bundle 会在运行时出错
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    plugins: [react()],
    server: {
      // 必须显式走 IPv4：Chromium 对 localhost 可能优先用 127.0.0.1，
      // 而 vite 默认只绑 IPv6(::1)，会导致渲染进程连不上 dev server
      host: '127.0.0.1'
    }
  }
})
