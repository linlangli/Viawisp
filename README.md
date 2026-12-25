# Viawisp

把多个机场合成一条固定的 Mihomo 订阅。你可以在 Codex 或 Claude Code 里描述分流需求，由自己的服务器定时更新节点。手机、电脑和软路由只需各导入一次订阅地址。

例如，你可以告诉 Agent：

> 给「日常」增加一个机场，先看看有多少节点能用。保留原来的 YouTube 分组，发布后验证原链接还能下载。

Viawisp 会先展示变更范围。你确认后，服务器检查新来源、检测节点、生成配置并验证下载。新来源没有可用节点时，客户端仍可通过原链接获取上一次成功发布的配置。管理电脑关机后，服务器会继续按计划更新。

**从 mihomo-pilot 升级？** 新包名和命令都是 `viawisp`。已有服务可以沿用，[先看迁移步骤](#从-mihomo-pilot-迁移)。

## 安装

管理电脑需要 macOS 或 Linux、Node.js 20 以上、npm、Ruby 2.6 以上，以及 Codex CLI 或 Claude Code。仅用于接收订阅的设备只需支持 Mihomo YAML。

**npm 预发布版**使用 `next` 通道。可以先查询版本，确认新包已上架。

```sh
npm view viawisp@next version
npm install -g viawisp@next
viawisp setup
```

**从源码安装**适用于新包尚未上架或需要运行仓库版本的情况。使用软路由常驻采集功能时，源码构建还需要 Go 1.23 以上。

```sh
git clone https://github.com/linlangli/Viawisp.git
cd Viawisp
bash install.sh
```

两种方式任选一种。向导里按空格选择 Agent，回车确认。重启选中的 Agent，打开新会话，让它「检查 Viawisp 的连接，列出已有订阅和更新计划」。

## 创建第一条订阅

1. **连接服务。** 有现成实例就选「连接已有服务」。只有一台新服务器时，可以说「检查 SSH 别名 home 对应的主机，预览用 sub.example.com 部署 Viawisp 的计划」。请替换成自己的主机和域名。
2. **导入机场。** 在已连接的管理员电脑上运行 `viawisp import-source`，核对目标后粘贴机场链接。把终端返回的 10 分钟有效的一次性编号交给 Agent。原始链接留在终端里。
3. **发布并验证。** 告诉 Agent「用刚导入的机场创建『日常』订阅，每 6 小时更新，发布后验证下载」。核对预览，按提示确认。
4. **导入客户端。** 在终端运行 `viawisp`，复制订阅地址或显示二维码。客户端导入后，后续修改会在下次刷新时生效。

订阅地址、二维码和导出的 YAML 都可能包含访问凭证，请只交给可信设备。复制地址在 macOS 上使用 `pbcopy`，Linux 上需要 `wl-copy`，显示二维码需要 `qrencode`。

## 日常使用

| 想解决的问题 | 可以对 Agent 说 |
| --- | --- |
| 服务器测速快，家里却很慢 | 在这台电脑上测「日常」，和服务器排名对比，标出差异最大的节点。 |
| 想用家里的实际网络给节点排序 | 检查 OpenClash 能否接入，预览家庭网络排序，保留手选节点。 |
| 视频流量消耗太快 | 对比 YouTube 节点的播放表现、倍率和套餐余量，先给出调整建议。 |
| Google 登录或 Gmail 加载慢 | 给「日常」预览 Google 分流和专用加密 DNS，保留 YouTube 分组。 |
| 机场节点都不可用 | 检查服务器是否支持应急节点，说明启用条件和流量影响。 |

应急节点默认关闭。启用后，持有受管订阅的人可以使用你的服务器出口，产生的流量由服务器承担。建议提前启用并刷新客户端，确认应急节点可用。

在终端运行 `viawisp` 可以查看状态、导出配置和立即更新订阅。`viawisp maintenance` 提供软路由报告，`viawisp recover` 用于断网时恢复本机关联的软路由。更新节点与升级服务器是两个独立操作。

## 从 mihomo-pilot 迁移

旧包和新包可以暂时并存。更新 `mihomo-pilot` 不会自动安装 `viawisp`。

1. 保留 `~/.config/mihomo-pilot` 和原钥匙串条目。若新目录还没有连接、订阅或菜单配置，Viawisp 会优先复用旧目录。
2. 按上方说明安装新包。若只想配置本机，安装后运行 `viawisp setup --local-only`，源码安装则使用 `bash install.sh --local-only`。
3. 重启 Agent，明确让它「用 Viawisp 检查原服务，核对订阅、定时计划和原链接下载」。换电脑时选择连接已有服务。无需为更名重建订阅。
4. 确认新客户端工作正常后，如旧版支持 `mihomo-pilot uninstall`，先运行它解除旧 Agent 集成，再用 `npm uninstall -g mihomo-pilot` 移除旧包。保留仍在使用的配置目录和凭证。

## 进一步了解

- [完整使用手册](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md) 涵盖远程 MCP、策略模板、定时测速、升级和故障恢复。
- [服务端说明](https://github.com/linlangli/Viawisp/blob/main/server/README.md) 介绍部署、备份、旧版迁移和应急节点。
- [OpenClash 接入指南](https://github.com/linlangli/Viawisp/blob/main/skills/viawisp/references/router.md) 介绍软路由连接、检查和采集。
- [开发与测试](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md#开发) 列出了本地验证命令和持续集成流程。
