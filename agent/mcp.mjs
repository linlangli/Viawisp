import { registerWorkflows } from './workflow.mjs'
import { registerServers } from './servers.mjs'
import { registerTasks } from './tasks.mjs'
import { run } from './client.mjs'
import { readFileSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const server = new McpServer({ name: 'viawisp', version })

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const name = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/)
const request_id = id.optional().describe('同一创建或更新请求重试时复用，其他请求不可共用')
const profile = z.object({ id, name, sources: z.array(id).min(1) }).passthrough()
const read = { readOnlyHint: true }
const workflow = !process.argv[3]
const guided = process.argv[3] === '--guided'
const tasksOnly = process.argv[3] === '--tasks'
function tool(command, description, fields = {}, options = () => ({}), annotations = {}) {
  if (workflow || guided || tasksOnly) return
  const parts = command.split(' ')
  server.registerTool(parts.join('_'), {
    description, inputSchema: z.strictObject(fields), annotations
  }, (args, { signal }) => {
    const opts = options(args)
    const positional = args.id && !opts.data ? [...parts, args.id] : parts
    return run(positional, opts, signal)
  })
}

const services = new Map()
if (!guided) registerServers(workflow || tasksOnly ? null : server, run, services)
if (workflow) registerWorkflows(server,run,services)
else registerTasks(server, run, {services,mode:guided?'guided':tasksOnly?'tasks':'full'})
tool('auth migrate', '验证旧版密钥并迁入本机凭证存储，保留已有地址')
tool('profile remove', '删除未绑定且无活动任务的策略', { id, confirm: z.literal(true) })
tool('subscription edit', '改名或暂停、恢复订阅，保留链接', {
  id, name: name.optional(), paused: z.boolean().optional()
}, data => ({ data }))
tool('subscription remove', '永久删除指定订阅及历史，原链接立即失效。须明确获准', {
  id, confirm: z.literal(true)
}, undefined, { destructiveHint: true })
tool('auth status', '查看本机服务器地址和两种密钥的配置状态，不联网、不显示密钥', {}, undefined, read)
tool('server remote_mcp_status', '通过本机 HTTPS 管理员连接查询旧版共享凭证状态和远程 MCP 地址。独立客户端用 viawisp_status 的 client 任务', {}, undefined, read)
tool('server remote_mcp_configure', '仅管理旧版共享凭证，优先使用 client.enable 独立授权。启用或轮换会覆盖本机剪贴板，轮换和撤销会使使用旧共享凭证的客户端失效。先核对地址并取得明确同意。', {
  endpoint: z.string().url().startsWith('https://').describe('原样使用 server_remote_mcp_status 返回的 endpoint'),
  action: z.enum(['enable', 'rotate', 'revoke']),
  confirm: z.literal(true)
}, data => ({ data }), { destructiveHint: true })
tool('doctor', '检查 v2 管理 API 连通性', {}, undefined, read)
tool('source list', '列出来源 ID 和名称', {}, undefined, read)
tool('source apply', '兼容接口，仅用于明确授权的旧客户端。优先使用 viawisp import-source 后用 source.import，避免地址进入工具记录。',
  { id, name, url: z.string().url().startsWith('https://') }, data => ({ data }))
