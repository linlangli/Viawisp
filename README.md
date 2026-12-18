# Viawisp

通过 Codex 或 Claude Code 管理自托管的 Mihomo 订阅。服务器定时拉取多个机场的节点，检测连通性，按策略分组并更新固定订阅链接。即使电脑休眠或 Agent 关闭，服务器也会继续更新。

当前支持 Mihomo YAML。客户端支持 macOS 和 Linux，需要 Node.js 20+、npm、Ruby 2.6+ 和至少一个支持的 Agent CLI。

## 安装

```sh
npm install -g viawisp
viawisp setup
```

在安装向导中用空格勾选 Agent，回车确认。向导会注册 MCP 和 Skill，自动跳过已接入的 Agent，并检查本机已有的服务连接。

换设备时，默认选择「连接已有服务」。重启 Agent 后告诉它「帮我连接已有的 https://sub.example.com，复用订阅和定时计划」，把示例地址换成你的服务根地址。新设备需要通过已授权的 SSH 主机或本机私有接入文件验证身份。已有连接检查失败时，先让 Agent 恢复原连接。

首次使用可选「部署新服务」，也可选「稍后配置」。向导提供下一步对话指引，实际连接或部署由 Agent 在核对目标后执行。

从源码安装时，在仓库根目录运行 `bash install.sh`。两种方式任选其一。

## 从这里开始

| 想做什么 | 可以对 Agent 说 |
|---|---|
| 只有 IP 和密码 | 我有一台全新的 Ubuntu 服务器，没有域名。帮我配置 SSH 并用公网 IP 部署 Viawisp。 |
| 首次部署 | 帮我检查 SSH 别名 home 对应的服务器，计划用 sub.example.com 部署 Viawisp。 |
| 已有服务 | 帮我连接原来的订阅服务，保留所有链接和自动更新。 |
| 配置订阅 | 添加我的两个机场，过滤流量和到期提示，创建日常和 AI 分组，每 6 小时更新。 |
| 调整策略 | 把「日常」订阅的 AI 节点改为日本优先，先预演，确认后更新。 |
| 日常维护 | 帮我检查上次更新结果，看看可用节点为什么变少了。 |

每条订阅都有名称和固定 ID。新建时 Agent 会根据策略用途、地区或机场自动取短名，例如「AI·日本」或「日常·爆米花」。告诉 Agent 名称即可修改其分组或筛选策略，重名时可用 ID 区分。改名或调整策略后，设备继续使用原下载地址。

运行 `viawisp` 查看已有地址、复制或显示二维码、导出当前 YAML。选择订阅后按「立即更新订阅」，可触发服务器重新拉取、检测并发布，菜单会显示任务进度和结果。手动更新不改变定时计划。导出只写新文件。复制需要 macOS 的 pbcopy 或 Linux 的 wl-copy，二维码需要 qrencode。运行 `viawisp uninstall` 可解除本安装注册的 MCP 和 Skill，保留服务、订阅和凭证。

## 测试节点的下载速度和 YouTube 播放

重启 Agent 后可以说「测一下『日常』订阅里第一个日本节点的下载速度和 YouTube 播放流畅度」。Agent 通过 `subscription_probe` 在本机临时启动独立的 Mihomo 内核。可用 `VIAWISP_MIHOMO` 指定内核路径，视频实播需要本机 Chrome 或 Chromium，可用 `VIAWISP_CHROME` 指定浏览器路径。

- 下载测试通过指定节点向 Cloudflare 请求 2 MiB 数据，记录首字节时间和传输阶段的平均 Mbps。15 秒超时后，至少收到 64 KiB 才估算速率，并标记样本不完整。
- 视频测试在独立浏览器中播放默认样片或指定的 YouTube 视频，记录从打开页面到检测到播放的时间，再观察 15 秒的播放进度、缓冲、掉帧和结束时的分辨率。自动画质、设备解码和网络状况都会影响结果。

两项测试均按需运行，消耗所选节点的流量。结果直接返回给 Agent，独立于定时更新和筛选评分。

## 只有一台新服务器时

1. 告诉 Agent 服务器公网 IP、SSH 用户名和端口。不要发送密码。已有可用 SSH 配置可直接使用。
2. 首次认证时，Agent 提供一次性配对命令。请本人在本机终端执行，对照云平台核实指纹，密码只输入到 OpenSSH 提示。配对会在 `~/.config/viawisp/ssh` 创建该目标专用的无口令 Ed25519 私钥，并把公钥追加到服务器账号。妥善保护该目录，卸载 Agent 集成不会撤销服务器上的公钥。
3. Agent 检查系统及依赖，展示计划。在全新 Debian 或 Ubuntu 上，可授权安装 Python、Docker Engine 和 Compose。需要 root 或可免交互 sudo 的账号。其他 Linux 系统可使用已配置好的 Docker 主机。
4. 已有域名可引导配置 DNS。没有域名可直接用稳定公网 IPv4，内置 Caddy 自动申请和续期受信任的 HTTPS 证书。需要公网能访问 TCP 80、443。云安全组、主机防火墙和 DNS 变更可能需要你在服务商后台操作。
5. Agent 验证 HTTPS、管理接口和运行组件，再引导你创建订阅。将来可为内置网关的 IP 实例新增一个域名，旧 IP 地址继续可用，前提是该 IP 仍属于这台服务器。

## 自托管与隐私

- 没有默认服务器。服务器支持 Linux amd64 或 arm64，入口可用域名或公网 IPv4。内置 Caddy 使用公网 80、443。已有 HTTPS 反向代理时可选择外部模式，仅绑定本机 8765、8766。Agent 会先检查，再经确认部署。
- SSH 使用本机配置。不要把私钥、管理密钥或下载令牌发给 Agent。macOS 使用钥匙串，Linux 使用权限 0600 的本地凭证文件。机场 URL 可能包含访问令牌，注意 Agent 的会话和工具记录。
- 检测会访问机场、连通性测试站点、ChatGPT、IPPure 和 proxycheck.io 等服务。IP 信誉和延迟用于排序，无法保证第三方服务的可用性。
- 自动更新针对已绑定的订阅。设备按各自的刷新周期获取新配置。服务器拒绝发布空结果、所有来源离线或节点保留率低于设定值的结果。

## 从旧版 systemd 服务升级

已有服务继续沿用原域名、数据目录、密钥和 `/subscriptions/<token>.yaml`。保留旧客户端配置目录和钥匙串条目，运行 Viawisp 安装向导后让 Agent 检查连接。旧版集成不会被自动卸载。新设备可让 Agent 通过 SSH 连接已部署的 Viawisp，或使用已有服务的私有接入文件。不要为了改名重新创建订阅。

如果希望把已停用的旧 systemd v2 服务迁移到 Docker，可以告诉 Agent：

> 检查原服务器上的旧版订阅服务，沿用已有 Nginx 和域名，把旧实例迁移到 Viawisp，保留所有订阅链接、策略和定时更新。执行前先展示迁移计划。

迁移要求同机、同域名和标准的旧版 Nginx 布局。原库和原凭证文件保留在服务器上。详细条件见[迁移说明](server/README.md)。

## 开发

- [Agent 操作指南](skills/viawisp/SKILL.md) 和 [服务架构与兼容约定](server/README.md)
- `npm ci && npm test` 测试本地 MCP。Ruby、Python 和真实内核的测试见 [CI](https://github.com/linlangli/Viawisp/blob/main/.github/workflows/test.yml)。
- push main 和 PR 仅运行测试。版本标签触发 npm 发布流程。部署由用户的 Agent 在目标主机上构建匹配当前包的镜像，仓库无需持有部署凭证。
