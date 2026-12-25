# 构建与发版指南

应用在线更新（方案 B）：启动 30 秒后首查 + 每 6 小时定时检查 `version.json`，发现新版本右下角提示。Windows 静默自动安装；macOS 下载 dmg 后手动拖拽安装（ad-hoc 签名不支持自动替换）。

## 1. 环境要求

- Node.js ≥ 22、npm
- macOS 本机即可完成双平台构建（electron-builder 自带 NSIS 跨平台打包，无需 Windows）
- 构建时需访问网络下载 electron 二进制，已配置 npmmirror 镜像加速

## 2. 日常构建

```bash
# 开发调试
npm run dev

# 仅构建产物（不打包安装包）
npx electron-vite build

# 完整打包（mac dmg x2 + win exe + latest.yml）
# 注意：需要非沙箱终端（dmg 构建要写 /Volumes 卷图标）
export ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
npx electron-vite build
npx electron-builder --mac --win --config electron-builder.config.js --publish never
```

### 关于 npmmirror 镜像

镜像只影响 **electron 二进制 zip 的首次下载**（每平台约 100MB），下载后缓存在
`~/Library/Caches/electron/`，后续构建直接命中缓存，加不加镜像都一样。

| 场景 | 是否需要镜像 |
|---|---|
| 本机日常构建（三个平台的 zip 已缓存） | ❌ 不需要 |
| 升级 electron 版本号后首次构建 | ✅ 需要（新版本 zip 要重新下载） |
| 缓存损坏或被删除后重新构建 | ✅ 需要 |
| 新电脑第一次配环境 | ✅ 需要 |
| GitHub Actions CI | ❌ 不需要（GitHub 网络直连最快，且 runner 环境干净，镜像反而不稳） |

GitHub 直连下载的实测风险：win32 zip 直连耗时 25 分钟且中途重试 4 次，最终解压损坏（报
`ENOENT ... rename electron.exe`）；镜像 1 分钟下完。所以涉及「会触发下载」的场景统一用镜像。

当前本机已缓存齐全（darwin-arm64 / darwin-x64 / win32-x64），日常构建无需任何额外设置。
检查缓存是否齐全：

```bash
ls -lh ~/Library/Caches/electron/
# 需要齐 3 个：electron-v33.4.11-darwin-arm64.zip、darwin-x64.zip、win32-x64.zip
```

缓存损坏的特征与处理（见第 5 节「不要手动直传」上方的说明）：先删对应 zip，再带镜像重新构建。

产物输出在 `dist/`：

| 文件 | 说明 |
|---|---|
| `doubao-multi-manager-{ver}-arm64.dmg` | mac Apple Silicon |
| `doubao-multi-manager-{ver}-x64.dmg` | mac Intel |
| `doubao-multi-manager-{ver}-x64.exe` | Windows NSIS 安装包（per-user） |
| `latest.yml` | electron-updater（Windows）元数据，含 SHA512 |
| `latest-mac.yml` | electron-builder 自动生成，mac 端暂不使用 |

## 3. 发版流程（标准操作）

1. **改版本号**：修改 [package.json](../package.json) 的 `version`（如 `0.2.0` → `0.2.1`），只支持 `x.y.z` 数字版本
2. **一键发布**（终端需非沙箱环境）：

```bash
./publish.sh "本次更新说明"
```

3. 脚本自动完成：构建 → 计算各平台 SHA512（base64）→ 生成 `version.json` → scp 上传安装包 → 最后原子替换 `version.json` → 外网 curl 验证

跳过构建直接上传已有产物（重试/续传场景）：

```bash
./publish.sh "更新说明" --skip-build
```

4. **验证发布结果**：

```bash
# 更新清单（客户端检查正源）
curl https://nas.hnluchuan.com:18899/updates/version.json

# Windows 元数据
curl https://nas.hnluchuan.com:18899/updates/latest.yml
```

发布后存量用户在启动 30 秒内 / 每 6 小时 / 手动检查时收到更新提示。

## 4. version.json 结构

```json
{
  "version": "0.2.1",
  "notes": "更新说明（显示在提示卡片）",
  "pub_date": "2026-12-25",
  "win":      { "url": "…x64.exe", "sha512": "base64", "size": 225811023 },
  "mac-arm64":{ "url": "…arm64.dmg", "sha512": "base64", "size": 242327955 },
  "mac-x64":  { "url": "…x64.dmg", "sha512": "base64", "size": 249212615 }
}
```

- 客户端按 `process.platform/arch` 取对应键：Windows 取 `win`，mac 取 `mac-arm64` / `mac-x64`
- `sha512` 为 base64 格式（与 electron-updater latest.yml 一致），mac 下载完成后校验，不匹配即报错并删除 `.part` 文件

## 5. 注意事项

- **签名状态**：mac 为 ad-hoc 签名、Windows 无签名证书。用户首次安装/更新时 SmartScreen/Gatekeeper 会警告，属预期行为
- **电子缓存损坏**：Windows 构建报 `ENOENT ... rename electron.exe` 时，先删损坏缓存再构建：
  ```bash
  rm -f ~/Library/Caches/electron/electron-v*-win32-x64.zip
  ```
- **不要手动直传 version.json**：必须保证安装包已就位后再更新清单（publish.sh 已按此顺序执行）
- **回滚版本**：`version.json` 的 `version` 改回旧版本无效——客户端 `cmpVersion` 只认「远端 > 本地」；回滚需上传旧安装包并将 `version` 设为比目标客户端更新的新版本号
- electron-builder 在检测到 `CI` 环境变量时可能尝试 publish，脚本内已固定 `--publish never`，手动构建也建议带上

## 6. 故障排查

客户端日志：`~/Library/Application Support/doubao-multi-manager/update-debug.log`（或 Windows `%APPDATA%/doubao-multi-manager/`），记录每次检查结果、下载进度与失败原因。

| 现象 | 排查点 |
|---|---|
| 检查超时 | 服务器 18899 端口连通性（见[服务器文档](./server.md)） |
| Windows 下载报错 | `latest.yml` 是否与 exe 同版本；generic URL 是否可达 |
| mac SHA512 校验失败 | 重新 `publish.sh --skip-build`（服务器文件可能与本地不一致） |
| 提示不出现 | 确认打包版（dev 模式检查不可用）；看 update-debug.log 中 `check:` 行的版本比对结果 |
