import { registerServers } from './servers.mjs'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const cli = fileURLToPath(new URL('../bin/viawisp.rb', import.meta.url))
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const server = new McpServer({ name: 'viawisp', version })

// Keep the Ruby client responsible for settings, credentials and v1 compatibility.
function run([resource, ...args], { flags = [], data, request_id } = {}, signal) {
  // Some stdio clients omit the locale. Ruby still needs UTF-8 for Chinese names.
  const env = { ...process.env, LC_ALL: 'en_US.UTF-8' }
  delete env.PILOT_REQUEST_ID
  if (request_id) env.PILOT_REQUEST_ID = request_id
  if (data) flags.push('--file', '-')
  return new Promise(resolve => {
    const child = execFile(cli, [resource, ...flags, '--', ...args],
      { env, signal, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        let value
        try {
          value = JSON.parse(stdout)
        } catch {
          // Never forward stderr, raw output or an exception containing argv.
          value = { error: 'CLI 未返回有效结果，请检查 Ruby 环境和任务状态。' }
        }
        resolve({
          isError: Boolean(error || value?.error),
          content: [{ type: 'text', text: JSON.stringify(value) }],
          structuredContent: { result: value }
        })
      })
    child.stdin.on('error', () => {}) // An early CLI exit is reported above.
    child.stdin.end(data && JSON.stringify(data))
  })
}

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const name = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/)
const request_id = id.optional().describe('同一创建或更新请求重试时复用，其他请求不可共用')
const profile = z.object({ id, name, sources: z.array(id).min(1) }).passthrough()
const read = { readOnlyHint: true }
function tool(command, description, fields = {}, options = () => ({}), annotations = {}) {
  const parts = command.split(' ')
  server.registerTool(parts.join('_'), {
    description, inputSchema: z.strictObject(fields), annotations
  }, (args, { signal }) => {
    const opts = options(args)
    const positional = args.id && !opts.data ? [...parts, args.id] : parts
    return run(positional, opts, signal)
  })
}

registerServers(server, run)
tool('auth migrate', '验证旧版密钥并迁入本机凭证存储，保留已有地址')
tool('profile remove', '删除未绑定且无活动任务的策略', { id, confirm: z.literal(true) })
tool('subscription edit', '改名或暂停、恢复订阅，保留链接', {
  id, name: name.optional(), paused: z.boolean().optional()
}, data => ({ data }))
tool('subscription remove', '永久删除指定订阅及历史，原链接立即失效。须明确获准', {
  id, confirm: z.literal(true)
}, undefined, { destructiveHint: true })
tool('auth status', '查看本机服务器地址和两种密钥的配置状态，不联网、不显示密钥', {}, undefined, read)
tool('doctor', '检查 v2 管理 API 连通性', {}, undefined, read)
tool('source list', '列出来源 ID 和名称', {}, undefined, read)
tool('source apply', '新建或替换机场来源。注意工具参数可能被记录。',
  { id, name, url: z.string().url().startsWith('https://') }, data => ({ data }))
tool('source remove', '删除未被使用的机场来源', { id })
const origin = z.enum(['local', 'server']).default('local')
tool('capability list', '获取本机插件或已连接服务器注册的采集能力与指标类型，不执行测速', { origin }, data => ({ data }), read)
tool('capability describe', '查询指定能力的适用对象、执行位置和指标类型', { id, origin }, data => ({ data }), read)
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
tool('subscription probe', '本机按节点采集下载速度和 YouTube 实播。list 列出节点，其余模式指定完整节点名，每次测一个节点，会消耗流量。', {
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
