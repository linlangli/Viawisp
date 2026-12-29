# 统一管理任务

## 简易向导

优先检查 viawisp_plan 的 input 是否支持字符串。支持时可直接传 `{"input":"日常订阅多久刷新一次？"}` 查询绑定策略的 interval_hours。0 表示关闭定时刷新，无法核实时不要猜测。配置任务每轮用同一入口转发用户实际答复，详见[向导与纠错](guides.md#向导与纠错)。同一连接只在当前对话继续，切换任务前先处理待答问题。会话指针和回退记录只在内存保留，重启后只恢复可验证的草稿。

### 对象参数兼容方式

本机向导的 viawisp_plan 说明含「简易向导」且 input 只支持对象时，省略 intent，用下面的格式。示例编号换成本轮实际返回值。

1. 调用 `viawisp_plan({"input":{"request":"给日常加个机场，然后重新发布并验证下载"}})`。传完整目标和限制，最多 300 字，不含链接、主机凭证或私密编号。只需推荐入口时用 discover。
2. 有 session_id 时，展示本轮 choices，按用户回答调用 `viawisp_plan({"input":{"session_id":"本轮编号","choice":2}})`。非选择题只补 answer，如 `{"input":{"session_id":"本轮编号","answer":"日本和新加坡"}}`。回答只适用于当前进程和原实例的该问题，五分钟内有效。切勿用旧编号回答新问题。没有 session_id 时按原 next 补字段。
3. 新来源先提供简称，优先在本机私密窗口输入链接，无桌面时才由本人用 `viawisp import-source` 获取编号。向导按单一来源预览追加并发布。核对 preflight 后按风险等级继续。只有 viawisp_execute 可以提交。拒绝后停止。
4. workflow.run 按 progress.steps 核对整项任务。included 表示计划合并，merged 表示合并操作已完成。invalid_content 表示下载检查已确认失败并进入条件分支。finished 统计已处理步骤，skipped 单列。继续按 next 核对下载。partial、unverified、stopped 都不能宣告全部完成。遇到 incomplete_request、unsupported_condition 或目标不清时，请用户澄清，勿自行删减条件。

如果指定名称没有准确匹配，target_required 要求先核对目标。提供 choices 时，即使只有一条订阅，也要由用户明确选定。超过 8 项按 pagination 和本页编号翻页，每次换用最新 session_id。没有候选时请用「」标明完整名称并保留全部条件。暂停或恢复订阅可直接说明方向，改名问题只填新名称。多分组进入 review 时核对 data.groups 与原话的每一项，一致后按编号继续整批处理。详见[分组与编译](guides.md#分组与编译)。

用户要求改选其他订阅且 can_change_target 为真时，调用 `viawisp_plan({"input":{"session_id":"原问题或预览编号","action":"change_target"}})`。预览用 workflow_id。旧问题或预览失效，原操作、触发条件与排除项保留。选择新订阅后，先前的目标相关答案和授权都不会迁移。若未提供更正入口，先停止原操作，核对完整请求。

## 意图工作流

本机 `viawisp mcp` 返回 `protocol=2`，表示 Viawisp 工作流第 2 版。该字段独立于 MCP 标准版本、npm 包版本及服务端 API 版本。默认六个工具按单步意图工作，不传旧版 goal、task、revision。用 discover 指定 intent 查询单项格式。示例均使用虚构目标。

支持 request 时，先把用户目标简化为不含地址、凭证、私密编号的短句。例如 `viawisp_discover({"request":"升级服务端，软路由不用升级"})`。插件按关键词、权限和已知服务能力筛出最多三项 candidates。只有一个匹配时，核对原话、范围和自动识别的目标后按 next 查询或预览。needs_target 时先查询订阅列表并核实目标，禁止猜测。request 和 intent 分开传。local_only 跳过云端检查，不能据此判定云端功能缺失。多项或没有匹配时按原需求核对，不擅自扩大操作范围。

结果中的 summary 提供 title、outcome、impact 和 next_step，供向用户说明进度。流程控制使用 status、reason、approval 和 next。授权前仍须展示实际预览的目标、差异与风险。遇到中断或未核实的结果禁止重发。

- 查询版本用 `viawisp_status({"intent":"versions","input":{"scope":"server"}})`。scope 可选 server、router、all。构建不同无法推断版本先后。查最近一次服务端升级用 `viawisp_status({"intent":"workflow.latest","input":{"scope":"server","upgrade":true}})`，只定位当前实例、本机最近 24 小时内的记录。found=true 之后仍需按 next 查询实际结果。
- 缺参数时按 field 和 data.schema 补充到 next.arguments.input。保留 workflow_id，不重新拼装原计划。多个候选需先澄清。检查服务连通性时 router.diagnose 的 check_service=true 只可使用已关联设备，唯一关联可以省略 connection_id。
- 单一意图命中同名订阅时，discover 会直接返回 needs_selection 和匹配的 choices。按原顺序给用户显示编号、订阅 ID、策略 ID、暂停状态及更新时间。得到选择后，例如第 2 项，只在 next.arguments.input 填 `{"choice":2}`，调用 next.tool。不要新增 intent、覆盖限制或按整个订阅清单的顺序选。候选或绑定变化后重新发现。
- 指定已有来源时可省略 source.add 的 values。只有一个可追加来源时插件会补入预览。source.detach 和 subscription.bind 缺少 values 时始终先选。根据原需求核对 choices，form.answer=choice 时以 `{"choice":2}` 回答第 2 项。订阅、分组和模板也支持编号。subscription.edit 追问 values 时可以只填 `{"name":"通勤"}` 或 `{"paused":false}`。不要同时提交编号和其他字段。需要新增来源时请走私密导入。
- level=summary 表示省略了一部分查询数据。长清单先列 8 条，data.totals 给出总数。完整信息按 more 原样调用 workflow.detail，最多保留 5 分钟，仅限当前实例及 MCP 进程。缓存淘汰后重新做只读查询。more 不能替代 next。授权、风险和变更预览不截断。
- 同一台管理电脑上用 `viawisp_status({})` 的 data.resumable 找到未提交的问答、预览或后续步骤。核对 intent、id、steps 和 forbid 后按对应 resume 调用 `viawisp_plan({"intent":"workflow.resume","input":{"task_id":"原草稿编号"}})`。仅恢复仍可核实的目标，普通草稿不继承授权，恢复后用新编号。绑定变化时停止。原已提交的任务按 workflows 和回执查询。
- 本机草稿最长保留 24 小时。支持 workflow.run、已有分组的 policy.wizard、刷新订阅、暂停或恢复订阅以及已有来源和策略的选择等。只保存允许的标识、步骤、限制和校验摘要。policy.batch 还可保存编辑页、已有分组和引用的校验摘要、模板和地区代码。自定义名称、新域名、私密导入编号、SSH 参数和用户原话不随草稿落盘。没有 resumable 标记的普通问答或预览需重新发起。
- needs_confirmation 表示计划已生成。按[服务部署与授权](guides.md#服务部署与授权)核对用户意图、风险等级与执行条件。仅预览时停止。普通配置的预览依赖原 MCP 进程。过期、切换实例或目标变化后重新预览。
- recovery.read_only 表示仅对故障做只读检查。evidence 记录核对结果，incomplete=true 表示检查未完成。下载未通过时核对暂停、绑定和来源，再查历史。回执丢失时按原编号复查，不能把只读检查本身当成执行成功。实例身份异常时停止变更。即使建议恢复，也要单独预览并获得本人批准。

| 目的 | 工具与参数 |
|---|---|
| 接入并创建订阅 | viawisp_plan `{"intent":"subscription.setup"}` |
| 从已有配置开始 | viawisp_plan `{"intent":"server.setup"}` |
| 检查新主机 | viawisp_plan `{"intent":"server.setup","input":{"domain":"sub.example.com","ssh":{"host":"my-host"}}}` |
| 预览已有实例升级 | viawisp_plan `{"intent":"server.upgrade"}` |
| 检查软路由本机关联 | viawisp_status `{"intent":"router.discover","input":{"local_only":true}}` |
| 预览关联及后续安装 | viawisp_plan `{"intent":"router.setup","input":{"ssh":{"host":"my-router"},"subscription_name":"日常"}}` |
| 私密窗口追加新机场 | 用 [workflow.run 的 source.add 步骤](guides.md#订阅与机场)，由向导生成来源 ID 并收集链接 |
| 已取得导入编号 | viawisp_plan `{"intent":"source.add","input":{"subscription_name":"日常","values":{"source_id":"extra","name":"副线路","handle":"替换为私密导入编号"}}}` |
| 追加库中已有来源 | 同上，values 只传 source_id。source.detach 只解绑该来源，source.remove 只删除库中未引用来源 |
| 修改策略 | viawisp_plan `{"intent":"profile.patch","input":{"subscription_name":"日常","values":{"ranking":{"countries":["JP"]}}}}` |
| 检查最近配置任务 | viawisp_status `{"intent":"receipts"}`，按 receipt 字段用 `{"intent":"receipt","input":{"id":"回执编号"}}` 回读 |
| 检查订阅构建失败 | viawisp_status `{"intent":"subscription","input":{"subscription_name":"日常"}}`，区分 last_build_failure 与当前发布的 summary。指定任务查 job 或 receipt，按 diagnostic 报告原因，不复述未知错误文本 |
| 预览撤销配置 | viawisp_recover `{"intent":"undo","input":{"id":"回执编号"}}` |

多步任务每一步独立预览。首次配对使用 server.pair，只有用户可运行配对命令。只在确认是全新主机时安装依赖，外部反代新增独立站点使用 server.site。涉及签发证书先说明并确认订户协议。连接失败不触发部署。原订阅和其他订阅共用策略时，修改可能引起复制及重绑，说明软路由登记和测量历史会被清除。source.add 按原计划分阶段执行。新机场先加密入库并排队。仅在预检和现有筛选通过后，服务端才同时提交绑定和发布内容。MCP 自动下载验收。旧服务不支持时先单独预览升级。不要拆成兼容写操作。

### 自动补全与新建订阅

- 只省略用户没有指定的字段。唯一订阅可省略 id，subscription 空参数仍列出全部。subscription.create 省略 id 时只复用唯一策略。server.connect 可复用当前域名。软路由按操作分别识别云端登记 router_id 和本机关联 connection_id，云端在线不能替代管理关联。router.collection 只传修改项，省略的 mode 和 seconds 从当前配置读取。授权前核对 data.preview 或 data.resolved。多项、重名或目标不匹配时停止并确认。
- 用 subscription.setup 从现有环境开始。未连接时按 next 检查部署或接入已有实例。已有实例可直接用 server.connect 并传 onboard=true。单独部署或接入时省略该字段。安装依赖、部署、接入依次确认。接入后再提供来源，不跨实例转交导入编号。
- 首次使用按 field 提供 source_name 并优先省略 handle 以使用私密窗口。也可传 source_id 选择已有机场，或指定已有的单来源策略 profile_id。未指定时复用唯一机场，创建新机场需显式提供新简称。新建向导不替换已有机场。给现有订阅追加机场始终用 source.add。
- 新来源、基础策略、新订阅分别预览并按风险等级执行。沿用服务默认分组和计划。向导发现该策略已有一条订阅时直接引导验证，多个链接请用户指定。确需同一策略再发布独立链接时单独用 subscription.create。发布排队时查询原 workflow_id，成功后按 next 执行 subscription.verify，下载通过才可报告验证完成。私密导入编号不写入工作流记录。

## 服务任务与验收

软路由升级（router.upgrade）可在同一台管理电脑重启 MCP 后按原 workflow_id 查回，缺失编号用空参数 status 查看 pending。只在原有效期内复用授权。重新预检时核对设备、程序、旧观察标记与配置，变化时停止。过期编号不能批准，其他软路由操作不继承这项能力。

- 预览后保留 workflow_id。部署、迁移、依赖安装、升级、备份、修复和快照恢复通过本机独立进程执行。客户端断开后可以在同一台电脑上继续查询，执行期间需保持电脑运行和网络可达。不同设备不能消费此授权。
- MCP 重启后先查 `viawisp_status({"workflow_id":"原编号"})`。编号丢失时查 `viawisp_status({})` 的 pending 和 workflows。授权仅限原来的目标、构建和预览，过期或状态变化需要重新预览。高风险操作通过交互弹窗确认。
- running 每隔 5 至 10 秒按 next 查询，说明 stage、backup 和验收进度。超时也只查询原编号。execution_state 为 not_started 表示未执行，running 表示处理中，partial 表示部分步骤已验证，unknown 表示结果仍待核实，failed 表示失败，verified 表示当前步骤已核验。不要把已入队当成升级成功。
- recoverable 时先按原编号只读复查，核对 reason、backup 和 data.verification。服务已切换但下载失败时先排查发布或下载，不能重复升级。验收可复查时，status 会重新核验实例、构建、绑定和下载。缺少原始完成证据时保留未确认状态。恢复备份须单独授权。
- 只检查下载用 `viawisp_status({"intent":"subscription.verify","input":{"subscription_name":"日常"}})`。返回节点、分组、规则数量。跳过暂停的订阅。此检查不验证节点连通性或完整内核兼容性。新部署或迁移完成后仍需按 next 预览管理员接入。
- 涉及私密来源、凭证或其他配置的预览保留在原 MCP 进程，已执行的配置任务使用 receipt 查询。禁止把导入编号或执行票据放进恢复命令。

## 分组模板与只读诊断

| 目的 | 工具与参数 |
|---|---|
| 查看本机模板及所需能力 | viawisp_status `{"intent":"policy.templates"}` |
| 只读向导检查已有组 | viawisp_status `{"intent":"policy.compile","input":{"subscription_name":"日常"}}`，按 next 依次选组和模板 |
| 预览修改 | viawisp_plan `{"intent":"policy.apply","input":{"subscription_name":"日常","groups":[{"name":"Ai","preset":"privacy","allowed_regions":["JP","SG"]}]}}` |
| 查询家庭网络故障 | viawisp_diagnose `{"intent":"network","input":{"subscription_name":"日常"}}` |

先核对订阅和组名。编译与预览修改时使用相同 input。新增组加 `create:true`，如 `{"name":"浏览器","preset":"basic","create":true,"domains":["example.org"]}`。include 引用其他分组，domains 指定域名，省略两项会保留原值，传空列表会清空。已有自定义策略、固定成员、关键词或仅引用其他组的分组禁止直接套用模板。隐式旧版分组需先核对配置，禁止直接替换整套分组。

查看 preview.compilation 的 bindings、changes、warnings 和 ai_groups，核对 before、after、clone 及设备数据影响。地区限制由所有 AI 来源组共享，不能按地区顺序指定优先级。编译只验证离线分组结构，执行需要单独预览和本人确认。旧服务缺少 policy_templates 时单独预览升级。

诊断从 data.diagnosis 读取 evidence、findings、unconfirmed 和 actions。evidence.recent 为 false 时勿把历史失败当成当前故障。router.diagnose 保留原有 diagnosis 状态码，详情读取 network_diagnosis。追加探测需要另行授权。

### 订阅健康检查

`viawisp_status({"intent":"subscription.health","input":{"subscription_name":"日常"}})` 只读检查原链接、计划和最近记录。先报告 level、download.state、publication.passed、publication.cache_share_pct 与 schedule。应急节点另计。sources 的 state 属于当前发布，latest_state 属于最近拉取。success_pct_24h 看拉取，pass_delta_pp 对比两次发布的实测通过率。null 表示证据不足。history_limited 为真时提醒可能截断。时间戳按秒转换为用户时区。suspected_invalid 仅供用户排查，不授权清理。旧服务缺历史时不擅自升级。

routers[].sync.last_match_at 为最近匹配记录，next_refresh_at 仅在设备端核对时可得。lag_seconds 表示发现旧版时距离发布过去的秒数，不代表故障持续时间。current 只证明相应证据范围，云端无法确认运行节点。旧的上报只作历史参考。详见[采集与软路由](guides.md#采集与软路由)。

## 兼容任务协议 1

仅限本机完整 MCP 和 `viawisp mcp --tasks`。先检查 viawisp_discover 的 schema 是否有 environment，viawisp_plan 是否有 task。若本地 Skill 已更新但工具仍未出现，先重启 Agent 并核对安装来源。远程入口按 [远程任务协议](tasks.md) 操作，guided 保持原软路由范围。

## 从环境开始

1. `viawisp_discover({"environment":true})` 检查 loaded、installed、restart_required、skills、dependencies、permission、service、server_check、server、subscriptions 和 routers。只查本机增加 local_only=true。skills 比对已安装文件，不证明当前对话加载了最新指引。指纹不同不能推断版本新旧。采集目录仅声明支持。
2. 已有连接优先复用。未连接用原有 goal=connect。未授权、数据不完整、版本缺失时给出具体下一步。禁止因为连接失败而重新部署。server_check=upgrade_required 时先预览升级，不绕过版本检查直接写旧 API。
3. 查询使用 `viawisp_status({"task":{"action":"subscription"}})`。只读检查用 viawisp_diagnose 的相同 task。支持 source、profile、subscription、history、monitor、device、server、client、job、receipt。查询 history、monitor、device 使用订阅 ID 或唯一 subscription_name。job 和 receipt 用各自 id。server 可另传 domain 和 ssh 检查受信主机。只读检查不测速。
4. 普通修改用 viawisp_plan 传 goal=manage 和 task。一次预览一项，说明目标、当前与拟改值、受影响订阅、是否重新发布、是否可撤销，以及 next.message 的其他影响。涉及重绑时必须说明设备样本、软路由登记、上报历史和家庭排序会被清除，需重新接入。不得自行切换为修改共用策略。
5. 只有 status=ready 且用户同意本次具体计划，才复制 next.arguments，仅增加 confirm=true 调用 viawisp_execute。不得拼装 revision。当前 MCP 进程中有效五分钟且只能用一次。环境、目标或配置变更后需重新预览。blocked 后不要自动改用分项工具或重试。
6. outcome=pending 说明已入队，按 next.tool/arguments 稍后继续查询，不问用户重新授权，不重复发起。只在 done 且回读成功后报告完成。发布成功仍需终端刷新。失败先查 receipt，区分保存配置与发布内容。涉及部署按[本机兼容指南](legacy.md)核对配对、端口、备份、证书协议和单独授权。

## 解读诊断

- 环境检查先看 components.plugin、mcp、skills、server、collectors。mcp.changed 显示进程启动后变化的组件。restart_required 时先重启 Agent 再预览。Skill 同时核对主文件与随包发布的参考文件。仅安装一个平台的 Skill 即可。server.missing 是缺少的接口标记，版本号相同也要检查构建。采集器版本来自最近心跳，设备离线时注明时间。不同构建不能推断升级方向，unknown 代表无证据，不自动部署。
- `viawisp_diagnose({"task":{"action":"network","subscription_name":"日常"}})` 同时检查采集、网络和同步。network_health.groups 分组返回 15 分钟内已测数量、预期节点数、覆盖率、失败数、成功率及网页排名合格数。说明合格数与实际家庭下发数的区别，下发用 view=priority。若服务仅提供旧统计，historical_failures 只能描述查询区间内各节点的最后一次结果。
- critical 表示至少 3 个近期样本节点且失败比例达到 80%。warning 可能来自失败比例达 20%、覆盖率低于 80%、无候选或多节点只剩一个候选。unknown 需检查时效、窗口和网络。缺测不能等于失败。报告实际分子和分母，先检查测速目标、路由器状态和发布差异。禁止自动改策略或启动本机测试。
- sync 比较 base 基础内容、delivered 当前下发和 observed 路由器上报。current 完全一致，derived 为同一基础版的不同派生内容，base_only 表示路由器用基础版。older_base 有历史版本证据。nodes_differ 只确认节点集合不同，same_nodes 只确认身份相同，unknown 暂不能归因。changes 从路由器到当前基础版统计新增、删除和变更，null 表示无法可靠比较。last_match_at 是最后一次观测到完全一致的窗口时间，无法据此推断客户端下载时间。不要用同一个序号跨版本关联节点。
- 网络报告的 capabilities 显示家庭 HTTP、下载和 YouTube 轻量探测的支持、开关、回执和样本时效。区分开关与设备已应用，fresh 只说明样本时间。具体成功与否查对应质量报告。下载、轻量探测和实播需分别授权。

## 常见任务

- **私密导入**　先让用户本人在可信本机执行 `viawisp import-source`，核对目标后粘贴原始 HTTPS 链接。不要代跑或读取输入。只接收返回的 32 位导入编号。编号在服务进程中有效 10 分钟，成功使用一次后失效。预览 `{"goal":"manage","task":{"action":"source.import","id":"primary","values":{"name":"主线路","handle":"用户返回的编号"}}}`。同 ID 会替换来源，检查 profiles 和 affected。给现有订阅追加机场用 source.add，禁止绕过预检直接改 sources。移除仅限未使用来源，用 source.remove 和来源 id。
- **新建策略**　profile.create 使用新策略 id，values 至少含 name 和 sources。默认基础模式。移除未使用策略用 profile.remove。创建固定链接用 subscription.create，id 是已保存策略 ID，values.name 按主文档取名。
- **修改一条订阅**　例如 `{"goal":"manage","task":{"action":"profile.patch","subscription_name":"日常","values":{"ranking":{"countries":["JP"]}}}}`。也可用订阅 id。顶层字段按需替换，ranking 和 weights 支持部分更新，数组整体替换。未指定分组、来源和定时周期会保留。先核对目标，重名用 choices 中的 ID。共享策略会自动复制再重绑。此操作已安排发布，不要再次刷新。
- **监控**　monitor.patch 使用订阅 id，values 只传 ai_monitor、auto_monitor、auto_monitor_ms 中需要修改的字段。自动切换监控仅适用于符合条件的 fallback 组。不能为了打开监控擅自改分组类型。
- **订阅维护**　subscription.edit 用 values.name 或 values.paused，subscription.refresh 重新拉取并发布，subscription.bind 用 values.profile，subscription.unbind 解除绑定，subscription.remove 永久删除链接和历史。绑定后如需立即发布另行预览 refresh。
- **已有网络报告**　`viawisp_status({"task":{"action":"network","subscription_name":"日常"}})`。按订阅检查 collection.mode，basic 表示没有有效路由登记，home 表示已登记，不代表已启用家庭排序。多台时按 next.choices 选择 router_id。核对 link、applied、state、measurement.status、publication_current 与采集时间。读取失败或 inventory_incomplete 时保留未知。quality 的解读见[云端采集管理](tasks.md#云端采集管理)。
- **本机单次诊断**　`viawisp_plan({"goal":"manage","task":{"action":"device.probe","subscription_name":"日常","mode":"download"}})`。从返回列表选择完整 node 后重新预览。可用 network、download、youtube、both，实播可传 11 位 video。告知下载 2 MiB，实播流量按画质变化。确认后一次执行，仅本机保存。订阅版本改变后重新预览。
- **本机采集**　仅用户明确要求批量回传或管理定时器时使用。　device.run、device.enable、device.disable 使用目标订阅 id。run 和 enable 可传 network，enable 可传 minutes。告知用户测速流量、上传字段及运行设备，限目标设备执行。
- **远程授权**　先用 client 查现有独立客户端和旧共享授权。新建 `{"goal":"manage","task":{"action":"client.enable","id":"tablet","role":"read","days":30}}`，权限可选 read 或 manage，期限 1–365 天。两种权限均可查看全实例设备报告，manage 还可修改采集和排序。轮换用 client.rotate，明确指定新的权限与期限。撤销用 client.revoke。启用、轮换将覆盖本机剪贴板，提醒关闭剪贴板同步、粘贴至可信客户端 Bearer 栏后清空。勿读取或索取凭证。旧共享凭证需另行撤销。
- **服务**　server.deploy、server.migrate、server.upgrade、server.backup、server.repair 必须填 ssh 和 domain。deploy 可传 proxy。先核对已有部署、反代与权限，保留旧实例数据。安装依赖、配对、配置站点等准备工作通过完整版原有专用工具另行完成。完成后检查连接与原订阅，报告快照编号。
- **恢复**　使用 viawisp_recover，传 goal=manage。配置撤销用 task.action=undo 和回执 id，仅限 can_undo=true、24 小时内且配置未变化。策略撤销会重新检测。恢复历史发布用 subscription.rollback、订阅 id 和 values.version，会撤回家庭排序。恢复服务器快照用 server.restore、domain、ssh 和 backup。三者均要先预览确认。撤销配置不恢复设备登记、历史测量或被删除的订阅。

## 连续操作与分组向导

默认本机向导可按需查询说明，`viawisp_discover({"intent":"help"})` 查目录，`help.policy` 只返回分组说明，`help.wizard` 解释纠错。不要在首次请求加载整份参数表。

- 多组只编译用 `viawisp_status({"intent":"policy.batch.compile","input":{"id":"daily"}})`，整批预览用 `viawisp_plan({"intent":"policy.batch","input":{"id":"daily"}})`。使用当前实例核对过的订阅替换示例 ID。简易向导可传“批量编辑日常的分组”。
- 按 [分组与编译](guides.md#分组与编译) 和 question 的 choices、form、next 继续。展示已选内容和影响，编号从 1 开始。新增、保留、替换、清空必须符合用户意图。每个问题有效 5 分钟。标记 resumable 的草稿可在同机重启后从 `viawisp_status({})` 恢复，最长保留 24 小时。session_only 草稿仅在当前进程有效。
- 输入错误时按 correction.field、expected 和 action 处理。用本轮 next 或 correction.retry 补一个答案，不替用户换目标或移除限制。遇到目标漂移、授权拒绝和结果未知时停止。详见[向导与纠错](guides.md#向导与纠错)。

仅用于默认本机向导。用 discover 查意图是否可用。一次组合只针对当前实例的一条订阅。尊重用户顺序和排除项。

| 用户目标 | 首次调用 |
|---|---|
| 升级后验证下载 | `viawisp_plan({"intent":"workflow.run","input":{"subscription_name":"日常","steps":["server.upgrade","subscription.verify"]}})` |
| 核对失效来源、重新发布、验证 | `viawisp_plan({"intent":"workflow.run","input":{"id":"daily","steps":["source.cleanup","subscription.refresh","subscription.verify"]}})` |
| 追加来源、重新发布、验证 | `viawisp_plan({"intent":"workflow.run","input":{"id":"daily","steps":["source.add","subscription.refresh","subscription.verify"]}})` |
| 逐步配置已有分组 | `viawisp_plan({"intent":"policy.wizard","input":{"id":"daily"}})` |
| 新增优选分组 | `viawisp_plan({"intent":"policy.wizard","input":{"id":"daily","group":"办公","create":true,"preset":"privacy","regions":"keep"}})` |

- steps 最多五步。升级或追加来源只放在首步，刷新和清理各限一次。追加后可继续清理，再用 subscription.autoname 按当前机场顺序以短横线命名。data.sequence 标明当前步骤、剩余任务和是否合并刷新。追加机场自带发布和下载验收，includedDownload 表示末尾的下载验证已合并。每步完成按 next 原样传递目标和 anchor，不能自行换目标。running 只查原任务。停止或失败时之前完成的步骤保留，不批量回退。服务升级仍会验收全部订阅。
- source.cleanup 只把连续两次发布中拉取失败、无可用缓存且候选数为零的来源列作候选。无法对应来源或没有其他确认在线的来源时不解绑。存在多个候选时按 source_id 选择一个。解绑会重新发布，merged=true 表示已包含紧随的刷新。没有候选时跳过清理，仍按用户要求执行后续步骤。
- 单组优先使用向导。只编译使用 viawisp_status 的 policy.compile，省略 groups。修改使用 viawisp_plan 的 policy.wizard。两者均按 group、preset、regions 逐步收集缺少的字段。basic 使用客户端自动测速，performance 使用现有综合优选，privacy 使用现有 AI 优选。regions 用 keep 保留，或传两位大写地区代码数组，影响此策略全部 AI 来源组。只读分支到离线编译为止，修改分支还会核对应用预览并要求授权。多个组同时调整优先使用批量向导，已有完整补丁时可继续用 groups 传给 policy.compile 和 policy.apply。
- 例如只检查「日常」的 Ai 组并允许日本，传 `{"intent":"policy.compile","input":{"subscription_name":"日常","group":"Ai","preset":"privacy","regions":["JP"]}}`。禁止把模板名自动拼入 include。引用和域名列表省略时保持不变，空列表表示清空。引用只能指向真实分组、同批新增分组或 DIRECT、REJECT。出现 unknown_group_reference 时按编号选择保留整组原有引用或替换指定错误项，仍然使用原工具和原编号。自引用和循环引用会被拒绝。
- 查询成功后可复用返回的 context.context_id，放在下一次支持此字段的 input 中。只在当前 MCP 进程和实例内有效，15 分钟过期。订阅、服务、云端 router_id 和本机 connection_id 分开绑定。切换目标时删除旧引用并显式指定新目标。引用不含授权。过期或歧义时按 next 重新查询确认。
- diff.changes 列出可安全展示的预期字段差异。phase 为 planned、pending、verified 或 unverified。只有 verified 可按 verification 中的回执或验收结果报告本步完成。未验证时不能宣称已生效。abbreviated=true 时仅有摘要。diff.recovery.available 为真时可按 intent 和 input 单独预览恢复，不能自动执行。有 check 时先按该查询核实最新回执。恢复配置无法找回被清除的历史数据。

## 条件、约束与状态

默认本机向导直接接收带条件的原话。仅需推荐或不确定意图时用 discover。核对用户的对象、顺序、条件及禁止事项。出现多目标或未识别的业务名称时让用户选择，不把未知名称替换成唯一目标。分组向导会核对实际组名，不能未经许可创建分组。

| 条件 | workflow.run 的 input.steps |
|---|---|
| 订阅下载失败才刷新 | `["subscription.verify",{"step":"subscription.refresh","when":"failure"}]` |
| 刷新成功后才验证 | `["subscription.refresh",{"step":"subscription.verify","when":"success"}]` |
| 按需升级，随后验证 | `[{"step":"server.upgrade","when":"needed"},"subscription.verify"]` |

- 普通字符串步骤在前一步完成或无需变更时继续。success 要求前置操作成功，前一步被跳过时会跳过该分支及其后续步骤。needed 仅用于首步服务升级，未知构建时停止。构建不同只允许进入预检和预览。
- failure 仅可紧随 subscription.verify 触发 subscription.refresh。明确返回 404、410 或已下载内容无法通过 YAML 配置检查时才预览。两种情况都可能返回 invalid_content，若用户只允许其中一种且无法区分，停下澄清。验证通过则跳过该分支及后续步骤。写入前再次核对，条件变化时停止。超时、认证错误、未知回执、发布失败和拒绝授权均不能触发此分支。
- 写操作可在 input.forbid 中列出禁止的副作用。restart 禁止重启或短暂中断，publish 禁止重发或替换内容，router 保护软路由及其登记和家庭排序，server 禁止修改服务端部署，write 禁止写入。other_subscriptions 会拦截预览中明确影响其他订阅的变更。约束仅适用于当前请求及其流程，不会成为全局设置。预览显示移除登记等间接影响时也会检查。
- 例如 `viawisp_plan({"intent":"workflow.run","input":{"id":"daily","steps":["subscription.verify",{"step":"subscription.refresh","when":"failure"}],"forbid":["router"]}})`。以 data.sequence.condition、skipped 和 message 为准，向用户说明已跳过的操作。
- transition 描述当前状态。awaiting_input 和 awaiting_selection 按提示澄清，ready_to_execute 在用户已要求执行时直接按 next 继续，awaiting_approval 需触发交互确认。polling 只查原编号，continuing 按 next 进入下一步，review 仅进行指示的核对或独立恢复预览。completed 表示该流程完成，stopped 表示停止。terminal=true 时不要继续该流程。
- 续接步骤须照抄 next.arguments，保留 anchor、订阅、条件、限制和顺序。只读步骤产生的续接引用在当前进程保留五分钟。写步骤的后续入口仅在原任务核验成功后开放，有效期随本机任务记录。transition_used 时查询原任务，禁止重建写操作。恢复或重试仍须遵守原要求并单独授权。

## 域名分流与 DNS

- 先核对订阅、当前策略和实际组名，区分单个主机和整个后缀。新分组先用 [分组向导](#连续操作与分组向导) 创建并验收。已有分组直接用 profile.patch，避免重传整份 groups 或 overrides。涉及共享策略时说明副本、绑定、历史和重新发布影响，按预览单独授权。服务缺少能力时单独预览升级。
- 只改一个主机可用 `viawisp_plan({"intent":"profile.patch","input":{"subscription_name":"日常","values":{"routing":{"exact":{"accounts.google.com":"Ai"}}}}})`。不自动开启 Google 预设，不改 Gmail、YouTube 或 DNS。按实际组名替换 Ai。
- routing.exact 精确匹配，routing.suffix 包含根域及子域。填写小写域名，不带协议、通配符、端口或路径。目标是已有分组、DIRECT 或 REJECT。按键合并，值设为 null 只移除该项并恢复下层规则。优先级为显式精确、显式后缀、业务模板、关键词和后续规则集。同层后缀优先匹配更具体的域名。
- 同一业务多个域名可用 `values.route_templates={"office":{"exact":{"login.example.org":"办公"},"suffix":{"docs.example.org":"办公"}}}`。模板名用 1–64 位英数字、下划线或连字符。按名称整体替换，先核对旧内容，删除用 `{"office":null}`。模板间不得重复定义同类同域规则。
- 仅在明确要求时改 DNS。routing.dns 用主机名或 +.example.org 指定代理分组，经 Google 和 Cloudflare 加密解析。google_access 控制 Google 登录、Gmail 和静态资源预设，google_dns 独立控制对应 DNS，未指定或设回 null 时跟随 google_access。说明提供商和出口，保留其他设置。
- 发布后用 `viawisp_status({"intent":"subscription.verify","input":{"subscription_name":"日常","route":{"domain":"accounts.google.com","target":"Ai"}}})`，只在 data.route_match 为 true 时报告该主机首条显式匹配已核实。data.google_access 仅表示五条 Google 分流及对应加密 DNS 均存在。客户端更新后再实测，不读取登录信息。

## 服务器应急节点

- 仅用支持应急功能的本机插件，先核对当前管理员实例。部署或接入时，可按用户要求给 server.setup 或 server.connect 传 emergency=true，完成后按 next 单独预览。启用会让所有当前及未来受管订阅消耗服务器流量，轮换或关闭会中断应急连接并使旧凭据失效。操作前说明范围并取得本人批准。
- 查询 `viawisp_status({"intent":"emergency.status"})`。enabled 表示配置，ready 表示内部监听，verified 表示当前检查结果。只在 enabled、ready、verified 都为真时报告入口握手已核实，不据此推断实际出口质量。旧版本需单独预览 server.upgrade。
- 开启 `viawisp_plan({"intent":"server.emergency","input":{"action":"enable"}})`。可在无订阅时使用。作用于当前实例的全部受管订阅，旧版未绑定订阅不变。每个链接凭据独立。轮换传 rotate，关闭传 disable。旧凭据失效后更新订阅，重新导出独立文件。只预览或未核实时不要重复执行。
- 内置 Caddy 复用 443。既有外部站点需将 /viawisp-emergency 的 WebSocket 请求转到本机 8767，禁止向公网开放内部端口。核验失败先查状态和网关配置，不能绕过插件修改服务器。
- 当 ready 为真而 verified 为假时，通过 `viawisp_plan({"intent":"server.emergency_gateway"})` 检查已绑定实例的 Nginx。只为专用 HTTPS 站点补缺失的转发。旧域名解析失败时可改用同一实例已核实的管理别名。先说明域名变化、备份、重载、容器重建和中断风险，取得本人单独批准。重载前备份站点，本机握手失败自动回滚。公网未核实时复查 emergency.status，禁止重放。站点备份与数据库快照分开，不能用 server.restore 恢复站点。
- 入口通过后核实 subscription.verify，再按需单独预览 device.probe，传 mode=network 及实际应急节点名。确认后只在本机检测，按 sample.network 的有效样本报告结果。
- 核验通过后提醒刷新客户端，保持「自动切换」，手动固定线路时可直接选「🆘 Viawisp 应急节点」。无机场时管理员可运行 `viawisp` 选择「导出独立应急节点」。文件含凭据，Agent 不得读取、粘贴或转发。局域网策略回退仍用 viawisp recover。

## 套餐显示

- 查询时注明采集时间和缓存状态。标签对订阅持有人可见，预警仅显示在名称中。
- 只读查询用 `viawisp_status({"intent":"subscription.quota","input":{"subscription_name":"日常"}})`。返回该订阅各来源最近采集的 `state`、`fetched_at`、`remaining_bytes`、`remaining_percent`、`expires_at` 和 `seconds_to_expiry`。时间戳单位为秒，流量按 1024 换算。缺失表示未知，不要将流量重置日期当作到期日期。
- 修改用 `viawisp_plan({"intent":"profile.patch","input":{"subscription_name":"日常","values":{"quota_label":{"mode":"both","position":"suffix","warn_days":3,"warn_percent":10}}}})`。示例为默认值，只传变化字段。模式支持 both、traffic、days、off，位置支持 prefix、suffix。预警天数为 0–365 的整数，百分比为 0–100 的整数。
- 每个来源仅标注最终节点列表中的首个有效节点。调整并重新生成订阅后，提醒用户刷新客户端。按名称记忆的手动选择可能因标签变化而丢失。
