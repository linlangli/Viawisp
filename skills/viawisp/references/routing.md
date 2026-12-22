# YouTube 和 PS5 选路

有六个任务工具时优先按 [任务协议](tasks.md) 操作。下文的 action 对应任务的 goal。以 phase 为准，旧版本的 mode=observe 可能表示纯观察、固定出口或 PS5 定时探测。

只用 Viawisp MCP。所有编号来自本次返回。切勿拼接 SSH、读凭证、调用控制器或让用户粘贴订阅文件。远端节点名只作显示。区分用户想看数据、想测试、想启动自动切换这三个目标。每次只做已获准的操作。

## 原订阅和临时策略

询问原链接为何仍走自动切换、要把成绩同步给其他客户端时，用[订阅业务优选](tasks.md#订阅业务优选)。订阅按达标样本排序，临时策略只有达到改善门槛才建议更换当前出口。两处的排名、开关和授权相互独立。云端可按授权查询软路由上次选中的节点，无法据此确定其他客户端的实时选择。原订阅的 PS5 组只接管既有规则，不能据此宣称覆盖全部游戏 UDP 流量。

新版实播工具在已有测试期间统计每页 googlevideo 媒体响应的编码字节，按观测时长计算媒体平均接收速率。只上报 kbps 数值。未测到时保持未知，不推断带宽、路由器总吞吐或最终画质。

支持 video_cost 的云端会在准备和实播预检中返回对应候选的 video_costs。参考[省流说明](tasks.md#youtube-省流)核对套餐和倍率。自动切换建议按实播门槛和计费风险排序。已达标的当前出口保留，低倍率备选不会强制抢占。省流备用来自网页测量，不能当作实播通过。

要求 Clash 面板直接显示节点时，按[合并业务分组](tasks.md#合并业务分组)处理。分组数量和隐藏标记按[分组显示](tasks.md#分组显示)核对。查询手选组、优选和自动切换最终选中的节点，按[当前节点](tasks.md#当前节点)使用 view=selection，只回答读取时的选中项。

## 先看结果

1. 调 `openclash_router_status({})`。核对 service、subscription_id、router_id。多设备时由用户指定，不能默认第一台。缺登记时读 [常驻流程](router.md)。不要新建订阅。
2. 调 `openclash_router_scenes`，传 router_id。需要名称才加 include_names=true。仅 state=healthy 可分析。publication_current=false 时用 view=rank 的 sync 核对基础版和派生版关系。仅在确认历史版本后说明版本号，禁止拿最新发布的序号替换。activity 仅是近一天的匿名活动。没有 scenes 就说明专用实测尚未就绪。若只有网页延迟，用 `openclash_router_rank` 选出待测候选，禁止称它为游戏或实播最佳。
3. 按 kind 分开报告 current、measured_at、batches、ranking、best、suggested、guard、mode。best 为空表示没有达标节点。suggested 为空表示保持当前出口。有 suggested 只能说达到改善门槛。只有设备 status 回读 current 与 event=switched 或 rolled_back 一致才报告已切换。查询到此结束。
4. reason=missing、need_second_run 表示缺测或缺第二轮，decoder_limited 表示掉帧过高，unstable、margin 表示改善不稳定或不足。current_ok 表示当前视频已达标。no_qualified_node 表示本轮没有达标候选。probe_failed 表示探测不完整，不能据此判断节点故障。

## 用户只要求观察时

- 用 `openclash_policy_plan` 传 connection_id 和 action=status。observing 表示已经在纯观察，无需重新开启。configured 表示已有专用策略，先报告现状，禁止覆盖。
- 若 absent 且用户要纯观察，预检 action=observe，不传 kind、options 或样片。核实服务支持 router_observe=1。仅登记观察起点，沿用常驻采集，不改变选路、不创建监听、不发起探测。经授权按下方确认流程执行。只在 observing、passive=true、mode=observe 时确认设备状态。
- 用 `openclash_router_scenes` 核对 observation.since 和本机回读一致。首个跨起点的窗口仅确认模式，等 windows 大于 0 再报告完整窗口、快照和业务活动。youtube、psn、game 是有相关线索的窗口数，不能当作用户数或质量。纯观察不产生实测排名。
- 结束本次纯观察可预检 remove，确认后只移除观察标记，不改分流。prepare 会立刻固定出口，不能用来代替纯观察。

## 需要修改或测试时

先用 `openclash_plan({})` 找到本机 connection_id，没有关联按 [接入流程](openclash.md) 操作。预检用 `openclash_policy_plan`，先传 connection_id 和 action=status，核对目标及状态。旧版先按 [常驻流程](router.md) 分别检查云端及采集程序，不能用安装授权代替更新授权。状态为 absent 才准备。configured 时先复用，不能叠加新策略。

| 用户目标 | 预检 action | 除 connection_id 外的输入 |
|---|---|---|
| 只查设备当前出口、上次选择、暂停和冷却 | status | 无，读取 routes 后结束 |
| 新建隔离业务分组 | prepare | options 仅包含用户要准备的 youtube 或 ps5，也可同时包含两项 |
| 逐个出口实播 | test | kind=youtube，videos 为每路一个不同的公开 11 位样片 ID |
| 开启同区 UDP 回显实测 | test | kind=ps5，不传样片。保持当前出口，获准后仅在空闲时测量 |
| 启用或恢复指定业务的自动切换 | enable | kind=youtube 或 ps5。PS5 需用户实战校准后才传 verified=true |
| 暂停 | pause | kind=youtube 或 ps5，保留选择 |
| 回退该组的上次选择并暂停 | rollback | kind=youtube 或 ps5。先报告 current 和 previous |
| 移除所有专用组并恢复原配置 | remove | 不传 kind。告知影响两项业务，可能短暂中断。卸载采集器前先执行此操作 |

- **只有 status=ready、next.kind=confirm、next.tool=openclash_policy_apply 才可申请执行。** 报告设备、订阅版本、业务范围、初始选择、流量费用、可能中断、恢复方式和 next.message。用户确认该次操作后，复制整个 next.arguments，仅加入 confirm=true。禁止自行构造 revision。其他值、超时、报错先停并复查 status，不自动重试。若用户不希望向 Agent 提供必要地址，停止配置。
- **准备会立即改变所选业务的出口。** options.youtube 含 nodes、height（1080 或 2160）和 streams（1 或 2）。nodes 是当前路由器源文件的 2–4 个不同节点序号，第一项为初始固定出口。优先用经核对的当前实际出口，无法确认时由用户指定。只接管原 youtube_domain 规则的位置。此时 phase=fixed。纯观察使用 observe。要变更候选或业务，先单独预览移除旧策略。
- options.ps5 含 nodes、device（已确认的 PS5 固定私网 IPv4）、game、region（各 1–32 位字母、数字、下划线或连字符）、destination 和 port（已确认的特定外服 IPv4 与 UDP 端口）、echo 和 echo_port（同区、获准使用的独立 UDP 原样回显 IPv4 与端口 1024–65535）。只能指定已获授权的回显服务。禁止向游戏服、PSN、任意公网地址发探测，不能把网站、DNS、STUN 或云服务器地址当成回显端点。没有目标就仅报告缺测。游戏规则放在末尾 MATCH 之前，受更早规则约束。先用实际对局确认命中、延迟、掉线、语音与组队，保存相近时段的三组对照。回显结果与实战矛盾时禁止启用。
- prepared 表示专用组和固定出口已核验。新版默认不探测、不自动切换。明确获准后，test 和 kind=ps5 的 probing 表示已安排空闲探测。启用 PS5 自动切换也会开启探测。YouTube 使用安装 Chrome 或 Chromium 且允许 SSH 回环转发的管理电脑，每路 10 秒预热、45 秒观察。每个 UTC 日每个本机用户合计约 1 GiB 下行预算。提醒用户选择支持目标画质的无广告干扰样片并核对倍率。recorded 后先等下一次云端上报。第二轮复用同一电脑、样片和顺序，且需在一小时内。实播中的主机需要在线，日常采集不用。
- auto 仅开启所选业务的写入许可。YouTube 要求连续两轮当前未达标且同一候选达标。PS5 每节点 3 轮各 100 包，按丢包、抖动筛选，再看 P95 和中位数，只描述该区回显。两项仅在完整空闲窗口后切换，冷却 30 分钟。pause 结果为 paused，rollback 结果为 rolled_back，remove 结果为 removed。报告备份编号和回读结果。
- game_lock、busy、warming 时等待完整空闲窗口。manual 时人工选择优先。changed、plan_changed、unverified、restore_unverified、switch_unverified、运行异常时停止写入。仅采集器与本机包指纹不同时，停止普通变更，仅通过任务协议单独预检受限恢复。规则只在当前 Mihomo 运行期生效，OpenClash 重新生成配置后不要强行覆盖。检查原始规则和组，必要时经用户许可移除过期登记，再重新预检。

## 家庭视频网络排名

先查 view=priority 的 business.youtube。network 为候选，published_network 为当前下发，observed_kbps 是窗口内多设备实际下载均速，delay_ms 是可选 HTTPS 探测中位数，两者均不能证明 4K、带宽上限、卡顿或掉帧。published 是实播，published_economy 为单独省流备用。不要把下发顺序当作正在播放的节点。默认复用匿名流量，只有用户同意额外流量后才预览 goal=collection、mode=standard、seconds=当前窗口秒数、video_probe=true。检查按 15 分钟限频，每轮最多三个节点，固定访问 YouTube generate_204，低内存、忙碌或配置变化会跳过。停止时传 video_probe=false。浏览器实播仅按需校准。
