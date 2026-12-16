# 订阅发布服务

生产域名为 `mihomo.offerpilot.life`。域名的 A 记录指向分发服务器。服务使用 Python 3 标准库，只监听服务器本机的 `127.0.0.1:8765`，由 HTTPS 反向代理对外提供访问。

下列命令只用于全新部署。已有实例请保留原有密钥。使用 GitHub Actions 时，按[自动部署](#github-actions-自动部署)配置 production 环境。手工部署时将管理密钥存入私有的 admin.env，变量名为 `PILOT_SUBSCRIPTION_ADMIN_KEY`。客户端用户在自己的终端运行 `mihomo-pilot setup` 输入密钥。

```sh
python3 -c 'import secrets; print(secrets.token_urlsafe(32))'
```

以专用低权限账号运行以下命令，并让系统服务管理器在重启后自动启动。该账号需要对数据目录有读写权限。

```sh
python3 /opt/mihomo-pilot/server/subscriptions.py --data-dir /var/lib/mihomo-pilot
```

使用 Caddy 时，可为该域名单独配置站点。请保持这个站点的访问日志关闭，订阅路径含有下载令牌。

```caddy
mihomo.offerpilot.life {
    reverse_proxy 127.0.0.1:8765
}
```

发布的 YAML、地址和下载令牌保存在数据目录的 SQLite 数据库。把数据库备份视为凭据。更换服务端管理密钥后更新 CLI 中的密钥即可，已发布的下载链接继续有效。删除地址只撤销该链接后续的下载权限。

部署完成后，在管理员终端运行 `mihomo-pilot auth login admin`，自建服务加 `--server https://sub.example.com`。然后生成一个地址，从客户端导入并验证下载和刷新。

## 生产部署

`mihomo.offerpilot.life` 的公网 443 由 Nginx stream 做 SNI 分流。在 `map $ssl_preread_server_name $backend` 中添加 `mihomo.offerpilot.life 127.0.0.1:8453;`；独立站点配置见 `deploy/mihomo.offerpilot.life.conf`。它在 80 端口提供 ACME webroot，并把其他 HTTP 请求重定向到 HTTPS。证书由 Certbot 续期，部署钩子热加载 Nginx。

systemd 单元见 `deploy/mihomo-pilot-subscriptions.service`。后端监听回环 8765，管理密钥在 `/etc/mihomo-pilot-subscriptions/admin.env`，数据库由 StateDirectory 管理。更新后端后重启此单元；保留密钥和数据库即可继续使用已有链接。

## v2 管理与后台构建

保留原 v1 服务、原数据库和原来的下载路径。Nginx 仅把 `/api/v2/` 转给 127.0.0.1:8766。FastAPI 管理来源、策略和任务，单个 Python Worker 调用 Ruby 引擎与 Linux Mihomo。systemd 每分钟检查到期策略。每个链接各自发布和回滚，批量操作允许部分成功。预演只返回统计与首选节点，不更改下载内容。

### 部署前检查

1. 确认 v1 服务实际使用的数据库、服务账号和域名。仓库单元默认使用 `/var/lib/mihomo-pilot-subscriptions/subscriptions.sqlite3`，手动安装的路径可能不同。用 SQLite 在线备份功能备份数据库并校验备份，另行备份 Nginx 配置和密钥。备份含完整节点及下载凭据。
2. v2 首次启动会在同一数据库内创建附加表及触发器。数据库文件缺失时拒绝启动。三个新增 systemd 单元沿用 v1 的动态用户名和 StateDirectory。若原服务不是这个账号，需将用户与路径一起调整。先在隔离副本验证，避免生成第二个空库。
3. 使用下文的 GitHub Actions 部署时，由脚本创建版本目录和虚拟环境。手工安装时将代码放入独立版本目录，并让 `/opt/mihomo-pilot/current` 软链接指向该目录。保留原 v1 服务的安装目录。使用 Python 3.11+、Ruby 3、系统 curl、CA 证书和可执行的 Linux Mihomo。部署脚本优先使用 `/opt/mihomo-pilot/runtime/bin/python3`，不存在时使用系统 python3。安装依赖的示例命令如下。

```sh
cd /opt/mihomo-pilot/current
python3 -m venv .venv
.venv/bin/pip install -r server/requirements.txt
/usr/local/bin/mihomo -v
```

4. 保留原 `admin.env`。手工部署时在同一私有目录创建权限 0600 的 `control.env`。自动部署由下文的环境文件助手写入。设置 `PILOT_DATA_KEY` 为一次性生成的 Fernet 密钥，`PILOT_OPERATOR_KEY` 为独立的 43 字符操作密钥。可选 `MIHOMO_CORE` 和 `PROXYCHECK_API_KEY`。安全保存数据密钥，重建会导致来源和历史版本无法解密。下列命令仅在私密终端生成密钥，不写入现有配置。

```sh
.venv/bin/python -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'
.venv/bin/python -c 'import secrets; print(secrets.token_urlsafe(32))'
```

5. 安装 `deploy/mihomo-pilot-control.service`、`mihomo-pilot-worker.service`、`mihomo-pilot-schedule.service` 及同名 timer。重读 systemd 配置，保持 timer 关闭。首次部署由 Actions 启动 control 和 worker，手工部署则自行启动。把示例 Nginx 的 v2 location 合并到现有 HTTPS 站点，保留原下载、证书及 SNI 路由。通过 `nginx -t` 后重载。用 `mihomo-pilot doctor` 检查 API，另用 systemd 检查 Worker 状态。doctor 不代表实际节点可用。

v2 日常菜单需要配置 `PILOT_OPERATOR_KEY`。在用户的 Mac 上执行 `mihomo-pilot setup`，按提示输入操作密钥，客户端会将其保存在钥匙串。操作密钥允许查看此实例内全部链接、下载、查询任务及提交更新。管理密钥还可修改来源、策略、绑定和版本。管理服务面向可信管理员，机场来源和规则集会由服务端访问，应在隔离环境限制内网及云元数据访问。来源 URL、按来源地址隔离的节点缓存、历史版本与共享 proxycheck 缓存使用 Fernet 加密。兼容 v1 所需的当前 YAML、Token 及策略本身仍保存在 SQLite，须保护数据库和磁盘。不要在策略里写管理密钥。

### 保留链接的迁移顺序

```sh
mihomo-pilot subscription list --json
mihomo-pilot profile migrate default --dry-run
mihomo-pilot profile migrate default
mihomo-pilot profile preview default --wait
mihomo-pilot subscription bind EXISTING_ID --profile default
mihomo-pilot subscription update EXISTING_ID --wait
mihomo-pilot history list EXISTING_ID
```

- 示例的 default 为本地默认配置。其他配置用本地 profiles 目录下的 ID。先确认链接对应的实际配置，保留原有订阅 ID，切勿通过 create、rotate 或删除再新建来迁移。
- dry-run 只检查本地输入。导入会上传 HTTPS 来源、分组、域名与可发布规则集，禁止覆盖已有配置，默认关闭调度。预演使用服务器网络重新检测，特别留意机场来源限制、延迟及候选数量。将预演与旧版导出对比后再决定是否绑定。
- bind 仅切换发布归属，保留 ID、令牌、暂停状态和 YAML。绑定期间旧发布者批量刷新会跳过该链接，数据库触发器阻止旧接口覆盖其内容。原 v1 管理接口仍有删除和轮换权限，妥善保管管理员密钥。
- 更新时必须有可用节点、来源齐全且通过内核校验。部分来源拉取失败时会重新检测该地址上次成功保存的节点。全部来源离线时不发布。默认少于上一版节点数的 50% 时拒绝发布。候选检查与旧版本保存、内容替换在同一 SQLite 写事务内执行。每条链接保留最近 20 个历史版本。
- 首次更新后用同一个原地址确认下载。通过 `profile get` 取得完整配置，设置 interval_hours 为 6，通过 `profile validate` 与 `profile apply` 保存后，再启用 schedule.timer。设置为 0 可关闭定时更新。服务器只更新下载内容，设备按各自刷新周期生效。

### 恢复

用 `mihomo-pilot rollback EXISTING_ID --version N` 恢复指定版本并取消该链接排队或运行中的旧任务。后续定时更新仍按当前策略运行。需要退回 v1 时，先停 timer，按需回滚，再执行 `mihomo-pilot subscription unbind EXISTING_ID` 恢复原发布者，核对原链接后停用 v2。仅停止 v2 进程不会解除已绑定的写保护。

本地验证使用独立临时库，在虚拟环境中额外安装 httpx 后运行 `MIHOMO_CORE=/path/to/mihomo .venv/bin/python test/control_test.py`。该测试使用模拟来源和信誉接口，不依赖生产订阅。

## GitHub Actions 自动部署

推送 main 后，`.github/workflows/deploy.yml` 调用共用测试。通过后在 production 环境串行部署该次提交。如果 main 已前进则跳过旧提交。PR 只跑测试，v 开头的版本标签继续走 npm 发布流程。工作流不提交本机文件，不轮换令牌，不绑定订阅，不开启定时器，不修改 Nginx。为让 v1 和 v2 加载同一把管理密钥，部署时会重启下载服务、控制服务和 Worker。

在仓库 Settings → Environments → production 中限制部署分支为 main，并填写以下 Secrets。未配置必填项时部署会报告缺失项。无需在仓库中存放密钥文件。

| Secret | 内容 |
| --- | --- |
| DEPLOY_HOST | SSH 主机名或 IP，不带协议和端口 |
| DEPLOY_USER | 已有 Linux 部署账号 |
| DEPLOY_PORT | SSH 端口，默认 22 |
| DEPLOY_SSH_KEY | 此账号可用的非交互 SSH 私钥，保留多行格式 |
| DEPLOY_KNOWN_HOSTS | 经服务器管理员核验的完整 known_hosts 记录。非 22 端口使用 `[主机]:端口` 格式 |
| PILOT_SUBSCRIPTION_ADMIN_KEY | 必填，现有管理密钥，43 位 URL 安全字符 |
| PILOT_OPERATOR_KEY | 必填，独立的 43 位操作密钥，不能与管理密钥相同 |
| PILOT_DATA_KEY | 必填，现有 Fernet 密钥，32 字节经 URL 安全 Base64 编码，保留末尾的等号 |
| PROXYCHECK_API_KEY | 可选，只接受字母、数字、下划线、点和短横线。为空时保留已有设置 |

**迁移已有生产环境时，必须填入原来的 PILOT_DATA_KEY。** 更换数据密钥会导致历史版本和来源无法解密。助手会拒绝覆盖不一致的值。手动保存受保护的离线备份，切勿把这些值写入仓库。分发给用户的只有相应角色的 API 密钥。不要将 GitHub 访问令牌、部署私钥、数据密钥或信誉服务密钥交给客户端。

### 服务器一次性准备

完成上文的备份、v1 服务和 v2 systemd 单元安装。部署账号应能写 `/opt/mihomo-pilot`，服务账号应能进入该目录。安装 Python 3.11+、venv、Ruby、curl、flock、tar、Mihomo 和 CA 证书。在受信任的服务器管理终端，从已审核的源码安装固定路径助手。确保部署账号不能改写助手或其父目录。

```sh
sudo install -d -o root -g root -m 0700 /etc/mihomo-pilot-subscriptions
sudo install -o root -g root -m 0755 server/deploy/environment.py /usr/local/sbin/mihomo-pilot-env
```

部署账号需能查询单元状态，并通过 sudo 非交互执行下列精确命令。不要授予通用 shell、Python 或任意文件写权限。

```sh
/usr/local/sbin/mihomo-pilot-env apply
/usr/local/sbin/mihomo-pilot-env rollback
/usr/local/sbin/mihomo-pilot-env commit
systemctl restart mihomo-pilot-subscriptions.service mihomo-pilot-control.service mihomo-pilot-worker.service
systemctl restart mihomo-pilot-subscriptions.service
systemctl stop mihomo-pilot-control.service mihomo-pilot-worker.service
```

### 部署与恢复

工作流检查必填 Secrets，再通过部署 SSH 连接传输配置和已测试的代码。配置通过标准输入传递，与代码包分开。临时目录在退出时清理。助手仅接受上表四项应用配置，保留 MIHOMO_CORE 等本机设置，以 0600 权限分别写入 admin.env 和 control.env。密钥不会写入 release、客户端或 npm 包。

部署切换 current 后检查服务状态、匿名请求的 401、v1 和 v2 的管理权限、操作密钥的健康检查及其访问管理端点时的 403。通过后提交配置。失败时恢复原环境文件和旧版本，数据库不随版本回滚。若主机断电等异常留下 `.pilot-previous`，后续写入会停止。管理员应先核对 current 和服务状态，再执行助手 rollback 恢复配置并重启服务，或在确认本次部署健康后执行 commit。不要在日志中打印备份内容。

轮换 API 密钥时更新对应 production Secret，下一次 main 部署后通知用户在本机重新运行 `mihomo-pilot setup`。已发布的下载令牌独立于 API 密钥。
