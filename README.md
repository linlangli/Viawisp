# Viawisp

**用 Codex 或 Claude Code 管理多个机场，让手机、电脑和软路由共用一条固定的 Mihomo 订阅。**

Viawisp 在你的服务器上定时拉取订阅、检测节点、按策略分组，再把新的 YAML 发布到原地址。你只需告诉 Agent 想让哪些应用走哪组节点，无需手写分流规则。管理电脑关机后，服务器仍会按计划更新。

> 把「日常」里的 Google 登录页 accounts.google.com 交给 Ai 组，保留 Gmail 和现有 DNS。先给我看改动。

[安装与使用手册](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md) · [更新记录](https://github.com/linlangli/Viawisp/blob/main/CHANGELOG.md) · [GitHub](https://github.com/linlangli/Viawisp) · [反馈问题](https://github.com/linlangli/Viawisp/issues)

## 快速开始

在**管理电脑**上安装。需要 macOS 或 Linux、Node.js 20+、npm、Ruby 2.6+，以及 Codex CLI 或 Claude Code。仅接收订阅的设备只需支持 Mihomo YAML。

```sh
npm install -g viawisp
viawisp setup
```

用方向键移动，空格勾选 Agent，回车确认。向导会注册 MCP 和 Skill。**重启选中的 Agent**，在新会话中按自己的情况开始。

| 你的情况 | 对 Agent 说 |
| --- | --- |
| 已有 Viawisp，换了一台电脑 | 连接已有的 `https://sub.example.com`，保留订阅和定时计划，不要重新部署。 |
| 已连接，想查看状态 | 列出我的订阅、分组和下次更新时间。 |
| 第一次部署 | 检查 SSH 别名 home 对应的服务器，预览用 sub.example.com 部署 Viawisp 的计划。 |

把示例地址和 SSH 别名换成自己的。Viawisp 需要自行托管，支持 Linux amd64 / arm64 服务器。没有域名也可以使用稳定的公网 IPv4。[新服务器准备与配对](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#只有一台新服务器时)

## 用三句话创建第一条订阅

以下示例把两个机场合并到「日常」。你也可以只用一个机场，或为不同用途创建多条订阅，各自设置更新周期和分组。

**1. 创建并发布**

> 帮我接入机场 A，创建「日常」订阅，使用基础模式，每 6 小时更新一次。发布后验证下载。

按向导核对实例和机场简称，在本机私密窗口粘贴机场提供的 HTTPS 订阅链接。没有桌面时，用 `viawisp import-source` 获取 10 分钟内有效的一次性导入编号。**不要把机场链接、密码或私钥发到聊天里。**

**2. 追加另一个机场**

> 给「日常」追加机场 B，保留现有分组。告诉我新增了多少可用节点。

服务器会先检查新来源。若没有新节点通过预检，原订阅继续提供上一版配置。预检通过后，Viawisp 会发布到原地址并验证下载。

**3. 调整分流**

> 「日常」的 Ai 组只用日本和新加坡节点，自动切换保留所有合格节点。先预览，不要发布。

核对分组和影响范围后，再让 Agent 应用。运行 `viawisp`，选择「订阅地址与二维码」，把固定链接导入客户端。以后增删机场或调整规则，**在客户端刷新原订阅**就能获取新配置。

![Viawisp 终端菜单示例，显示最近更新、家庭排序、可用节点和订阅操作](https://raw.githubusercontent.com/linlangli/Viawisp/main/docs/images/subscription-tui.png)

## 同一条订阅，设备如何选路？

服务器先检查节点可用性，复测来自缓存的节点，并按策略筛选。基础模式把合格候选交给各台客户端，手机用移动网络、电脑连家中 Wi-Fi 时，可以选到不同线路。

| 基础模式分组 | 作用 |
| --- | --- |
| `Proxies` | 总入口，默认选「自动切换」，也能手动固定一个节点。 |
| `自动切换` | 各设备用 `url-test` 默认每 5 分钟测一次延迟，按所在网络选路。 |
| `Ai` | 服务器按允许地区、服务可达性和出口 IP 信誉等条件优选，客户端按顺序切换到可用节点。 |
| `Final` | 处理没有命中其他规则的流量，默认跟随 `Proxies`，可手动改为直连。 |

**给 AI 服务选线路。** 日常浏览可以优先看响应速度，使用 ChatGPT 等服务时还可以参考出口 IP 纯净度。IP 信誉和检测地址可达性都不能保证登录成功。可选的 [AI 首选监控](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#监控-ai-首选节点) 能在连续失败后触发重新筛选。

**用家里的网络排序。** 有 OpenClash 时，可以单独开启[软路由采集和家庭排序](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#用家庭软路由的延迟给同一条订阅排序)。服务器使用有效的家庭样本调整候选顺序，样本过期后回退到基础配置。两项功能默认关闭，基础模式无需常驻本机脚本。

## 0.2.0 新增了什么？

### 看清每个机场的健康状况

> 检查「日常」订阅健康。哪些机场刚刚拉取成功？有多少节点来自缓存？先不要刷新。

原链接能下载时，上游机场仍有可能拉取失败。健康报告会分别核对原链接、最近发布和每个机场的拉取记录。下面是一份示例。

| 来源 | 最近拉取 | 近 24 小时拉取成功 | 节点通过检测 |
| --- | --- | --- | --- |
| 机场 A | 在线 | 4 / 4 | 28 / 30 |
| 机场 B | 访问受限，使用缓存 | 2 / 4 | 12 / 20 |

这次发布的 40 个可用节点中，12 个来自缓存，占 **30%**。你可以只检查机场 B，其他来源和已发布的配置都保持不变。

| 目的 | 对 Agent 说 |
| --- | --- |
| 从服务器检查来源 | 单独诊断「日常」的机场「B」。 |
| 换用当前电脑的网络 | 用本机网络诊断「日常」的机场「B」。 |
| 对比家庭网络 | 用已关联的 OpenClash 软路由和服务器对照检查机场 B。 |
| 确认恢复并正式更新 | 刷新「日常」订阅，验证下载，核对机场 B 是否还在使用缓存。 |

[健康检查](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#检查订阅健康)只读已有记录并验证下载。[单机场诊断](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#单机场拉取诊断)会主动检查来源，需本人批准，不写缓存、不测速、不发布。HTTP 200 仍需核对能否解析出节点，单次 403 也不足以判定 IP 被封。

### 在节点列表查看套餐余量

每个机场的首个有效节点可以显示剩余时间和流量。其他节点保持原名，无法确认的字段会省略。

```text
机场 A | 香港 01【套餐 剩余 28天 · 186.5GB】
机场 A | 香港 02
机场 B | 日本 01【套餐 ⚠️ 剩余 2天 · 512.0MB】
```

默认在剩余时间不超过 3 天或流量不超过 10% 时显示警告。缓存数据会标注「缓存」。**持有订阅链接的人也能看到这些信息**，可让 Agent 更改预警阈值、只显示流量或关闭标签。[套餐数据与显示设置](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#套餐信息与预警)

### 只调整指定域名或业务

可以给单个域名加例外，也能把多个域名保存为[可复用的业务模板](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#域名分流与-dns)。网页流量与 DNS 可以分别配置。

> 给「日常」创建「办公」组。把 login.example.org 和 docs.example.org 交给它，其他域名和 DNS 保持不变。先预览。

## 日常维护与升级

用 Agent 管理部署、授权和策略。明确要求刷新时，向导可以直接执行。若只想查看影响，请说「只预览」。修改分流、升级服务等操作需要本人确认。

| 命令 | 用途 |
| --- | --- |
| `viawisp` | 查看状态、复制订阅地址、导出 YAML、立即刷新或检查服务端更新。 |
| `viawisp maintenance` | 查看软路由报告、更新订阅和服务端。 |
| `viawisp setup --local-only` | 仅配置本机 Agent，跳过本次服务端同步。 |
| `viawisp recover` | 断网时在已关联的管理电脑上打开软路由恢复菜单。 |

**从旧版升级**，先在管理电脑运行以下命令，再重启 Agent。

```sh
npm install -g viawisp@latest
viawisp setup --local-only
viawisp --version
```

安装 npm 包不会更改已部署的服务。用 Agent 或终端菜单「检查并更新服务端」核对版本和备份计划。需要新版服务支持的功能，请在升级后验证原订阅下载。使用软路由采集时，单独检查采集器版本。[升级与自动同步](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#更新本机和已有服务)

**保护订阅凭证。** 订阅地址、二维码和导出的 YAML 都可能包含凭证，请只交给可信设备。可选的[服务器应急节点](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#用服务器应急)默认关闭。开启后，所有受管订阅的持有人都可以使用服务器出口并消耗其流量。

## 更多指南

- [从源码安装](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#安装) · [服务端部署与备份](https://github.com/linlangli/Viawisp/blob/main/server/README.md) · [自托管与隐私](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#自托管与隐私)
- [下载速度和 YouTube 实播测试](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#测试节点的下载速度和-youtube-播放) · [OpenClash 订阅同步](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#让软路由按时刷新指定订阅)
- [开发与测试](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#开发) · [扩展业务场景和采集能力](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#扩展业务场景和采集能力)

Viawisp 使用 [MIT 许可证](https://github.com/linlangli/Viawisp/blob/main/LICENSE)。随包分发的第三方组件声明见 `router/bin/NOTICES`。
