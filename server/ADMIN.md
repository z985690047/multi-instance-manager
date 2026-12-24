# 激活服务管理手册

服务地址：`http://47.106.72.238:14150`（服务器 `/opt/activation-server`，systemd 常驻）

## 管理后台

浏览器打开 <http://47.106.72.238:14150/admin>，账号密码登录。

- 初始账号：`admin` / `Admin@2026`（**请尽快修改**，见下文「改密码」）
- 登录会话 7 天有效，服务重启后需重新登录
- 页面功能：生成激活码（批量、可复制）、查看绑定状态（设备名/激活时间）、搜索、解绑

## 改密码

SSH 登录服务器后执行（账号、密码都要给）：

```bash
ssh root@47.106.72.238
cd /opt/activation-server
./venv/bin/python main.py passwd 新用户名 新密码
```

示例：

```bash
./venv/bin/python main.py passwd admin MyNewPass123
```

密码立即生效，已登录的旧会话不受影响（退出重新登录用新密码）。密码以 PBKDF2 加盐哈希存储，无法查看原密码——忘记密码时直接用 `passwd` 重置。

## 激活码 CLI 命令

```bash
cd /opt/activation-server

./venv/bin/python main.py gen [N]      # 生成 N 个激活码并打印（默认 1 个）
./venv/bin/python main.py list         # 列出激活码与绑定状态
./venv/bin/python main.py unbind 激活码  # 强制解绑（换机授权用）
./venv/bin/python main.py passwd 用户名 新密码  # 改管理后台账号密码
./venv/bin/python main.py pubkey       # 打印验签公钥（已嵌入客户端，一般不用动）
```

## 给用户发码的流程

1. 管理后台「生成激活码」或 CLI `gen N` 得到激活码（格式 `XXXX-XXXX-XXXX-XXXX`）
2. 把激活码发给用户
3. 用户在豆包多开管理器首次启动时输入激活码，即绑定他的设备，之后免激活
4. 用户换机/重装：在管理后台解绑该激活码（或 CLI `unbind`）；用户失联时后台解绑或 CLI `unbind`

> **解绑立即生效**：客户端每次启动都会联网核验绑定关系（严格在线校验），后台解绑后该设备下次启动即被拦截，需重新激活。设备断网时无法通过核验（显示「无法连接激活服务器」）。

## 服务运维

```bash
systemctl status activation-server    # 查看状态
systemctl restart activation-server   # 重启
journalctl -u activation-server -n 50  # 最近日志
```

数据文件在 `/opt/activation-server/data/`：`activations.json`（激活码与绑定）、`admin.json`（管理员凭证）、`activation_sign_key.pem`（签名私钥，**勿删**，客户端公钥与它配对）。

## 重新部署（本机执行）

```bash
cd /Users/zhaoyuehui/web/ai-project/multi-instance-manager/server
DEPLOY_PASS='服务器root密码' ./deploy.sh
```

部署会上传 `main.py` / `admin.html` / `activation-server.service` 并自动重启服务，数据与密钥不受影响。
