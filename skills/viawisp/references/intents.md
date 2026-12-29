# Viawisp 意图索引

由 npm run docs:generate 从当前 MCP 注册表生成。问号表示可选，方括号表示列表。精确限制和默认值以 discover 指定 intent 后返回的 input 为准。

## 分组模板

| preset | 名称 | 场景 | 必需能力 | 使用范围 |
|---|---|---|---|---|
| basic | 客户端自动测速 | basic | client_http | 各终端按自身网络测速。新增组默认容差 50 毫秒。 |
| performance | 服务端综合优选 | auto | network | 沿用服务器自动切换排序和客户端故障切换，服务器延迟不能代表家庭网络。 |
| privacy | AI 优选 | ai | network, chatgpt | 沿用 AI 优选规则，允许地区作用于当前策略全部 AI 来源组，不按地区顺序排序。 |

## 按需说明

viawisp_discover 传 intent 为 `help` 可列出主题。

- `help.wizard` 向导与纠错
- `help.policy` 分组与编译
- `help.subscription` 订阅与机场
- `help.sequence` 条件与连续任务
- `help.server` 服务部署与授权
- `help.router` 采集与软路由
- `help.recovery` 恢复与验收

## viawisp_discover

request 只推荐入口，保留条件，去除链接或凭证。空参数发现环境。intent 查单项格式，help 查说明目录，help.policy 查分组向导。

参数 `intent? string, local_only? boolean, request? string`

## viawisp_status

只读查询。subscription.health 综合检查订阅、机场缓存和软路由同步，subscription.quota 查询各机场余量和到期时间，subscription.verify 验证下载，policy.compile 编译单组，policy.batch.compile 编译多组。按 workflow_id 查任务，空参数列任务与草稿。详情按 more。

参数 `intent? string, input? object, workflow_id? string`

| intent | input |
|---|---|
| `client` | `{}` |
| `device` | `id? string, subscription_name? string, context_id? string` |
| `emergency.status` | `{}` |
| `history` | `id? string, subscription_name? string, context_id? string` |
| `interaction.check` | `test? boolean` |
| `job` | `id string` |
| `monitor` | `id? string, subscription_name? string, context_id? string` |
| `network` | `id? string, subscription_name? string, router_id? string, context_id? string` |
| `policy.batch.compile` | `id? string, subscription_name? string, requested? [{name string, preset basic / performance / privacy, allowed_regions? [string], region_only? true}], context_id? string` |
| `policy.compile` | `id? string, subscription_name? string, group? string, create? boolean, preset? basic / performance / privacy, regions? keep 或 [string], include? [string], domains? [string], region_only? true, groups? [{name string, preset basic / performance / privacy, create? boolean, allowed_regions? [string], include? [string], domains? [string]}], context_id? string` |
| `policy.templates` | `{}` |
| `profile` | `id? string` |
| `receipt` | `id string` |
| `receipts` | `{}` |
| `router.discover` | `local_only? boolean, cloud_only? boolean` |
| `router.status` | `connection_id? string, router_id? string, view? scenes / rank / priority / selection / collection, hours? integer, include_names? boolean, context_id? string` |
| `server` | `domain? string, ssh? {host string, user? string, port? integer, sudo? boolean}, context_id? string` |
| `source` | `id? string` |
| `subscription` | `id? string, subscription_name? string, context_id? string` |
| `subscription.health` | `id? string, subscription_name? string, context_id? string` |
| `subscription.quota` | `id? string, subscription_name? string, context_id? string` |
| `subscription.schedule` | `id? string, subscription_name? string, context_id? string` |
| `subscription.verify` | `id? string, subscription_name? string, route? {domain string, target string}, context_id? string` |
| `versions` | `scope? server / router / all, context_id? string` |
| `workflow.detail` | `detail_id string` |
| `workflow.latest` | `scope? server / router / all, upgrade? boolean` |

## viawisp_diagnose

只读诊断。network 按 input.subscription_name 查询已有采集，不启动探测。同名按 workflow_id 和编号继续。

参数 `intent? string, input? object, workflow_id? string`

