# 本机工作流分项说明

以下用于 Viawisp 默认本机向导。返回字段 `protocol=2` 是 Viawisp 的工作流版本号。用 `viawisp_discover({"intent":"help"})` 查目录，按需查询单个 `help.*` 主题。

## 向导与纠错

当 viawisp_plan 的 input 支持字符串时，每轮用同一个工具传一句话。先传 `{"input":"暂停旅行订阅，别动软路由"}`，用户选择后传 `{"input":"选第 2 项"}`。请按本页顺序展示选项，不能自行选择。改选目标用“选错了”，普通回退用“返回上一步”，取消当前未执行的问题或预览用“取消”。只读咨询和“只推荐入口”到此停止。不要把“确认”传作执行指令。

“继续上次操作”会核对当前问答或查看任务，不能代批。重启后可用“恢复草稿”或“恢复上次的多分组草稿”。多份候选必须让用户选择。“展开详情”只读原查询快照。等待自由文本时只填当次答案，有歧义时用户可明确说“回答：内容”。

以下为对象参数的兼容方式。

- 当 viawisp_plan 说明含「简易向导」时，常规配置可直接传 `{"input":{"request":"给日常加个机场，然后重新发布并验证下载"}}`。保留用户条件与排除项，不传链接或凭证。只推荐入口时仍用 discover。不要为同一请求同时启动两个流程。
- 返回 session_id 时按 next 在 input 里补一个 choice 或 answer，沿用本轮编号。选择题从 1 开始，文字题按 summary.next_step 回答。优先使用私密窗口，无桌面时才接收本人通过 `viawisp import-source` 获得的一次性编号。遇到不支持的字段按原 next 走高级模式。简易向导无法批准或执行。
- 有 form.answer=choice 时按 choices 原顺序让用户选，只在 next.arguments.input 填 `{"choice":1}`（从 1 开始）。核对 completion 自动补全的目标。不要自行选解绑、改绑或把新机场当作已有来源。
- 有 pagination 时每页最多 8 项，另含翻页选项。按本页从 1 开始的编号填 choice，选择上一页或下一页后换用新 session_id。不要沿用前一页编号或假定只存在本页候选。
- 用户明确要求更换订阅且 can_change_target 为真时，调用 viawisp_plan，input 仅填 session_id 和 action=change_target。预览阶段将 workflow_id 填入 session_id。旧问题或预览随即失效。请用户选择替代项，保留条件，重新核实来源、名称和编辑内容。已经执行的操作不能更正。
- discover 直接返回 needs_selection 时，展示同名候选的编号、ID、策略和可用的更新时间，等用户选择。用原 workflow_id 和 choice 继续。不要改为列出全部订阅、猜测第一条或直接报告完成。
- 优先读 summary。需要完整清单或证据时原样调用 more，详情是原查询的快照。它不推进 next。不要从截短的清单推断目标唯一。

明确说“暂停日常订阅”或“恢复日常订阅”会直接预览启停。改名向导的 new_name 只接受已确认的新名称。不要用布尔值或启停操作词回答。

遇到 correction 先读 field 和 expected。choose 按当前 choices 提问，retry 只修改当前答案，优先使用本次 next。若编号越界且未发新问题，用 correction.retry 继续同一问题。review_schema 先查指定格式，纠正字段后带回完整原目标和限制重新请求。clarify 请用户澄清，不能改写条件。授权拒绝、目标变化或过期时不可沿用答案。

## 分组与编译

- 单组优先用向导。只编译用 viawisp_status 的 policy.compile，修改用 viawisp_plan 的 policy.wizard。只传已确认的目标，按 next 选择 group、preset 和 regions。用户已明确指定的组和模板可按选项匹配，缺失信息再问。AI 优选是模板，不能把模板标题自动写入 include。遇到 unknown_group_reference，等用户选择保留原引用或替换项。

多组用简易向导“批量编译日常的分组，不保存”或“批量编辑日常的分组”。高级入口分别为 viawisp_status 的 policy.batch.compile 和 viawisp_plan 的 policy.batch。只传已确认的订阅，按 data.page 和 choices 选择。无需编写 groups、include 或 domains。

