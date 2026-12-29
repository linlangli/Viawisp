import { sceneKinds } from './catalog.mjs'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { inspectOpenClash } from './openclash.mjs'
import { ssh } from './ssh.mjs'

// A dual-homed router may already have a trusted identity under its other interface.
const routerSsh = ssh.extend({
  host_key_alias: ssh.shape.host.optional().describe('仅限同一软路由已核验的另一接口的主机密钥别名。保持严格校验。')
}).strict()
export const target = routerSsh.omit({ sudo: true }).strict()
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const key = z.string().regex(/^[a-f0-9]{24}$/)
const name = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)
const record = z.strictObject({ version: z.literal(1), service: key, ssh: target, subscription_id: id })
const confirm = z.literal(true).describe('只在用户已授权该项本机记录操作后传入')
const blocked = (reason, message) => ({ status: 'blocked', reason, next: { kind: 'stop', message } })
const ask = (reason, message, fields = {}) => ({ status: 'input', reason, next: { kind: 'ask', message, ...fields } })
const done = (status, message, fields = {}) => ({ status, ...fields, next: { kind: 'done', message } })
export const safeName = value => typeof value === 'string' && name.safeParse(value).success &&
  !/(:\/\/|@|[a-zA-Z0-9_-]{32,})/.test(value) ? value : '名称已隐藏'

// Exclusive creation prevents a second Agent from silently replacing an existing association.
export function connections(home, service) {
  const dir = join(home, '.config', 'viawisp', 'openclash')
  const filename = code => join(dir, key.parse(code) + '.json')
  const codeFor = ssh => digest([service, ssh])
  function check(path, directory = false) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return false
    if (!(directory ? stat.isDirectory() : stat.isFile()) || stat.uid !== process.getuid() ||
        (stat.mode & 0o077) || (!directory && stat.size > 4096)) throw Error('unsafe_record')
    return true
  }
  function get(code) {
    if (!check(dir, true) || !check(filename(code))) return
    const data = record.parse(JSON.parse(readFileSync(filename(code), 'utf8')))
    if (data.service === service && codeFor(data.ssh) === code) return data
  }
  return {
    codeFor, get,
    list() {
      if (!check(dir, true)) return []
      const result = []
      for (const file of readdirSync(dir)) {
        if (!/^[a-f0-9]{24}\.json$/.test(file)) continue
        const connection_id = file.slice(0, 24)
        const item = get(connection_id)
        if (item) result.push({ connection_id, ssh: item.ssh, subscription_id: item.subscription_id })
      }
      return result
    },
    save(ssh, subscription_id) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      check(dir, true)
      const code = codeFor(ssh)
      const data = record.parse({ version: 1, service, ssh, subscription_id })
      writeFileSync(filename(code), JSON.stringify(data), { mode: 0o600, flag: 'wx' })
      if (get(code)?.subscription_id !== subscription_id) throw Error('unverified')
    },
    forget(code) {
      if (!get(code)) return false
      unlinkSync(filename(code))
      return !get(code)
    }
  }
}

const issues = {
  unknown_host_key: '在本机通过可信渠道核对路由器 SSH 指纹并建立信任。不要跳过校验。',
  host_key_changed: '主机密钥已变化。停止并由设备所有者核实，保留原有信任记录。',
  authentication_failed: '请在本机核对 SSH 别名、账号、端口和已授权的公钥。不要在对话中发送密码或密钥。',
  missing_config: '请在 OpenClash 界面确认已选择并启用支持的 YAML 配置。',
  runtime_not_matched: '未匹配使用该配置的内核进程。请核对 OpenClash 运行状态及配置路径。',
  runtime_changed: '检查期间配置或内核发生变化。待稳定后重新预检一次。',
  inspect_failed: '读取失败。请核对 OpenClash、UCI、Ruby、ruby-yaml 和配置读取权限。',
  ssh_or_command_failed: '请核对路由器管理路径、SSH 和路由器 Ruby 环境。',
  invalid_report: '检查结果不兼容，请核对本机 Ruby、插件和内核版本。'
}