| intent | input |
|---|---|
| `client` | `{}` |
| `device` | `id? string, subscription_name? string, context_id? string` |
| `emergency.status` | `{}` |
| `history` | `id? string, subscription_name? string, context_id? string` |
| `interaction.check` | `test? boolean` |
| `job` | `id string` |
| `monitor` | `id? string, subscription_name? string, context_id? string` |
| `network` | `id? string, subscription_name? string, router_id? string, context_id? string` |
| `policy.batch.compile` | `id? string, subscription_name? string, requested? [{name string, preset basic / performance / privacy, allowed_regions? [string], region_only? true}], context_id? string` |
| `policy.compile` | `id? string, subscription_name? string, group? string, create? boolean, preset? basic / performance / privacy, regions? keep 或 [string], include? [string], domains? [string], region_only? true, groups? [{name string, preset basic / performance / privacy, create? boolean, allowed_regions? [string], include? [string], domains? [string]}], context_id? string` |
| `policy.templates` | `{}` |
| `profile` | `id? string` |
| `receipt` | `id string` |
| `receipts` | `{}` |
| `router.diagnose` | `connection_id? string, ssh? {host string, user? string, port? integer, host_key_alias? string}, router_id? string, check_service? boolean, compare_service? boolean, trace_service? boolean, test_resolvers? boolean, verify_subscription? boolean, context_id? string` |
| `server` | `domain? string, ssh? {host string, user? string, port? integer, sudo? boolean}, context_id? string` |
| `source` | `id? string` |
| `subscription` | `id? string, subscription_name? string, context_id? string` |
| `subscription.health` | `id? string, subscription_name? string, context_id? string` |
| `subscription.quota` | `id? string, subscription_name? string, context_id? string` |
| `subscription.schedule` | `id? string, subscription_name? string, context_id? string` |
| `subscription.verify` | `id? string, subscription_name? string, route? {domain string, target string}, context_id? string` |
| `versions` | `scope? server / router / all, context_id? string` |
| `workflow.detail` | `detail_id string` |
| `workflow.latest` | `scope? server / router / all, upgrade? boolean` |

## viawisp_plan

简易向导首选 {"input":"用户原话"}。逐轮只传一句话、编号或回答，保留条件，不传链接或凭证。支持继续、返回上一步、选错了、取消、恢复草稿。只查或预览，不能执行。

参数 `intent? string, input? string 或 object, workflow_id? string`