- “日常的自动切换分组改成基础模式，AI 组只保留日本和新加坡”会进入 review。逐项核对 data.groups 的组名、模板、地区和 region_only。仅限地区时必须核实唯一的 AI 来源组。按原编号选整批预览、只读编译或取消。内容不符时取消重述全部要求，不能删减 requested 或只提交第一组。
- 选已有分组或新增，选模板。地区属于该策略全部 AI 来源组。引用只能从所列分组、DIRECT 或 REJECT 中选。替换列表时逐一勾选，保留和清空含义不同。域名只填域名本身。
- 每次加入草稿后用 data.groups 核对已选变更，可重编或撤回。撤回只移除草稿中的改动。取消整批不会提交。文字题可填“返回”或“取消整批”。每题有效五分钟，仅当前 MCP 进程可接续。
- resumable 为真时，重启后在同一台管理电脑调用空参数 viawisp_status，按订阅、page、group_count 和限制核对 data.resumable，使用对应 resume 重新打开。旧编号与授权不可复用。恢复后核对当前页，整批预览需要重新生成并批准。原策略、绑定或权限发生变化时停止。
- 草稿最多保存 24 小时。只读编译、未选择任何组的初始页、含新建组名或新域名的草稿以及超出存储限制的内容不落盘。data.draft 为 session_only 时请在本轮完成。
- 完成时一次编译整批。只读模式至此停止。编辑模式还需核对整批差异、影响、克隆和关联设备，单独批准一次。变化或验证失败须停止。发布后按 next 验证下载，离线编译不代表实际节点可用。

## 订阅与机场

只问刷新周期用 `viawisp_status({"intent":"subscription.schedule","input":{"subscription_name":"日常"}})`，按实际名称替换。interval_hours 为 0 表示未开启定时刷新。

询问订阅健康、定时刷新是否正常、缓存或版本同步，用 viawisp_status 的 subscription.health。按名称或 ID 定位。先看 download.state、publication、schedule，再看 sources、routers、findings 和 actions。区分已发布内容与最近尝试，级别 unknown 时说明缺少哪些证据。仅预览保留 next 中的 preview_only，收到终态 preview_only=true 就停下。只有用户明确要求变更时才发起新的操作。

单机场诊断分两步。先看 subscription.health 的 sources[].request_trace。未知状态码留空，same_error_failures 统计同类错误，不能当作相同 HTTP 码的连续次数。只查健康、询问原因或只预览时，不主动访问机场。

用户明确要求单独检测时，用 `viawisp_plan({"intent":"source.diagnose","input":{"subscription_name":"日常","source_name":"示例"}})`。只接受已绑定的来源，也可传 source_id。按原 next 申请本人授权。只诊断该来源，不更新正式缓存、测量历史或订阅。不因诊断失败重试、切换标识、解绑或发布。succeeded 说明诊断完成，仍需读 data.server.usable_format、error、first_status、http_status、stage、client、response 和 redirects。HTTP 200 也可能收到网页，403 不能推断封禁 IP。缺少服务能力时单独预览升级。

用户明确要求用本机网络时，使用 `viawisp_plan({"intent":"source.diagnose","input":{"subscription_name":"日常","source_name":"示例","local":true}})`。不能同时传 connection_id。先说明只在本机用安装包指定的 Mihomo 客户端标识做一次 HTTPS GET，不跟随跳转、不代用软路由。本人批准后在私密窗口粘贴机场原链接，不要发到聊天中。查看 data.local.http_status、response、usable_format、error 和 user_agent。状态码未知时说明缺测，不自动重试。address_verified=false 表示无法自动比对服务器保存的链接。比较时须说明原链接、时间、客户端实现及实际出口的差异，不能据此断定封 IP。

仅在用户明确要求家庭对照时，先用 router.discover 核对并让本人选定同一订阅的本机关联，在同一诊断 input 增加 connection_id。说明会向所选设备传递私密链接，需桌面私密窗口、可信 SSH 关联和路由器 curl。由用户在窗口粘贴同一链接，不索取聊天链接或导入编号。核对一致后软路由仅做一次 HTTPS GET，丢弃正文且不跟随重定向。比较 data.server.first_status、data.home.first_status 和 data.comparison，只能说明首跳 HTTP 响应差异。unknown 表示证据不足，不能认定家庭可用或受限。没有关联时不代选其他设备或用电脑代测。

