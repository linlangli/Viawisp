import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { z } from 'zod'
import { inspectOpenClash } from './openclash.mjs'
import { openClashWorkflow, safeName } from './openclash-setup.mjs'
import { scheduler } from './openclash-scheduler.mjs'
import { activity, clock, collectorIds, connectionKey, hash, history, projectWindow, rankWindows, trafficHistory } from './openclash-history.mjs'

const fail = (reason, message, info = {}) => ({ status:'blocked', reason, ...info, next:{kind:'stop', message} })
const done = (status, message, info) => ({ status, ...info, next:{kind:'done', message} })
const messages = {
  busy:'此设备正在采集或调整任务，请稍后再检查。',
  invalid_window:'采样期间版本、设备时间或节点映射发生变化，未合并此窗口。',
  manager_unavailable:'无法访问用户服务管理器。请检查当前登录会话。',
  unit_conflict:'已有同名系统服务，已保留。请核实原有任务。',
  start_failed:'后台服务注册失败，已撤销本次注册。可改用单次采集。',
  stop_failed:'尚未验证服务停止。请检查当前设备的用户服务状态。',
  rollback_failed:'服务注册失败且清理未确认，请用同一关联停用并复查。',
  reload_failed:'用户服务重载失败，请核实后台任务是否已停用。',
  unsafe_file:'采集目录或文件权限异常，已停止操作。'
}
const safeFailure = err => Object.hasOwn(messages, err.message) ? fail(err.message, messages[err.message])
  : fail('collector_error', '采集操作未确认，请复查本机状态和关联。')