| intent | input |
|---|---|
| `auth.migrate` | `forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `client.enable` | `id string, role? read / manage, days? integer, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `client.revoke` | `id string, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `client.rotate` | `id string, role? read / manage, days? integer, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `device.disable` | `id? string, subscription_name? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `device.enable` | `id? string, subscription_name? string, network? string, minutes? integer, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `device.probe` | `id? string, subscription_name? string, mode network / download / youtube / both, node? string, video? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `device.run` | `id? string, subscription_name? string, network? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `monitor.patch` | `id? string, subscription_name? string, values {ai_monitor? boolean, auto_monitor? string 或 null, auto_monitor_ms? integer 或 null}, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `policy.apply` | `id? string, subscription_name? string, groups [{name string, preset basic / performance / privacy, create? boolean, allowed_regions? [string], include? [string], domains? [string]}], forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `policy.batch` | `id? string, subscription_name? string, requested? [{name string, preset basic / performance / privacy, allowed_regions? [string], region_only? true}], forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `policy.wizard` | `id? string, subscription_name? string, group? string, create? boolean, preset? basic / performance / privacy, regions? keep 或 [string], include? [string], domains? [string], region_only? true, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `profile.create` | `id string, values object, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `profile.patch` | `id? string, subscription_name? string, values object, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `profile.remove` | `id string, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `router.collection` | `router_id? string, mode? standard / latency / paused, seconds? 300 或 360, report_choices? boolean, video_probe? boolean, download_probe? boolean, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.connectivity` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.enable` | `connection_id? string, kind? youtube / ps5, verified? true, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.install` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.link` | `ssh? {host string, user? string, port? integer, host_key_alias? string}, subscription_id? string, subscription_name? string, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `router.optimize_ps5` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.optimize_youtube` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.prepare` | `connection_id? string, options? {youtube? {nodes? [integer], height? 1080 或 2160, streams? integer}, ps5? {nodes? [integer], device? string, game? string, region? string, destination? string, port? integer, echo? string, echo_port? integer}}, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.prioritize` | `router_id? string, kind? youtube / ps5, verified? true, layout? flat / nested, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.refresh` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.reschedule` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.setup` | `ssh? {host string, user? string, port? integer, host_key_alias? string}, subscription_id? string, subscription_name? string, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `router.sync` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.test` | `connection_id? string, kind? youtube / ps5, videos? [string], forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.uninstall` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.unprioritize` | `router_id? string, kind? youtube / ps5, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.unsync` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.upgrade` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `server.backup` | `domain? string, ssh? {host string, user? string, port? integer, sudo? boolean}, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `server.connect` | `domain? string, onboard? true, emergency? true, method? saved / file / service_ssh, service_ssh? {host string, user? string, port? integer, sudo? boolean}, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `server.emergency` | `action enable / rotate / disable, domain? string, onboard? true, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `server.emergency_gateway` | `forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `server.pair` | `ssh {host string, user? string, port? integer, sudo? boolean}, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `server.repair` | `domain? string, ssh? {host string, user? string, port? integer, sudo? boolean}, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `server.setup` | `domain? string, ssh? {host string, user? string, port? integer, sudo? boolean}, proxy? external / caddy, onboard? true, emergency? true, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `server.site` | `domain string, ssh {host string, user? string, port? integer, sudo? boolean}, service nginx / caddy, accept_acme_terms boolean, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `server.upgrade` | `domain? string, ssh? {host string, user? string, port? integer, sudo? boolean}, when? needed, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `source.add` | `id? string, subscription_name? string, values? {source_id string} 或 {source_id string, name string, handle string}, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `source.detach` | `id? string, subscription_name? string, values? {source_id string}, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `source.diagnose` | `id? string, subscription_name? string, source_id? string, source_name? string, local? true, connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `source.import` | `id string, values {name string, handle string}, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `source.remove` | `id string, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `subscription.bind` | `id? string, subscription_name? string, values? {profile string}, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `subscription.create` | `id? string, values? {name string}, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `subscription.edit` | `id? string, subscription_name? string, values? {name? string, paused? boolean}, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `subscription.refresh` | `id? string, subscription_name? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `subscription.remove` | `id? string, subscription_name? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `subscription.setup` | `domain? string, source_id? string, source_name? string, handle? string, profile_id? string, forbid? [restart / publish / router / server / write / other_subscriptions]` |
| `subscription.unbind` | `id? string, subscription_name? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `workflow.resume` | `task_id string` |
| `workflow.run` | `id? string, subscription_name? string, steps [server.upgrade / subscription.verify / source.cleanup / source.add / subscription.autoname / subscription.refresh 或 {step server.upgrade / subscription.verify / source.cleanup / source.add / subscription.autoname / subscription.refresh, when success / failure / needed}], ssh? {host string, user? string, port? integer, sudo? boolean}, source_id? string, addition? new 或 {source_id string}, source_name? string, handle? string, anchor? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |

## viawisp_recover

预览恢复。undo 用回执，subscription.rollback 用版本，server.restore 用快照。

参数 `intent? string, input? object, workflow_id? string`

| intent | input |
|---|---|
| `router.pause` | `connection_id? string, kind? youtube / ps5, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.remove` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.restore_connectivity` | `connection_id? string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `router.rollback` | `connection_id? string, kind? youtube / ps5, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `server.restore` | `domain? string, ssh? {host string, user? string, port? integer, sudo? boolean}, backup string, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `subscription.rollback` | `id? string, subscription_name? string, values {version integer}, forbid? [restart / publish / router / server / write / other_subscriptions], context_id? string` |
| `undo` | `id string, forbid? [restart / publish / router / server / write / other_subscriptions]` |

## viawisp_execute

按原预览执行。standard 可直接调用，high 将请求交互确认。服务维护提交到后台，running 时按 next 查询原任务。超时用 status 查原编号，禁止重发。

参数 `workflow_id string, confirm true`
