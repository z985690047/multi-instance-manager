#!/usr/bin/env bash
# 一键部署激活服务。
# 用法:
#   ./deploy.sh          # 阿里云 47.106.72.238:14150（root，需环境变量 DEPLOY_PASS 提供密码）
#   ./deploy.sh nas      # NAS https://nas.hnluchuan.com:18899/activation/（deeplearning + sudo，
#                        #  密码默认取 publish.sh 的 SSH_PASS，也可用 DEPLOY_PASS 覆盖）
# 依赖: expect（阿里云模式）/ sshpass（NAS 模式）、远端 python3 + systemd
# NAS 模式说明: 服务仅监听 127.0.0.1:14260，由 nginx /activation/ 反代对外（HTTPS）；
#               一次性 nginx 配置见 ADMIN.md，日常重新部署只需本脚本。
set -euo pipefail

LOCAL_DIR="$(cd "$(dirname "$0")" && pwd)"

# ---------- 阿里云模式（原逻辑） ----------
deploy_aliyun() {
  local HOST="${1:-47.106.72.238}"
  local USER="${DEPLOY_USER:-root}"
  local PASS="${DEPLOY_PASS:?请通过环境变量 DEPLOY_PASS 提供密码}"
  local REMOTE_DIR="/opt/activation-server"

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
}

# ---------- NAS 模式 ----------
deploy_nas() {
  local SSH_HOST="nas.hnluchuan.com"
  local SSH_PORT="10022"
  local SSH_USER="deeplearning"
  # 密码与 publish.sh 的 SSH_PASS 一致（个人自用工具）；可用 DEPLOY_PASS 覆盖
  local PASS="${DEPLOY_PASS:-$(grep SSH_PASS "$LOCAL_DIR/../publish.sh" | cut -d'"' -f2)}"
  local REMOTE_DIR="/home/deeplearning/activation-server"
  local UNIT="activation-server-nas.service"
  local INNER_PORT="14260"

  nssh() { sshpass -p "$PASS" ssh -p "$SSH_PORT" -o StrictHostKeyChecking=accept-new "$SSH_USER@$SSH_HOST" "$1"; }
  nscp() { sshpass -p "$PASS" scp -P "$SSH_PORT" -o StrictHostKeyChecking=accept-new "$1" "$SSH_USER@$SSH_HOST:$2"; }
  nsudo() { nssh "echo '$PASS' | sudo -S -p '' sh -c '$1'"; }

  echo "==> 上传服务文件"
  nssh "mkdir -p $REMOTE_DIR"
  local f
  for f in main.py admin.html claim.html requirements.txt "$UNIT"; do
    echo "    上传 $f"
    nscp "$LOCAL_DIR/$f" "$REMOTE_DIR/$f"
  done

  echo "==> 确保 python3.10-venv（ensurepip 需要）"
  nsudo "dpkg -s python3.10-venv >/dev/null 2>&1 || (apt-get update -qq && apt-get install -y -qq python3.10-venv)"

  echo "==> 安装依赖"
  nssh "cd $REMOTE_DIR && rm -rf venv && python3 -m venv venv \
        && ./venv/bin/pip install -q -i https://pypi.tuna.tsinghua.edu.cn/simple -r requirements.txt"

  echo "==> 安装 systemd 服务并启动（127.0.0.1:${INNER_PORT}）"
  nsudo "cp $REMOTE_DIR/$UNIT /etc/systemd/system/ \
         && systemctl daemon-reload \
         && systemctl enable activation-server-nas \
         && systemctl restart activation-server-nas"
  sleep 1
  nssh "systemctl is-active activation-server-nas && curl -s http://127.0.0.1:$INNER_PORT/health"

  echo "==> 部署完成。管理命令: ssh -p $SSH_PORT $SSH_USER@$SSH_HOST 'cd $REMOTE_DIR && ./venv/bin/python main.py <gen|list|unbind|pubkey|token>'"
}

case "${1:-aliyun}" in
  nas) deploy_nas ;;
  aliyun) deploy_aliyun "${2:-}" ;;
  *) echo "用法: ./deploy.sh [aliyun|nas]" >&2; exit 1 ;;
esac