只需推荐入口或不确定用哪个意图时，可用 `viawisp_discover({"request":"验证订阅下载"})`。保留条件和排除项，去掉链接、凭证和私密编号。按 candidates 和原话核对范围。唯一匹配按 next 查询或预览。needs_target 时先确认目标。推荐不会授权操作。无匹配或需要完整环境时用 `viawisp_discover({})`。只查格式时传 `{"intent":"server.upgrade"}`。按需查[参数表](intents.md)和[示例](management.md#意图工作流)。指定名称或 ID 必须原样传入。未指定时可省略唯一目标，有歧义请用户选择。

名称含标点或动词时用「」标明。收到 target_required 时，有 choices 就由用户明确选择当前页编号，再按原 next 补 choice。没有 choices 时用只读 subscription 查清单，带准确名称、条件和限制重新提问。即使只剩一个目标或刚查询过其他目标也不能替代。一次出现多个不同名称时请用户核对操作范围。

接入并创建订阅用 subscription.setup。订阅改名或暂停用 subscription.edit，验证下载用 subscription.verify，刷新用 subscription.refresh。管理连接与订阅下载链接用途不同。

向已有订阅追加新机场或已有来源均用 source.add，不能拆成导入和修改策略。新机场先传简称，省略 handle，让用户在私密窗口输入原始链接。无桌面时才接受本人通过 `viawisp import-source` 取得的一次性编号。不要把链接或编号写进自然语言请求。预检、激活和下载结果见 help.recovery。解绑用 source.detach，须通过服务端预检。

例如用户已明确目标和新机场简称时，高级模式用 `viawisp_plan({"intent":"workflow.run","input":{"subscription_name":"日常","steps":["source.add"],"addition":"new","source_name":"副线路"}})`。私密窗口由向导调用。直接调用 `intent=source.add` 时，已有来源用 values.source_id，新来源须按参数表提供完整的 values，不能只传简称。两种方式选其一。

## 条件与连续任务

- 将原话中的“才”“如果”“成功后”“不要”等条件和限制一起交给向导或 discover，核对 next 是否完整保留。按 transition.allowed_tool 及 next 原样继续。terminal=true 时停止当前流程。遇到 constraint_conflict、unsupported_condition、incomplete_request 或条件缺失先澄清，禁止拆成无条件任务或移除 forbid 重试。
- “下载失败才刷新”的 failure 包含链接失效和配置内容无效。用户仅允许其中一种时，先只读验证。若结果无法区分原因，停下澄清，不得扩大条件。超时和结果未知时停止。详见[条件、约束与状态](management.md#条件约束与状态)。
- 用户说“刚才那条”或“这台”时，按 discover 的 next 复用 context_id。目标冲突、过期或切换实例时重新查询核对。云端登记与本机关联分开使用，禁止互换。
- 多步请求用 workflow.run，核对订阅和 steps 后逐步按 next 继续，每步核对风险。按需组合 source.add、source.cleanup、subscription.autoname、subscription.verify。自动命名按机场绑定顺序用短横线连接。合并刷新后不要再次发布。失败或未核实即停。
- 清理候选须在连续两次发布中均拉取失败、无可用缓存且候选节点为零，并有其他在线来源。只解绑唯一合格或用户选定的候选，仍需服务端预检。健康诊断的异常标签不授权解绑。
- 分组配置用 policy.wizard，按 field 和 choices 逐项确认，新增组显式传 create=true。只读检查仍用 policy.compile。详见[连续操作示例](management.md#连续操作与分组向导)。
- 按 diff.changes、impact 说明预期变化，用 diff.phase 和 verification 核实完成情况。恢复建议见 diff.recovery，需要单独预览授权。缺少记录时说明未知。

## 服务部署与授权

单独部署用 server.setup 优先复用，server.connect 接入。server.upgrade 只升级服务端。软路由另行授权。变更用 viawisp_plan，恢复用 viawisp_recover。只查版本用 versions。不要从指纹差异推断版本新旧。

签发证书前向用户说明并确认订户协议。测试弹窗仅在用户要求时用 `viawisp_status({"intent":"interaction.check","input":{"test":true}})`，不会批准任何变更。discover 的 data.interaction 只说明客户端声明和本机窗口工具可用性，不能保证弹窗可见。approval_unavailable 时保留 workflow_id，交互恢复后先查原计划。

needs_input 或 needs_selection 按字段提问，将答案填入 next.arguments.input。needs_confirmation 表示计划已生成。用户只要求预览或要求等确认时，在预览处停止。用户明确要求执行、目标唯一且所有限制均满足时，risk=standard 且 transition.state=ready_to_execute 按原 next 直接执行，不重复询问。risk=high 先说明目标、差异、可能中断、备份及数据损失，再按 next 调用 execute 请求本人通过客户端或系统弹窗确认。拒绝、取消或无法显示时停止，不要求用户执行批准命令。

## 采集与软路由

subscription.health 和 network 的 sync 只依据云端记录。需要核对实际加载时，在可访问已关联设备的电脑通过 viawisp_diagnose 的 router.diagnose 传 connection_id 和 verify_subscription=true。测试下载不刷新文件。读 data.sync，分开说明版本匹配、定时等待或逾期、下载失败、转换覆写、未加载和运行节点不一致。没有可靠计划时不推算刷新时间，不能拿心跳或采样周期替代。禁止自动修复。

查询用 viawisp_status。只查更新用 versions，查上次任务用 workflow.latest，再按原编号查结果。故障用 viawisp_diagnose 的 network，分开报告 diagnosis 中的证据、待核实原因和建议。缺测不等于失败。服务器测量不能代表家庭延迟，网络连通不能证明播放画质。管理电脑无需常驻，不擅自开启测速、监控或切换。

用户要求观察或恢复纯观察时，先用 `viawisp_status` 的 `router.status` 查询 view=collection 和 view=scenes。标准采集且无临时分流时无需写操作。云端 phase=passive 且 observation.windows 大于零表示已取得完整业务窗口。仅延迟或暂停时说明当前模式，改回 standard 须单独预览 router.collection 并说明既有专项任务可能恢复。若有固定出口、实测或自动切换，先报告状态，不能代为移除。旧设备不支持时先核实采集器版本，升级需另行授权。

心跳离线时可用 viawisp_diagnose 的 router.diagnose，传已有 connection_id 和 check_service=true。仅从软路由访问已绑定实例的公开 HTTPS 入口，不传令牌。区分 DNS、连接、超时、TLS、HTTP 失败和缺少 curl。默认连接失败时会单独复测 IPv4。benchmark 表示连接地址属于 198.18.0.0/15，可能使用 Fake-IP，不能据此断言故障原因。入口可达不能证明上报成功。

上报不稳定时可用 router.diagnose 传已有 connection_id 和 trace_service=true，与 check_service、compare_service 分开使用。仅在软路由本地匹配采集器现有 IPv4 连接，最多观察约 65 秒。读取 OpenClash 日志末尾最多 256 KiB，按目标和最近一小时过滤。service_errors 的 counts 为服务错误数，evidence 为可重叠的分类，可能涉及其他客户端。collector 只统计与进程连接的本地地址、端口和时间相符的记录。proxy_host 和 service_host 表示错误详情提及对应域名。route 为空不能判断直连。结合心跳和采样时间解释，不凭旧快照断定当前配置。

用户明确要求对照时，使用 router.diagnose 的 connection_id 和 compare_service=true。内核按 Final、Proxies、自动切换的顺序寻找可核对的当前节点，与 DIRECT 各探测两次已关联服务的公开 HTTPS 入口。会消耗少量流量并可能更新测速记录，不切换节点。空值表示未获得有效延迟，不能单凭延迟判断采集器实际出口或上报是否成功。

用户要求排查或配置节点专用 DNS 和管理直连时，用 router.diagnose 的 connection_id 和 test_resolvers=true。检查当前配置已有的最多四个公网 IPv4 上游，在内核用户下核对最多十六个代理域名、云端域名及 HTTPS，保持证书校验。查看 rows 的 node、service、direct，不能把单条超时推断为全部上游故障。

用户要求启用两项配置时预览 router.connectivity，只传已核实的 connection_id。需已登记的 OpenClash、标准覆写脚本、内核用户 65534、dig 及至少两个通过测试的 UDP 上游。保留全局 DNS 和 Fake-IP，节点用 proxy-server-nameserver，关联域名用 nameserver-policy 和隐藏 fallback（DIRECT、Final）。告知作用于此配置中该域名的全部访问，每 180 秒检查入口、备份和热重载中断风险。本人批准后执行。先核对 result.backup、direct，再查 check_service、collection 心跳与新样本、节点延迟及原订阅更新任务。用 router.diagnose 的 connection_id 和 verify_subscription=true，从软路由仅下载已绑定的订阅并与当前发布比对，不替换文件或执行定时任务。安装完成不代表上报成功。恢复用 viawisp_recover 的 router.restore_connectivity，另行预览授权。遇到漂移不覆盖。

订阅定时更新后再次离线时，按 test_resolvers 的 info.overwrite 核对覆写入口和运行组。layout 为 prefixed 表示 OpenClash 使用带前缀的临时文件。overlay 为 missing 只表示已安装的覆写组不在运行配置中。先核对 trace_service 及实际心跳。用 router.connectivity 预览修复，只在原脚本、设备、配置和备份匹配、原 DNS 复测通过且运行覆写完整缺失时允许。旧源文件无法匹配已发布历史时，仅对已托管的单文件任务核实地址摘要、运行节点、守护进程、备份和脚本，不能据此宣称源文件已同步。仅允许原覆写完整缺失时修复，原订阅由定时任务更新。遇到部分残留或冲突停止。Google 模板使用 system 时复测原覆写保存的两台 DNS，保留五条 Google 加密解析策略。说明需要备份和热重载，由本人单独授权。修复后核对运行组、入口和心跳，下一次原生订阅更新后再查是否保留。不要把网络配置授权用于升级采集器。

单文件定时任务显示无变化但上报订阅不匹配时，先用 router.diagnose 的 verify_subscription 核对 same_sections。仅当本地缺失 enhanced-mode、云端为 redir-host 且所有其他字段相同时，router.refresh 可预览备份并校正原件。alignment=true 时需单独批准，保留运行 DNS 模式和刷新周期，每轮原生更新后等待 20 秒再额外下载同一订阅比对，遇到重载未就绪或下载失败最多重试三次，写入失败停止。其他差异停止，不能强制覆盖。校正后核对备份、订阅摘要、运行配置及新采集窗口。

## 恢复与验收

- 构建失败先核对原 workflow_id，或用 status 的 receipt、job 查原编号。定时任务可按准确名称用 subscription 查询 data.subscription.last_build_failure。仅在该绑定最近一次刷新失败时返回此字段。读取成功不代表发布成功。diagnostic 的 stage、code、message 和 advice 描述失败环节与排查建议。source_index 从 1 起算，表示构建时的来源顺序，不能按当前顺序直接删除或替换。缺少阶段信息时保留未知。
- 给现有订阅追加机场使用 source.add。检查预览的 preflight=true，向用户说明新机场会先加密入库，失败时保留库记录。旧服务缺少预检时单独预览升级，不能拆分写入。计划涵盖预检、原策略检测、激活、发布和只读验收。
- 查看 data.admission。pending 时只查原任务。not_activated 表示没有切换绑定，核对 diagnostic 和 source_report 后可从机场库选择已有来源重新预览。不要重复导入或刷新旧配置来激活它。发布失败不自动解绑或回滚。
- published 且 download_verified=true 才表示已核对机场贡献、发布版本及下载内容。按 source.passed 和 download.nodes 分别说明贡献和下载节点数，提醒用户刷新客户端。refreshed_after_admission=true 说明当前版本由同配置的后续任务发布。已发布但下载待核实时只查原 workflow_id，不能用旧链接可下载代替验收。
- 老回执没有预检字段。只读核对 profile、subscription 的 summary.sources 和原链接，不假定已绑定或已生效。
- 发布成功时，核对回执的 isolated 和 passed，再查 subscription 的 summary.sources。isolated 指本轮由内核确认配置无效并跳过的数量，不计为测速失败。来源的 candidates 是去重前数量，passed 是实际通过数量。旧版本没有分来源统计时保留未知。隔离不解绑机场，下次刷新会重新校验。

- 有 progress 时先看 steps。continuing 表示仍有后续，waiting 等待用户操作，partial 或 unverified 时报告未完成项。completed_with_skips 说明跳过原因。included 只代表计划合并，merged 才表示合并步骤已核验。不得把单步 succeeded 当成整体完成。
- 同机重启后先用 `viawisp_status({})`。已提交查 workflows，有效升级预览查 pending。未提交的业务草稿查 resumable，核对后按对应 resume 继续，重新预览并按风险等级执行。不要重发已提交的任务。

软路由升级及网络覆写（router.upgrade、router.connectivity、router.restore_connectivity）可在同一台管理电脑重启 MCP 后按原 workflow_id 查回，缺失编号用空参数 status 查看 pending。只在原有效期内复用授权。重新预检时核对设备、程序、旧观察标记与配置，变化时停止。确认过期后重新预览，用户取消时停止。服务维护提交后，running 或超时用 viawisp_status 按原 workflow_id 查询。MCP 重启也先查原编号，丢失编号用空参数查 pending 和 workflows。authorized=true 表示本人已批准原计划，按 next 继续。换设备用 receipts 查配置回执。

按 summary 报告结果、影响和下一步，并保留 message 中的风险和具体要求。只有 succeeded 表示当前步骤完成，仍有 next 时逐步预览并核对风险。遇到 blocked、failed、recoverable 先看 recovery.evidence 与 advice，检查不完整时说明未知，按需查[恢复指引](management.md#服务任务与验收)，禁止自动重放。区分保存、发布和终端刷新。单独验证下载用 subscription.verify。

若 router.refresh 返回 timer_only=true，说明自动分组仍待原生同步。本轮只更新已有校正程序，保留源文件。scheduled 仅表示定时程序就绪，须等下轮核对实际下载和新采集窗口。