export function createCollector({ run, home = homedir(), inspect = inspectOpenClash,
  manager = scheduler({home}), now = clock }) {
  const store = id => history(home, id, now)
  async function verified(connection_id, seconds, salt, signal, identities = true) {
    let context
    const workflow = openClashWorkflow({ run, home, identities,
      inspect:(ssh, cancellation) => inspect(ssh, cancellation, { seconds, salt }),
      onVerified: value => { context = value }
    })
    const result = await workflow('plan', {connection_id}, signal)
    if (!context) return { error:result }
    if (!context.report.observation) return { error:fail('unsupported', '此版本未返回采集能力，请检查本机插件。') }
    return context
  }
  function status(id) {
    const log = store(id)
    const enabled = log.enabled()
    const last = log.last()
    const sample = log.windows().next().value
    const registered = enabled ? manager.job(id).installed() : false
    const stale = !sample || now() < sample.at || now() - sample.at > 900
    const waiting = enabled && (!last || last.at < enabled.since) && now() - enabled.since < 120
    const state = !enabled ? 'disabled' : !registered ? 'not_running' : waiting ? 'starting' :
      last?.reason ? 'failed' : stale ? 'stale' : sample.state === 'ok' && sample.network_known && !sample.incomplete ? 'healthy' : 'partial'
    return { connection_id:id, state, configured:!!enabled, registered, backend:enabled?.backend ?? null,
      since:enabled?.since ?? null, last_attempt:last?.at ?? null, last_error:last?.reason ?? null,
      last_sample:sample?.at ?? null, stale, available_kib:sample?.available_kib ?? null,
      network_known:sample?.network_known ?? null, delay_nodes:sample?.points.length ?? 0,
      incomplete:sample?.incomplete ?? null, activity:activity(sample) }
  }
  async function capabilities({connection_id, intent = 'enable'}, signal) {
    const host = manager.capabilities()
    if (host.missing.length) return fail('dependencies_missing','请先补齐控制端依赖。',{host})
    if (!connection_id) return {status:'input', reason:'connection_required', host,
      next:{kind:'ask', tool:'openclash_plan', arguments:{}, message:'请列出本机关联并选择已授权的软路由。'}}
    const log = store(connection_id)
    if (log.enabled()) return done('configured','已配置该关联。请检查注册状态和最近样本。',{host, collector:status(connection_id)})
    // Preflight never opens /connections or creates a task, salt, or history file.
    const previewSalt = hash([home, connection_id]).padEnd(32,'0')
    const context = await verified(connection_id, -1, previewSalt, signal)
    if (context.error) return {...context.error,host}
    const {report, facts} = context
    const obs = report.observation
    const router = { ...facts, arch:obs.arch, cpu_threads:obs.cores, memory_kib:report.memory_kib,
      available_kib:report.available_kib, core_rss_kib:report.core_rss_kib, network_known:!!obs.network,
      udp_proxy:report.flags.enable_udp_proxy, history_available:report.runtime.groups.some(g => g.url_test?.observed > 0) }
    const info = {host,router,connection_id}
    if (report.router_collector && intent === 'enable') {
      return fail('router_collector_present','软路由已有采集器文件。请先通过 openclash_router_plan 核对，避免重复常驻。',info)
    }
    if (!obs.runtime || report.runtime.nodes > 2000) return fail('unsupported_runtime','运行摘要缺失或节点超过 2000 个，保留只读诊断。', info)
    if (!report.available_kib || report.available_kib < 32768) return fail('memory_unknown_or_low','可用内存未知或低于 32 MiB，暂缓连接采集。',info)
    const action = host.user_service ? intent : 'run'
    const revision = hash([context.revision, obs.network, obs.runtime, connection_id, host.backend, action])
    return { status:'ready', ...info, placement:action === 'enable' ? 'user_service' : 'one_shot',
      next:{kind:'confirm', tool:'openclash_collector', arguments:{connection_id,action,revision},
        message:(action === 'enable' ? '在本机注册用户后台服务，每约 5 分钟采集一轮。' :
          (intent === 'enable' ? '当前用户服务不可用，只能单次采集。' : '仅采集一次。')) +
          '读取已有测速和连接活动，在软路由内匿名汇总。本机可查近 7 天，写入时清理过期窗口。不上传、不主动测速、不切换节点。'} }
  }
  async function collect(id, seconds, signal, generation) {
    const log = store(id)
    const authorized = () => !signal?.aborted && log.enabled()?.generation === generation
    return log.exclusive(async () => {
      if (!authorized()) return fail('task_changed','采集授权已变化。')
      let error
      try {
        const salt = log.salt()
        const context = await verified(id, seconds, salt, signal)
        if (!authorized()) return fail('task_changed','采集授权已变化。')
        if (!context.error) {
          const sample = projectWindow(context, salt, now())
          if (sample.state === 'not_requested') throw Error('invalid_window')
          log.result(null, sample)
          return done('collected','已记录本轮。连接状态为 ok 才能完整解读流量。',{
            connection_id:id, at:sample.at, network_known:sample.network_known, delay_nodes:sample.points.length,
            incomplete:sample.incomplete, activity:activity(sample) })
        }
        error = context.error
      } catch (err) { error = safeFailure(err) }
      if (authorized()) log.result(error.reason || 'collector_error')
      return error
    })
  }
  async function change(args, signal) {
    const {connection_id:id,action} = args
    if (args.confirm !== true) return fail('confirmation_required','需用户明确授权。')
    const log = store(id)
    const job = manager.job(id)
    if (action === 'disable') {
      const current = log.enabled()
      if (!current) return done('disabled','此关联没有已配置的采集任务。',{connection_id:id})
      if (manager.backend !== current.backend) return fail('backend_changed','请回到原用户服务环境停用任务。')
      job.stop()
      log.disable()
      return done('disabled','已停用后台服务，保留本机关联和已有测量。',{connection_id:id})
    }
    const plan = await capabilities({connection_id:id,intent:action}, signal)
    if (plan.status !== 'ready') return plan
    if (plan.next.arguments.action !== action || plan.next.arguments.revision !== args.revision || signal?.aborted) {
      return fail('plan_changed','设备、版本、网络或执行方式已变化。请重新检查能力。')
    }
    if (action === 'run') return collect(id,1,signal)
    return log.exclusive(async () => {
      if (log.enabled()) throw Error('busy')
      log.enable({ generation:randomBytes(16).toString('hex'), since:now(), backend:manager.backend })
      try { job.start() } catch (err) {
        if (err.message !== 'rollback_failed') log.disable()
        throw err
      }
      return done('scheduled','已核对服务注册，首轮采集尚待验证。请使用 openclash_status 查看最近样本。',{ connection_id:id })
    })
  }
  async function request(action, args, signal) {
    try {
      const id = args.connection_id
      if (action === 'capabilities') return await capabilities(args,signal)
      if (action === 'collector') return await change(args,signal)
      if (action === 'status') {
        if (!id && args.hours) return fail('connection_required','查看历史需指定一个本机关联。')
        const items = (id ? [id] : collectorIds(home)).map(status)
        if (args.hours) items[0].history = trafficHistory(store(id).windows(args.hours))
        return done('status','已读取本机服务和最近窗口。配置状态与实际采集状态分开显示。',{collectors:items})
      }
      const log = store(id)
      const result = rankWindows(log.windows(args.hours),now(),args.limit)
      if (log.last()?.reason && result.status !== 'missing') result.status = 'last_attempt_failed'
      if (result.status !== 'available') {
        for (const group of result.groups) group.best = []
      } else if (args.include_names) {
        const latest = log.windows(args.hours).next().value
        const salt = log.salt(false)
        if (!salt || !latest) return fail('missing_context','无法复核当前采集环境。')
        const current = await verified(id,-1,salt,signal,false)
        if (current.error) return current.error
        const {network,runtime} = current.report.observation
        if (!network || hash([salt,network,current.publication.digest,runtime]) !== latest.scope) {
          return fail('context_changed','网络或配置已变化，未沿用历史排名中的节点编号。')
        }
        for (const group of result.groups) {
          for (const node of [...group.best, group.current].filter(Boolean)) {
            node.name = safeName(current.publication.nodes[node.source_index - 1])
          }
        }
      }
      return done(result.status,'只比较同一配置和网络下的历史网页测速，不能判定 PS5 对战延迟或视频流畅度。',
        { ...result, connection_id:id, hours:args.hours, method:'url-test' })
    } catch (err) { return safeFailure(err) }
  }
  return { request, collect, store }
}

