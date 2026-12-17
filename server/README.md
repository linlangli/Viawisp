# Viawisp 服务架构

Agent 通过本机 MCP 调用管理工具。用户的服务器承载数据、定时任务和固定下载地址。客户端没有预置服务器，也没有通用远程命令工具。

## 新实例

`agent/servers.mjs` 只传输白名单内的运行文件，SSH 执行随包分发的 `compose/manage.py`。默认使用服务器登录用户的 `~/.local/share/viawisp`，项目名为 viawisp，每个 Docker 主机支持一个托管实例。首次部署由 ssh_inspect 和 server_plan 先检查目标，必要时引导专用密钥配对。server_prepare 可在全新的 Debian/Ubuntu 主机安装 Python 3 和 Docker 官方软件源、Engine 及 Compose。主机需要能访问镜像源、Debian 软件源、PyPI 和 GitHub Release。

| 组件 | 职责 |
|---|---|
| gateway | Caddy 管理 HTTPS，转发至内部 API，关闭请求日志 |
| api | Web 入口提供兼容的 GET/HEAD 下载地址，所有 v2 API 需要凭证 |
| worker | 从 SQLite 领取任务，运行 Ruby 引擎及校验过摘要的 Mihomo 内核，提交前复查输入 |
| scheduler | 每分钟检查到期策略，按绑定加入更新队列，interval_hours 为 0 时关闭 |
| state / tls | 持久化 SQLite 和 Caddy 证书数据 |

使用内置网关时只公开 80 和 443。首次部署在主机生成私有 service.env。连接时通过 SSH 取得凭证，在 HTTPS 实例标识匹配后才向目标验证管理权限。快照存放在 snapshots，包含敏感数据。快照与 service.env 均需妥善保管，同机快照无法覆盖主机丢失场景。升级前自动备份，启动失败尝试回到原版本。恢复期间短暂停服，拒绝跨密钥恢复或改变 ID 与令牌集合。

## 公网地址与验证

- 无域名时，提供稳定公网 IPv4。内置 Caddy 使用 Caddyfile.ip，显式指定 Let’s Encrypt 的 shortlived ACME 配置及无 SNI 客户端使用的默认证书。证书生命周期短，需要持续运行网关并保留 tls 卷。参阅 [Let’s Encrypt 的 IP 证书说明](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability)。
- server_verify 对比从 SSH 取得的实例标识和公开 HTTPS 标识，并检查运行组件、证书到期日及未认证管理请求返回 401。server_connect 在传递管理凭证之前执行相同的 HTTPS 校验。server_repair 仅尝试启动托管项目，不能修复错误的公网 DNS 或安全组。
- server_add_domain 可为内置 IP 实例增加一个域名。域名的全部地址必须指向该 IP。先热加载新配置，保留 IP 的短期证书策略和数据卷。仍需验证公网证书和两个入口。
- SSH 的 sudo 模式使用 sudo -n -H，数据属于目标主机 root。部署、维护和升级须保持一致的身份。配对和凭证均保留在本机。使用 [Ubuntu](https://docs.docker.com/engine/install/ubuntu/) 或 [Debian](https://docs.docker.com/engine/install/debian/) 的 Docker 官方 APT 源，不运行远程安装脚本。

## 已有反向代理

新部署时 server_inspect 和 server_deploy 设 proxy=external。Docker 仅将 API 映射到 127.0.0.1:8765 与 127.0.0.1:8766，不启动 Caddy。外部网关负责 TLS，保留请求 URI 和 Authorization，禁用包含订阅地址的访问日志与缓存。沿用原反代时无需改写文件。新建代理可将 /api/v2/ 转到 8766，/subscriptions/ 和 /.well-known/viawisp 转到 8765。升级和恢复沿用 service.env 保存的代理模式。

如需新建域名站点，proxy_configure 只在新 external 实例生效。支持标准 Nginx conf.d 及已导入 conf.d/*.caddy 的 Caddy。仅添加专用文件，遇到同名站点会拒绝。校验或重载失败会尝试撤回新增文件。Nginx 支持已有 Let’s Encrypt 证书，或经同意使用已安装且启用续期定时器的 Certbot 通过 webroot 申请。复杂 TLS 分流、共享 IP 证书与其他布局由 Agent 引导配置。

## 旧实例

保留原 systemd、Nginx、v1 下载服务、v2 管理服务、定时器及其环境变量。无需更换 DNS、重建数据库或重新生成令牌。原服务可继续通过既有 API 操作。新版的订阅改名、暂停和删除等 v2 接口需要对应服务端代码。如需切换到 Compose，使用 server_migrate。普通 server_deploy 会拒绝覆盖旧实例。

### 迁移范围与回退

- 仅支持原主机的标准 systemd v2 布局。预检检查 /etc/nginx/sites-enabled/ 下同域名站点、两个旧上游、/etc/viawisp-subscriptions/ 的凭证文件、/var/lib/viawisp-subscriptions/subscriptions.sqlite3 及旧服务状态。兼容更名前的目录和服务名，检测到两套安装时停止迁移。服务与定时器须停用、无排队或运行中的任务。自定义路径或纯 v1 数据库需要单独规划。
- 镜像构建完成后再次检查旧服务。使用 SQLite backup 复制数据库到新实例目录 legacy.sqlite3，在服务器内复制经过格式校验的凭证。镜像构建上下文不包含这些文件。导入新卷前校验数据库完整性、数据密钥和来源解密能力，拒绝覆盖已有数据库。启动前校验 ID 与令牌集合。所有备份均含敏感信息。
- 不改 Nginx，不启动旧单元。新调度器继承原计划，已到期的任务可能立即运行。连接时先验证 HTTPS 实例标识，再验证管理权限。检查原绑定、历史和下载结果后才算完成。
- 若需退回，先停止新项目并保留数据卷，确认 8765 和 8766 已释放。对照新旧数据，迁移后产生的变更不会自动写回旧库。经用户确认后恢复旧服务与定时器。不要并行运行两套调度器。

`subscriptions.py` 维护原有数据库和下载协议。配置发布只更新 profile、updated_at 和摘要，保留 id、token。历史最多 20 版。来源密钥、缓存和历史使用数据密钥加密，当前发布配置及下载令牌仍在数据库中，应按凭证保护整个数据卷。

## 验证

`test/control_test.py` 使用隔离的旧数据库与本机下载服务，覆盖绑定、更新、失败保护、回滚、定时更新、快照恢复与同路径下载。`python3 test/compose_test.py` 需要本地 Docker，使用临时项目和本机随机端口验证网关、备份、恢复和升级，不连接生产服务器。

使用安装了 server/requirements.txt 的 Python 运行 test/proxy_migration.py，可验证旧数据库导入、回环端口、历史与绑定。测试使用临时 Docker 项目和模拟的 systemd 状态，不接触现有实例。
