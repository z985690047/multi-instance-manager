# 发版服务器（NAS）连接与运维指南

应用更新源托管在 NAS 上，通过 HTTPS 对外提供更新清单与安装包下载。

## 1. 服务器信息

| 项 | 值 |
|---|---|
| 主机 | `nas.hnluchuan.com`（公网 IP 175.10.223.215） |
| SSH 端口 | `10022` |
| SSH 用户 | `deeplearning` |
| 系统 | Ubuntu 22.04 LTS，磁盘 446G |
| HTTPS 证书 | ZeroSSL，2027-03-02 到期（受系统信任，客户端 net.fetch 无需跳过校验） |

⚠️ SSH 密码与 `publish.sh` 中的 `SSH_PASS` 一致；密码属敏感信息，不要提交到公开仓库。

## 2. 连接方式

```bash
# 交互式登录
ssh -p 10022 deeplearning@nas.hnluchuan.com

# 免交互（脚本用）
sshpass -p "$(grep SSH_PASS publish.sh | cut -d'"' -f2)" \
  ssh -p 10022 deeplearning@nas.hnluchuan.com '<命令>'

# 上传文件
sshpass -p '<密码>' scp -P 10022 <本地文件> deeplearning@nas.hnluchuan.com:/home/deeplearning/doubao-updates/
```

> 注意：scp 端口参数是**大写 `-P`**；小写 `-p` 是 preserve 属性，会把端口号误当本地文件名。

## 3. 更新源目录

路径：`/home/deeplearning/doubao-updates/`

```
version.json                              # 客户端检查正源（809B）
latest.yml                                # electron-updater Windows 元数据
doubao-multi-manager-0.2.0-arm64.dmg      # mac Apple Silicon
doubao-multi-manager-0.2.0-x64.dmg        # mac Intel
doubao-multi-manager-0.2.0-x64.exe        # Windows NSIS
```

对外 URL：`https://nas.hnluchuan.com:18899/updates/<文件名>`

同一版本号重复发布会覆盖同名文件；发布顺序必须「安装包先行、version.json 最后」（publish.sh 已保证）。

## 4. nginx 配置

- 站点配置：`/etc/nginx/conf.d/ai_video_workbench.conf`（18899 HTTPS 站点，原本服务于其他应用，更新源以 `location /updates/` 挂载，互不影响）
- 修改前的原配置备份：`/tmp/aaw.conf.bak`（服务器重启后 /tmp 会清空，如需长期备份建议拷贝到家目录）

相关片段：

```nginx
# 豆包多开管理器应用更新分发（publish.sh 维护）
location /updates/ {
    alias /home/deeplearning/doubao-updates/;
    add_header Cache-Control "no-store";
}
```

改配置后必须测试并重载（需 sudo，密码同 SSH 密码）：

```bash
echo '<密码>' | sudo -S nginx -t
echo '<密码>' | sudo -S systemctl reload nginx
```

## 5. 常用运维操作

```bash
# 查看更新源文件与磁盘占用
ls -lh /home/deeplearning/doubao-updates/
df -h /

# 查看当前线上清单
cat /home/deeplearning/doubao-updates/version.json

# 外网快速验证（本机执行）
curl -s https://nas.hnluchuan.com:18899/updates/version.json | head
curl -sI https://nas.hnluchuan.com:18899/updates/latest.yml | head -1

# 清理旧版本安装包（磁盘紧张时；每个包约 230MB）
# 只删安装包不动 version.json / latest.yml（旧版本客户端无法再下载旧包，
# 但更新逻辑只依赖清单里当前版本对应的文件）
rm /home/deeplearning/doubao-updates/doubao-multi-manager-0.1.0-*.dmg
```

## 6. 服务器分工（不要混淆）

| 服务 | 部署位置 | 说明 |
|---|---|---|
| **应用更新源** | NAS `https://nas.hnluchuan.com:18899/updates/` | 本文档所述机器，仅存安装包与清单 |
| **激活码服务** | NAS `https://nas.hnluchuan.com:18899/activation/`（2026-12-25 起） | 激活码领取/激活/启动核验，nginx `/activation/` 反代到本机 `127.0.0.1:14260`（systemd 单元 `activation-server-nas.service`，数据在 `/home/deeplearning/activation-server/data/`）；管理后台与 claim 页面也在这里，运维手册见 `server/ADMIN.md` |
| **激活码服务（旧）** | 阿里云 `http://47.106.72.238:14150/` | 过渡期保留，服务存量 0.2.0 客户端（内置旧地址）；最终切换流程见 ADMIN.md「最终切换」 |

⚠️ NAS 的 14150 端口恰好也有一个 python 进程在监听，但**不是激活服务**（激活服务走 18899 站点 `/activation/` 前缀，内部端口 14260）。排查激活问题时不要弄混端口。

NAS 同机其他业务（不要动）：
- `14152` / `14190` / `5001` 等：NAS 上的其他 python 服务
- 18899 站点的 `location /` 代理 8129（ai_video_workbench）

更新源仅占用 `/updates/` 前缀，出问题时先 `nginx -t` 确认语法，再确认是否误改了其他 location。

## 7. 老服务器（阿里云，激活服务过渡期）

激活服务原部署机器，2026-12-25 已迁至 NAS（见上表）。过渡期继续运行，服务存量 0.2.0 客户端（内置旧地址）；发新版让用户完成升级、并按 `server/ADMIN.md`「最终切换」并库后即可关停释放。

| 项 | 值 |
|---|---|
| 主机 | `47.106.72.238` |
| SSH | `root@47.106.72.238`（默认 22 端口，密码登录） |
| 密码 | `J#ZnFEBLPL5L9Jh=*sLz@EnCU%aGMKpQ` |
| 服务 | systemd 单元 `activation-server`，监听 `0.0.0.0:14150`（HTTP） |
| 目录 | 服务 `/opt/activation-server`，数据 `/opt/activation-server/data/`（activations.json + 签名私钥等） |

```bash
# 交互式登录
ssh root@47.106.72.238

# 服务运维
systemctl status activation-server
journalctl -u activation-server -n 50

# 如需给老服务器同步部署修复（本机执行，密码属敏感信息，不要提交到公开仓库）
cd server && DEPLOY_PASS='J#ZnFEBLPL5L9Jh=*sLz@EnCU%aGMKpQ' ./deploy.sh

# 最终切换：关停老服务（并库完成后）
ssh root@47.106.72.238 'systemctl disable --now activation-server'
```
