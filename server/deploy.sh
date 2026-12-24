#!/usr/bin/env bash
# 一键部署激活服务到远端服务器（root）。
# 用法: ./deploy.sh [host]          # 默认 host=47.106.72.238
# 依赖: expect（密码登录）、远端 python3、systemd
set -euo pipefail

HOST="${1:-47.106.72.238}"
USER="${DEPLOY_USER:-root}"
PASS="${DEPLOY_PASS:?请通过环境变量 DEPLOY_PASS 提供密码}"
REMOTE_DIR="/opt/activation-server"
LOCAL_DIR="$(cd "$(dirname "$0")" && pwd)"

run() {  # 远程执行命令（expect 包一层 ssh 密码登录）
  expect <<EOF
set timeout 120
spawn ssh -o StrictHostKeyChecking=no $USER@$HOST "$1"
expect {
  "*password*" { send "$PASS\r"; exp_continue }
  eof
}
EOF
}

put() {  # 上传单个文件到远端目标路径
  expect <<EOF
set timeout 60
spawn scp -o StrictHostKeyChecking=no "$LOCAL_DIR/$1" $USER@$HOST:$2
expect {
  "*password*" { send "$PASS\r"; exp_continue }
  eof
}
EOF
}

echo "==> 上传服务文件"
run "mkdir -p $REMOTE_DIR"
put main.py "$REMOTE_DIR/main.py"
put admin.html "$REMOTE_DIR/admin.html"
put claim.html "$REMOTE_DIR/claim.html"
put requirements.txt "$REMOTE_DIR/requirements.txt"
put activation-server.service "$REMOTE_DIR/activation-server.service"

echo "==> 安装依赖并启动"
run "cd $REMOTE_DIR && python3 -m venv venv \
     && ./venv/bin/pip install -q -i https://pypi.tuna.tsinghua.edu.cn/simple -r requirements.txt \
     && cp activation-server.service /etc/systemd/system/ \
     && systemctl daemon-reload && systemctl enable activation-server \
     && systemctl restart activation-server \
     && sleep 1 && systemctl is-active activation-server && curl -s localhost:14150/health"

echo "==> 部署完成。管理命令: ssh $USER@$HOST 'cd $REMOTE_DIR && ./venv/bin/python main.py <gen|list|unbind|pubkey|token>'"