// Recompute the plan on save. No session cache, private URLs or model-generated configuration.
export function openClashWorkflow({ run, inspect = inspectOpenClash, home = homedir(), onVerified, onMismatch, onRuntimeMismatch, identities = true,
  allowHistory = !onVerified }) {
  return async function workflow(action, args, signal) {
    const showNames = action === 'selection' && args.include_names !== false
    if (action === 'selection' && !args.connection_id) return blocked('unknown_connection','请选择本机已关联的软路由。')
    const read = async (command, data) => {
      const res = await run(command.split(' '), { data }, signal)
      if (!res.isError) return res.structuredContent?.result
    }
    const auth = await read('auth status')
    if (!auth) return blocked('client_unavailable', '请检查本机 Ruby 和 Viawisp 凭证存储。')
    if (auth.migration_pending) return blocked('migration_pending', '先核实服务根地址，再按凭证迁移流程处理。')
    if (!auth.url) return ask('service_required', '请提供已有 Viawisp 服务的 HTTPS 根地址。仅查看软路由可用 openclash_inspect。')
    if (auth.v1 || !auth.admin) return blocked('service_access', '关联需要已接入的 v2 管理员权限。仅查看软路由可用 openclash_inspect。')
    const service = digest(auth.url)
    const store = connections(home, service)
    if (action === 'forget') {
      if (existsSync(join(home, '.config/viawisp/collectors', args.connection_id, 'enabled.json'))) {
        return blocked('collector_enabled', '该关联仍有后台采集任务，请先停用再移除。')
      }
      if (!store.forget(args.connection_id)) return blocked('unknown_connection', '未找到此服务下的记录，请重新列出关联。')
      return done('forgotten', '已移除本机关联。路由器、订阅、凭证和定时计划均未更改。')
    }
    if (args.connection_id && (args.ssh || args.subscription_id || args.subscription_name)) {
      return blocked('ambiguous_target', '复查仅传 connection_id。新接入请传 ssh 和可选的订阅名称或 ID。')
    }
    if (args.subscription_name && args.subscription_id) return blocked('ambiguous_subscription', '请只传一个订阅名称或 ID。')
    if (!args.ssh && !args.connection_id) {
      const existing = store.list().filter(item => !args.subscription_id || item.subscription_id === args.subscription_id)
      const inputs = args.subscription_id ? { subscription_id: args.subscription_id }
        : args.subscription_name ? { subscription_name: safeName(args.subscription_name) } : {}
      return ask('router_required', '请选择已有记录或提供已授权软路由的 SSH 别名或地址、账号和非默认端口。', {
        service:auth.url,
        connections: existing, tool: 'openclash_plan', arguments: inputs
      })
    }
    const connection_id = args.connection_id || store.codeFor(args.ssh)
    const saved = store.get(connection_id)
    if (args.connection_id && !saved) return blocked('unknown_connection', '当前服务下无此关联。请重新选择软路由。')
    const router = saved?.ssh ?? args.ssh
    const health = await read('doctor')
    if (health?.api !== 2) return blocked('service_unavailable', '请恢复已有服务的管理连接。不要部署新实例。')
    const rows = await read('subscription list')
    if (!Array.isArray(rows)) return blocked('subscriptions_unavailable', '暂时无法读取订阅，请核对权限与连接。')
    const options = rows.filter(row => id.safeParse(row?.id).success).map(row => ({
      id: row.id, name: safeName(row.name), active: row.paused === 0 && id.safeParse(row.pid).success
    }))
    if (!options.length) return blocked('no_subscriptions', '当前服务没有可核对的订阅。请先确认服务和订阅。')
    const selected = args.subscription_id ?? (args.subscription_name ? null : saved?.subscription_id)
    const matches = selected ? rows.filter(row => row.id === selected)
      : args.subscription_name ? rows.filter(row => row.name === args.subscription_name) : rows
    if (matches.length !== 1 || !id.safeParse(matches[0]?.id).success) {
      if (action === 'save') return blocked('plan_changed', '预检的订阅已变化，未保存。请重新核对。')
      if (saved && !args.subscription_name) return blocked('saved_subscription_changed', '已有记录的订阅已变化，请核实原绑定。')
      return ask('choose_subscription', '请选择要核对的订阅。重名时按 ID 区分。', {
        choices: options, tool: 'openclash_plan', arguments: { ssh: router }
      })
    }
    const sub = matches[0]
    if (saved && saved.subscription_id !== sub.id) return blocked('association_conflict', '该目标已关联其他订阅。请核对记录，未覆盖。')
    if (sub.paused !== 0) return blocked('subscription_inactive', '所选订阅已暂停或状态未知，未恢复或更改订阅。')
    if (!id.safeParse(sub.pid).success) return blocked('subscription_unbound', '订阅未绑定策略。请先核实原有发布方式。')
    let report
    try {
      report = await inspect(router, signal)
    } catch (error) {
      const reason = Object.hasOwn(issues, error.message) ? error.message : 'ssh_or_command_failed'
      return blocked(reason, issues[reason])
    }
    if (report.error) {
      const reason = Object.hasOwn(issues, report.error) ? report.error : 'inspect_failed'
      return blocked(reason, issues[reason])
    }
    if (!report.proxies_read || !report.rules_read || !report.core || !report.mode) {
      return blocked('controller_unavailable', '实时数据不完整。请核对路由器上的 curl 和本机回环控制器。不要向公网开放控制器。')
    }
    if (!report.source_digest) return blocked('missing_digest', '路由器未返回文件摘要，请检查 sha256sum。')
    let publication = await read('subscription probe', { id: sub.id, mode: 'list', ...(onVerified && identities && !showNames && {identities:true}) })
    if (!publication?.digest || !Array.isArray(publication.nodes)) return blocked('publication_unavailable', '未获取有效发布版本，请核对发布状态。')
    if (publication.digest !== report.source_digest && allowHistory && health.router_history === 1) {
      const names = showNames && health.router_snapshot_names === 1
      const match = await read('subscription router',{action:'match',service:auth.url,subscription_id:sub.id,digest:report.source_digest,
        ...(names && {include_names:true})})
      if (match?.matched && match.digest===report.source_digest && (match.edition===true || Number.isSafeInteger(match.version) && match.version>0) &&
          match.count===report.source_nodes && match.count>0 && match.count<=2000) {
        publication={digest:match.digest,version:match.version,edition:match.edition===true,count:match.count}
        if (names && Array.isArray(match.nodes) && match.nodes.length===match.count) publication.nodes=match.nodes
      }
    }
    if (publication.digest !== report.source_digest && saved && action==='plan')
      onMismatch?.({report,publication,publishedAt:sub.updated_at,facts:{service:auth.url,ssh:router,subscription_id:sub.id}})
    if (publication.digest !== report.source_digest) return blocked('version_mismatch', '源文件与当前发布内容不一致。请核对订阅和更新方式，未覆盖配置。')
    const live = report.runtime
    if (report.flags.enable !== true || report.mode !== 'rule' || live.providers || live.chained ||
        !live.nodes || report.source_nodes !== (publication.count ?? publication.nodes.length) || live.nodes !== report.source_nodes ||
        live.active_nodes !== live.nodes || live.aligned_nodes !== live.nodes) {
      if(saved&&action==='plan'&&report.mode==='rule'&&report.flags.enable===true&&
          !live.providers&&!live.chained&&live.nodes&&live.active_nodes!=null)
        onRuntimeMismatch?.({report,publishedAt:sub.updated_at,current:!publication.edition&&!publication.version})
      return blocked('runtime_unverified', '暂未验证此运行模式或节点映射。请通过 openclash_inspect 检查内核、节点提供者、链式代理及覆写。')
    }
    const finalAuth = await read('auth status')
    if (!finalAuth?.admin || finalAuth.url !== auth.url || finalAuth.migration_pending || finalAuth.v1 || signal?.aborted) {
      return blocked('context_changed', '检查期间服务或权限发生变化，请重新预检。')
    }
    const scope = { service: auth.url, ssh: router, subscription_id: sub.id, subscription_name: safeName(sub.name) }
    const facts = { ...scope, openclash: report.openclash, core: report.core, nodes: live.active_nodes,
      source_matches: !publication.version && !publication.edition, source_version:publication.version ?? null,
      auto_update: report.flags.auto_update, udp_declared: live.udp_capable,
      url_test_groups: live.groups.filter(g => g.type === 'url-test').length,
      viawisp_auto_routing_supported: health.router_scenes === 1 && report.router_collector === true ? null : false,
      routing_preflight:health.router_scenes === 1 ? 'openclash_policy_plan' : null }
    const revision = digest([hostname(), home, scope, sub.pid, report.source_digest, publication.version, report.core, report.openclash, report.flags, live.rules])
    const notice = publication.edition ? '软路由与已验证的家庭排序订阅快照一致，保留运行配置。' : publication.version ? '软路由与同一订阅的历史版本 ' + publication.version + ' 完全匹配，保留运行配置。' : ''
    if (action === 'selection') {
      if (!live.selections || !live.checked_at) return blocked('selection_unavailable','未能核实当前分组选择，请检查本机插件和内核。')
      const selections = {}
      for (const kind of sceneKinds) {
        const item = live.selections[kind]
        if (item.state !== 'node') {
          selections[kind] = {state:item.state}
          continue
        }
        const index = item.source_index
        if (!Number.isSafeInteger(index) || index < 1 || index > report.source_nodes) {
          selections[kind] = {state:'unknown'}
          continue
        }
        const node = publication.nodes?.[index-1]
        selections[kind] = {state:'node',source_index:index,
          ...(showNames && typeof node === 'string' && {name:safeName(node)})}
      }
      const missing = showNames && Object.values(selections).some(s=>s.state==='node' && !s.name)
      return done('selection', missing ? '该版本无法核对节点名，仅显示运行版本中的编号。' :
        '已读取软路由的分组选中项。已有连接可能仍沿用之前的出口。', {
        connection_id,service:auth.url,subscription_id:sub.id,checked_at:live.checked_at,
        publication_current:facts.source_matches,selections
      })
    }
    if (action === 'save' && args.revision !== revision) return blocked('plan_changed', '目标或版本已变化。未保存，请重新预检。')
    if (saved) {
      onVerified?.({ report, publication, revision, facts, publishedAt:sub.updated_at, pin:health.router_history === 1 })
      return done('verified', notice + '已复核本机关联及当前源文件。没有写入路由器或启动自动选路。', { connection_id, facts })
    }
    if (action === 'plan') {
      return { status: 'ready', facts, next: { kind: 'confirm', tool: 'openclash_save',
        arguments: { ssh: router, subscription_id: sub.id, revision },
        message: notice + '仅在当前 Agent 主机保存 SSH 目标、服务标识和订阅 ID。不会改动软路由、云端、网络或定时任务。' } }
    }
    store.save(router, sub.id)
    return done('saved', '已保存并回读本机关联。没有写入路由器或启动自动选路。', { connection_id, facts })
  }
}

export function registerOpenClash({ register, response, run }) {
  const workflow = openClashWorkflow({ run })
  const add = (action, description, fields) => register(action, description, fields, async (args, signal) => {
    const value = await workflow(action, args, signal)
    return response(value, value.status === 'blocked')
  }, 'openclash')
  register('inspect', '单独只读检查 OpenClash 运行状态、分组、近期网页延迟和规则。无需云服务。', { ssh:routerSsh },
    async ({ssh}, signal) => {
      const result = await inspectOpenClash(ssh, signal)
      return response(result, Boolean(result.error))
    }, 'openclash')
  add('plan', '接入 OpenClash 的只读入口。空参数列出本机关联，传 ssh 核对现有订阅，传 connection_id 复查。按 next 行动。', {
    ssh: target.optional(), subscription_id: id.optional(), subscription_name: name.optional(), connection_id: key.optional()
  })
  add('save', '只保存本机 OpenClash 关联。原样使用预检返回的 next.arguments，获授权后加 confirm。会重新核对目标与版本。', {
    ssh: target, subscription_id: id, revision: key, confirm
  })
  add('forget', '仅移除用户指定的本机 OpenClash 关联。保留路由器、服务、订阅和凭证。', { connection_id: key, confirm })
}
