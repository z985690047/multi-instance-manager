#!/bin/bash
# 一键发布应用更新到 NAS 更新源（nas.hnluchuan.com:18899/updates/）
# 用法: ./publish.sh "更新说明" [--skip-build]
#   --skip-build: 跳过构建，直接使用 dist/ 里的现有产物
# 流程: 构建(dmg x2 + exe + latest.yml) → 计算 SHA512 → 生成 version.json →
#       scp 上传(安装包先行，version.json 最后原子切换) → 外网验证
set -euo pipefail

NOTES="${1:-}"
if [ -z "$NOTES" ]; then
  echo '用法: ./publish.sh "更新说明" [--skip-build]'
  exit 1
fi
SKIP_BUILD=false
[ "${2:-}" = "--skip-build" ] && SKIP_BUILD=true

BASE_URL="https://nas.hnluchuan.com:18899/updates"
SSH_PORT="10022"
SSH_HOST="nas.hnluchuan.com"
SSH_USER="deeplearning"
SSH_PASS="Hnluchuan@x86" # 个人自用工具；如已配置免密登录可删掉此行并去掉下方 sshpass
REMOTE_DIR="/home/deeplearning/doubao-updates"

VER=$(node -p "require('./package.json').version")
DMG_ARM="dist/doubao-multi-manager-${VER}-arm64.dmg"
DMG_X64="dist/doubao-multi-manager-${VER}-x64.dmg"
EXE="dist/doubao-multi-manager-${VER}-x64.exe"
LATEST_YML="dist/latest.yml"

if [ "$SKIP_BUILD" = false ]; then
  echo "==> 构建 v${VER}（mac dmg x2 + win exe）"
  # npmmirror 镜像加速 electron 二进制下载；--publish never 防止 CI 环境变量误触发上传
  export ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
  npx electron-vite build
  npx electron-builder --mac --win --config electron-builder.config.js --publish never
else
  echo "==> 跳过构建，使用 dist/ 现有产物"
fi

for f in "$DMG_ARM" "$DMG_X64" "$EXE" "$LATEST_YML"; do
  [ -f "$f" ] || { echo "缺少产物 $f（先完整构建）"; exit 1; }
done

# SHA512（base64，与 electron-updater latest.yml 格式一致）
sha512() { openssl dgst -sha512 -binary "$1" | base64; }
EXE_SHA=$(sha512 "$EXE")
ARM_SHA=$(sha512 "$DMG_ARM")
X64_SHA=$(sha512 "$DMG_X64")
EXE_SIZE=$(stat -f%z "$EXE")
ARM_SIZE=$(stat -f%z "$DMG_ARM")
X64_SIZE=$(stat -f%z "$DMG_X64")

echo "==> 生成 version.json"
python3 - "$VER" "$NOTES" "$BASE_URL" \
  "$EXE_SHA" "$EXE_SIZE" "$ARM_SHA" "$ARM_SIZE" "$X64_SHA" "$X64_SIZE" > dist/version.json <<'PY'
import datetime
import json
import sys

ver, notes, base, exe_sha, exe_size, arm_sha, arm_size, x64_sha, x64_size = sys.argv[1:10]
manifest = {
    "version": ver,
    "notes": notes,
    "pub_date": datetime.date.today().isoformat(),
    "win": {"url": f"{base}/doubao-multi-manager-{ver}-x64.exe", "sha512": exe_sha, "size": int(exe_size)},
    "mac-arm64": {"url": f"{base}/doubao-multi-manager-{ver}-arm64.dmg", "sha512": arm_sha, "size": int(arm_size)},
    "mac-x64": {"url": f"{base}/doubao-multi-manager-{ver}-x64.dmg", "sha512": x64_sha, "size": int(x64_size)},
}
print(json.dumps(manifest, ensure_ascii=False, indent=2))
PY
cat dist/version.json

SSH_OPTS=(-p "$SSH_PORT" -o StrictHostKeyChecking=accept-new)
SCP_OPTS=(-P "$SSH_PORT" -o StrictHostKeyChecking=accept-new) # scp 端口必须大写 -P
echo "==> 上传到 ${REMOTE_DIR}"
sshpass -p "$SSH_PASS" ssh "${SSH_OPTS[@]}" "$SSH_USER@$SSH_HOST" "mkdir -p $REMOTE_DIR"
for f in "$DMG_ARM" "$DMG_X64" "$EXE" "$LATEST_YML"; do
  echo "    上传 $(basename "$f")"
  sshpass -p "$SSH_PASS" scp "${SCP_OPTS[@]}" "$f" "$SSH_USER@$SSH_HOST:$REMOTE_DIR/"
done
# version.json 最后上传：检查接口以它为准，最后替换实现原子切换
sshpass -p "$SSH_PASS" scp "${SCP_OPTS[@]}" dist/version.json "$SSH_USER@$SSH_HOST:$REMOTE_DIR/"

echo "==> 外网验证"
sleep 1
curl -fsS "$BASE_URL/version.json" > /dev/null && echo "    version.json ✓"
curl -fsSI "$BASE_URL/latest.yml" | head -1
curl -fsSI "$BASE_URL/$(basename "$EXE")" | head -1
echo "==> 发布完成 v${VER}"