export function registerCollector({register,response,run}) {
  const { request } = createCollector({run})
  const add = (action, description, fields) => register(action,description,fields,async (args, signal) => {
    const result = await request(action,args,signal)
    return response(result,result.status === 'blocked')
  }, 'openclash')
  add('capabilities','检查当前控制端、用户后台服务和已关联软路由的采集能力。预检不读取连接表。',{
    connection_id:connectionKey.optional(), intent:z.enum(['enable','run']).default('enable')
  })
  add('collector','原样使用采集预检的 next.arguments 并加 confirm。disable 仅需 connection_id、action 和 confirm。',{
    connection_id:connectionKey, action:z.enum(['enable','run','disable']), revision:connectionKey.optional(),
    confirm:z.literal(true)
  })
  add('status','列出本机采集任务、注册状态、最近成功与失败、脱敏流量和可用内存。无需访问路由器。',{
    connection_id:connectionKey.optional(), hours:z.int().min(1).max(168).optional().describe('指定关联时可按设备、类别、协议和出口汇总观察到的流量增量')
  })
  add('rank','按关联查询同网络同版本的历史网页延迟，区分失败、过期、缺测。',{
    connection_id:connectionKey, hours:z.int().min(1).max(168).default(24), limit:z.int().min(1).max(20).default(5),
    include_names:z.boolean().default(false).describe('需要名称时重新核对软路由和订阅，不保存名称')
  })
}