tool('source remove', '删除未被使用的机场来源', { id })
const origin = z.enum(['local', 'server']).default('local')
tool('capability catalog', '查看全部场景与采集能力的关联，包括设备、客户端与路由器。仅声明支持范围，不表示已启用', { origin }, data => ({ data }), read)
tool('capability scenes', '列出业务场景、必需和可选能力、执行位置', { origin }, data => ({ data }), read)
tool('capability scene', '按场景 ID 查询依赖、采集位置和指标类型，不发起测量', { origin, id }, data => ({ data }), read)
tool('capability list', '按来源列出完整能力目录。server_metric 表示服务器引擎可采集，目录声明不表示已启用。', { origin }, data => ({ data }), read)
tool('capability describe', '查询引擎、设备、客户端和软路由能力的执行位置、成本及指标。实际采集状态用 task.action=network。', { id, origin }, data => ({ data }), read)
tool('profile list', '列出策略配置', {}, undefined, read)
tool('profile get', '读取完整策略，修改前保留未涉及的字段', { id }, undefined, read)
tool('profile metrics', '读取服务器路径的节点、套餐和历史测量值，不能代表设备延迟', { id }, undefined, read)
tool('subscription measurements', '读取本机该订阅的测速记录，按时间倒序返回', { id }, undefined, read)
tool('subscription device', '设备网络测速。run 单次测速并上传，enable 开启定时任务，disable 停止，status 本机状态，list 列出设备和网络，ranking 查看整轮排名，metrics 查询指定设备网络的各节点测量和过期状态。测速消耗流量，需用户同意。', {
  id, action: z.enum(['enable', 'disable', 'run', 'status', 'list', 'ranking', 'metrics']),
  network: id.optional().describe('默认按网关自动识别，可指定固定网络代号。查排名或指标时必填'),
  device: id.optional(), minutes: z.number().int().min(5).max(1440).optional(),
  confirm: z.literal(true).optional()
}, data => ({ data }))
tool('profile validate', '校验完整策略并返回展开的分组，不保存。新版服务新建时默认基础模式，groups=basic 显式重建四组', { profile }, a => ({ data: a.profile }), read)
tool('profile apply', '整体保存策略，会影响后续定时更新。修改前先获取完整策略，groups=basic 会重置分组', { profile }, a => ({ data: a.profile }))
tool('profile preview', '对已保存策略提交真实检测任务，不发布。用 job_status 查询', { id })
tool('profile migrate', '迁移本地配置。默认仅检查，dry_run=false 会上传来源凭据和策略',
  { id, dry_run: z.boolean().default(true) }, a => ({ flags: a.dry_run ? ['--dry-run'] : [] }))
tool('subscription list', '列出订阅及绑定状态，不含下载令牌', {}, undefined, read)
tool('subscription probe', 'list 只读取当前发布的节点名、可见分组、隐藏组数、业务组结构与节点顺序（service_groups）和内容摘要。其余模式仅用户明确要求并传 confirm=true 时使用，指定完整节点名，在本机逐个测速或实播，会消耗流量。', {
  id, mode: z.enum(['list', 'network', 'download', 'youtube', 'both']),
  node: z.string().min(1).max(512).optional(),
  upload: z.boolean().optional().describe('默认仅本机保存，明确同意上传本次测量后传 true 和 confirm=true'),
  network: id.optional().describe('可选固定网络代号'), confirm: z.literal(true).optional(),
  video: z.string().regex(/^[a-zA-Z0-9_-]{11}$/).optional()
}, data => ({ data }))
tool('subscription create', '提交创建独立订阅任务，返回 job',
  { profile: id, name, request_id }, a => ({ flags: ['--profile', a.profile, '--name', a.name], request_id: a.request_id }))
tool('subscription bind', '绑定策略并接管旧订阅更新', { id, profile: id }, a => ({ flags: ['--profile', a.profile] }))
tool('subscription unbind', '解除绑定并取消待处理的更新', { id })
tool('subscription update', '更新指定订阅。v2 返回 job，旧版可能在本机执行',
  { id, request_id }, a => ({ request_id: a.request_id }))
tool('subscription url', '返回包含下载令牌的私密地址，仅在用户需要地址时调用', { id }, undefined, read)
tool('subscription export', '导出到新的本地 YAML 文件，含节点凭据。默认写入 Viawisp 脚本目录',
  { id, output: z.string().regex(/^\/[^\0\r\n]+\.ya?ml$/i).optional() },
  a => ({ flags: a.output ? ['-o', a.output] : [] }))
tool('job status', '查询异步任务状态和结果，id 为 job 编号', { id }, undefined, read)
tool('history list', '列出指定订阅的已发布版本', { id }, undefined, read)
tool('rollback', '恢复订阅的指定版本，不改变策略和定时计划',
  { id, version: z.number().int().positive() }, a => ({ flags: ['--version', String(a.version)] }))

await server.connect(new StdioServerTransport())
