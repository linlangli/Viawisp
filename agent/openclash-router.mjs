import { buildInfo, explainRouter, diagnosticFields, networkIssues, networkNotice, measurements } from './diagnostics.mjs'
import { business, sceneKinds } from './catalog.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { policyRequest, scenesRequest, registerPolicy, recoveryActions, videoCost, videoCandidate } from './openclash-policy.mjs'
import { managedRepairBinding } from './openclash-sync.mjs'
import { connectivity } from './openclash-connectivity.mjs'
import { execute } from './ssh.mjs'
import { openClashWorkflow, safeName } from './openclash-setup.mjs'
import { inspectOpenClash } from './openclash.mjs'
import { connectionKey, hash, history } from './openclash-history.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const init = readFileSync(new URL('../router/viawisp.init',import.meta.url),'utf8').trimEnd() + '\n'
const shell = readFileSync(new URL('./openclash-router.sh',import.meta.url),'utf8')
  .replace('__INIT_HASH__',sha(init)).replace('__INIT_SCRIPT__',init.trimEnd())
// Send only the requested case arm to fit small SSH servers' command limits.
export function routerScript(action) {
  const [prefix,cases]=shell.split('case "$1" in\n')
  const arm=cases.split('    ;;\n').find(part=>part.split(')')[0].split('|').includes(action))
  if (!arm || !/^[a-z-]+$/.test(action)) throw Error()
  const body=prefix+'case "$1" in\n'+arm+'    ;;\nesac'
  return "sh -c '" + body.replaceAll("'", "'\\''") + "' viawisp " + action
}
const binary = arch => readFileSync(new URL('../router/bin/linux-' + arch,import.meta.url))
const done = (status,message,fields={}) => ({status,...fields,next:{kind:'done',message}})
const fail = (reason,message,fields={}) => ({status:'blocked',reason,...fields,next:{kind:'stop',message}})
const subscription = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const rid = z.string().regex(/^[a-f0-9]{32}$/)
const confirm = z.literal(true)
const count = z.int().nonnegative()
const versionInfo = {publication_current:z.boolean().nullable().optional(),source_version:count.nullable().optional()}
const collectionState=z.object({
  desired:z.object({generation:count,download_probe:z.boolean().default(false),video_probe:z.boolean().default(false),report_choices:z.boolean(),mode:z.enum(['standard','latency','paused']),seconds:z.union([z.literal(300),z.literal(360)])}),
  heartbeat:count.nullable(),link:z.enum(['unknown','online','offline']),applied:z.boolean(),
  health:z.object({build:buildInfo.optional(),download_supported:z.boolean().optional(),protocol:z.literal(1),applied:count.nullable(),queued:count.max(12),dropped:count,recovered:count,
    failures:count,error:z.string().regex(/^[a-z_]{1,30}$/),last_error:count,last_ack:count}).nullable()
})
function collectionDiagnosis(row) {
  const {link,health,applied,desired}=row.collection
  if (row.state==='revoked') return ['revoked','登记已撤销，旧凭证不能恢复上报。']
  if (row.state==='paused') return ['subscription_paused','订阅已暂停，心跳不能替代测量。']
  if (link==='unknown') return ['unknown','尚未收到心跳，请核对版本与设备登记。旧版仍可能上报窗口。']
  if (link==='offline') return ['offline','超过三分钟未收到心跳，请检查设备、网络及服务可达性。无法单凭心跳区分停机和断网。']
  if (!applied) return ['pending','等待设备确认云端采集设置，先复查心跳，不重复写入。']
  if (desired.mode==='paused') return ['paused','已暂停采样，保留心跳。']
  if (health.queued) return ['backlog','本地队列有积压，将自动补传。检查最近错误和最后应答时间。']
  if (row.state==='healthy' && health.last_error<=health.last_ack) return ['healthy','设备在线且有有效样本。历史错误不代表当前故障。']
  if (health.last_error>health.last_ack) {
    const hint={memory:'可用内存不足，等待恢复。',configuration:'检查 OpenClash 配置路径、运行状态和节点映射。',
      controller:'检查回环控制器与规则模式。',changed:'配置、进程或网络发生变化，等待新窗口。',
      invalid_time:'检查设备时间同步。',subscription_changed:'复核订阅版本与设备绑定。',collection_changed:'等待设备应用新采集设置。'}
    return [health.error,hint[health.error]??'最近一次采集或上报出现错误，请核对错误码和下一次应答。']
  }
  return [row.state,'检查最近完整窗口和样本时间，心跳不代表测量成功。']
}
export const routerRow = z.object({
  collection:collectionState.optional(),
  ...versionInfo,
  router_id:rid, subscription_id:subscription, state:z.enum(['waiting','healthy','partial','stale','version_mismatch','paused','revoked']),
  last_sample:count.nullable(), available_kib:count.nullable(), rss_kib:count.nullable(), snapshots:count.nullable(), delay_nodes:count
})
const stats = z.object({
  source_index:count.positive(), attempts:count, success:count, latest_at:count, latest_ms:count.nullable(),
  median_ms:z.number().nonnegative().nullable(), p95_ms:count.nullable(), eligible:z.boolean()
})
export const analysis = z.object({
  ...diagnosticFields,
  quality:z.object({
    playback_verified:z.literal(false),
    downloads:z.array(z.object({state:z.enum(['ok','unavailable','unverified','failed']),measured_at:count,
      source_index:count.positive().optional(),bytes:z.literal(2097152).optional(),first_ms:count.optional(),
      transfer_ms:count.optional(),mbps:z.number().positive().optional(),fresh:z.boolean()})).max(24),
    youtube:z.array(z.object({source_index:count.positive(),latest_at:count,attempts:count,successes:count,
      median_ms:z.number().nonnegative().nullable(),jitter_ms:z.number().nonnegative().nullable(),fresh:z.boolean()})).max(40)
  }).optional(),
  ...versionInfo,
  status:z.enum(['missing','insufficient','available','network_unknown','stale','version_mismatch','paused','revoked']),
  digest:z.string().regex(/^[a-f0-9]{64}$/).optional(), measured_at:count.optional(), windows:count.optional(),
  other_contexts:count.optional(), partial:count.optional(), covered_seconds:count.optional(), omitted:count.optional(),
  groups:z.array(z.object({group:count.positive(), observed:count, failed_latest:count, current:stats.nullable(), best:z.array(stats).max(20)})).max(256),
  activity:z.array(z.object({device:z.string().regex(/^([0-9a-f]{16}|unknown)$/),topic:z.enum(['youtube','psn','game','other']),
    protocol:z.enum(['tcp','udp','unknown']), exit:z.int().min(-1), observations:count, download_bytes:count, upload_bytes:count})).max(40)
})

const homeSample=z.object({index:count.positive(),latest_at:count,success:count,attempts:count,
  median_ms:z.number().nonnegative(),p95_ms:count,jitter_ms:z.number().nonnegative()})
const businessSample=z.union([
  z.object({index:count.positive(),quality_pct:count,stalls:count,waiting_ms:count,startup_ms:count,buffer_ms:count,
    dropped_pct:z.number().nonnegative(),media_kbps:count.positive().nullable(),cost:videoCost.optional()}),
  z.object({index:count.positive(),packets:count,loss_pct:z.number().nonnegative(),jitter_p95_ms:count,p95_ms:count,
    median_ms:z.number().nonnegative()})
])
const businessReport=z.object({
  cost_aware:z.boolean().optional(),deferred:z.array(videoCandidate).max(4).optional(),
  network:z.array(z.object({index:count.positive(),cost:videoCost,valid_until:count,windows:count,checks:count,delay_ms:count.nullable(),observed_kbps:count.nullable(),p95_ms:count,jitter_ms:z.number().nonnegative()})).max(3).optional(),
  published_network:z.array(count.positive()).max(3).optional(),
  economy:z.array(videoCandidate).max(5).optional(),published_economy:z.array(count.positive()).max(5).optional(),
  enabled:z.boolean(),supported:z.boolean(),calibrated:z.boolean(),batches:count,measured_at:count.nullable(),
  valid_until:count.nullable(),height:count.optional(),streams:count.optional(),top:z.array(businessSample).max(4),
  published:z.array(count.positive()).max(4),reason:z.enum(['ready','guarded','unsupported_group','no_window',
    'passive','missing','need_second_run','decoder_limited','no_matching_node','no_qualified_node','cost_limited'])
})
const homeReport=z.object({
  layout:z.enum(['flat','nested']).optional(),
  router_id:rid,subscription_id:subscription,revision:z.string().regex(/^[a-f0-9]{64}$/),
  enabled:z.boolean(),serving:z.boolean(),measured_at:count.nullable().optional(),valid_until:count.nullable().optional(),
  source_version:count.nullable().optional(),eligible:count,windows:count,top:z.array(homeSample).max(5),
  business:z.object(Object.fromEntries(sceneKinds.map(id=>[id,businessReport]))).optional(),
  published:z.array(homeSample).max(5),reason:z.enum(['ready','inactive','another_router','stale',
    'network_changed','partial','unsupported_group','test_changed','unverified_map','insufficient'])
})
const priorityHints={
  ready:'家庭网页测速已匹配当前订阅。专项实测和下发顺序请分别查看 business 下的 youtube 和 ps5。',
  inactive:'订阅已暂停或路由器已撤销。',another_router:'此订阅正在使用另一台路由器，请先核对原登记。',
  stale:'等待最近 15 分钟内的完整上报。',network_changed:'家庭网络未知或改变，请先核对原登记和新网络。',
  partial:'本轮不完整，等待完整窗口。',unsupported_group:'需有常驻检测的「自动切换」url-test 静态节点组，且未占用「家庭测速」名称。',
  test_changed:'检测目标已改变，请复核设置。',unverified_map:'无法核验历史版本节点身份，请先核对路由器的订阅版本。',
  insufficient:'暂无合格节点，请检查订阅映射及检测目标，等待同一环境至少三个完整窗口。'
}

async function routerCommand(target,action,input,signal) {
  if (!['probe','resources','link-check','install','remove','policy','recover','upgrade','commit-upgrade','undo-upgrade'].includes(action)) throw Error()
  const timeout = AbortSignal.timeout(['install','upgrade','recover'].includes(action) ? 90000 : 25000)
  return (await execute(target,routerScript(action),input,signal ? AbortSignal.any([signal,timeout]) : timeout)).trim()
}

export function routerManager({run,home=homedir(),inspect=inspectOpenClash,remote=routerCommand,artifact=binary,wait=sleep}) {
  const controller=hash([hostname(),home])
  async function resources(ssh,owner,signal) {
    try {
      const data=await remote(ssh,'resources',owner+'\n',signal)
      const match=/^(aarch64|arm64|x86_64|amd64) ([0-9a-f]{64}) ((?:\d+ ){6}\d+(?: \d+)?)$/.exec(data)
      if (!match) return null
      const [pid,rss_kib,peak_rss_kib,available_kib,start_ticks,process_ticks,system_ticks,free_kib]=
        match[3].split(' ').map(n=>count.parse(Number(n)))
      const arch=['aarch64','arm64'].includes(match[1]) ? 'arm64' : 'amd64'
      let binary_matches=null
      try { binary_matches=sha(artifact(arch))===match[2] } catch { /* local artifact optional for inspection */ }
      return {checksum:match[2],arch,free_kib,stats:{pid,rss_kib,peak_rss_kib,available_kib,start_ticks,process_ticks,system_ticks,binary_matches}}
    } catch { return null }
  }
  async function call(command,data,signal) {
    const result = await run(command.split(' '),{data},signal)
    if (result.isError || !result.structuredContent?.result) throw Error('service_unavailable')
    return result.structuredContent.result
  }
  const cloud = (service,action,fields,signal) => call('subscription router',{service,action,...fields},signal)
  const list = async (service,signal) => z.array(routerRow).parse(await cloud(service,'status',{},signal))
  async function collection(service,found,args,signal,health) {
    const {router_id,subscription_id,collection:state}=found
    if (!state) return fail('server_upgrade_required','请核对云端采集管理版本。')
    const info={service,...found}
    if (!args.action) {
      const [diagnosis,message]=collectionDiagnosis(found)
      return done('collection',message,{...info,diagnosis})
    }
    if (!state.heartbeat || found.state==='revoked') return fail('collector_required','尚未收到兼容设备心跳，请核实采集器版本和登记。',info)
    const {mode,seconds,report_choices=state.desired.report_choices}=args
    const video_probe=args.video_probe??(mode==='standard' && state.desired.video_probe)
    const download_probe=args.download_probe??(mode==='standard' && state.desired.download_probe)
    if(download_probe && mode!=='standard') return fail('input','下载探测只适用于标准采集。')
    if(download_probe && health.router_download!==1) return fail('server_upgrade_required','服务端不支持下载探测。')
    if(download_probe && !state.health?.download_supported) return fail('collector_upgrade_required','请先核对采集器版本和心跳。')
    if (video_probe && mode!=='standard') return fail('input','轻量探测只适用于标准采集。')
    const {generation}=state.desired
    const revision=hash([service,router_id,subscription_id,state.desired,mode,seconds,report_choices,video_probe,download_probe])
    if (args.confirm && (args.revision!==revision || signal?.aborted)) return fail('plan_changed','设备或采集计划已变化，请重新预览。',info)
    if (mode===state.desired.mode && seconds===state.desired.seconds && report_choices===state.desired.report_choices && video_probe===state.desired.video_probe && download_probe===state.desired.download_probe) return done('current','云端设置已一致，设备执行情况见回执。',info)
    const effect={standard:'标准采集会统计业务活动，并可恢复已授权的专项任务',latency:'仅采集延迟，跳过连接统计和专项任务',paused:'暂停采集和专项任务，仅保留心跳'}[mode]
    if (!args.confirm) return {status:'ready',...info,next:{kind:'confirm',tool:'viawisp_execute',
      arguments:{action:'collection',router_id,mode,seconds,report_choices,video_probe,download_probe,revision},
      message:effect+(download_probe?'。采集器启动满一小时后，按当前代理规则每小时最多下载一次 2 MiB，消耗套餐流量，仅供诊断':'。下载探测关闭')+(video_probe?'。YouTube 轻量探测开启，每轮最多三条线路，间隔至少 15 分钟，消耗少量流量':'。YouTube 轻量探测关闭')+'。业务节点序号上报'+(report_choices?'开启，管理员可核对节点名':'关闭')+'。采集窗口 '+seconds+' 秒，切换时丢弃旧队列和未完成窗口。可能影响家庭排名。离线设备重连后接收，不改变订阅链接或刷新计划。'}}
    const saved=collectionState.parse(await cloud(service,'collection',{router_id,generation,mode,seconds,report_choices,video_probe,...(health.router_download===1?{download_probe}:{}),confirm:true},signal))
    const checked=(await list(service,signal)).find(r=>r.router_id===router_id && r.subscription_id===subscription_id)
    if (![saved,checked?.collection].every(c=>c?.desired.generation===generation+1 && c.desired.mode===mode && c.desired.seconds===seconds && c.desired.report_choices===report_choices && c.desired.video_probe===video_probe && c.desired.download_probe===download_probe))
      return fail('unverified','未能核实云端设置。请先重新读取采集状态。')
    return done('collection_saved','云端已保存并回读。请核对设备心跳和 applied 后再判断执行结果。',{service,...checked})
  }
  async function priority(service,found,args,signal,notify) {
    const router_id=found.router_id
    const read=async (change={})=>{
      const reply=homeReport.parse(await cloud(service,'priority',{router_id,...change},signal))
      if (reply.router_id!==router_id || reply.subscription_id!==found.subscription_id) throw Error()
      return reply
    }
    const {revision:serverRevision,reason:sample_state,...report}=await read()
    const info={service,...report,sample_state}
    if (!args.action) return done('priority',priorityHints[sample_state],info)
    const action=args.action
    if (!['prioritize','unprioritize'].includes(action)) return fail('input','操作无效。')
    const enabled=action==='prioritize'
    const {kind,verified,layout}=args
    if (layout && (!enabled || kind || verified || !['flat','nested'].includes(layout))) return fail('input','请单独预览分组布局。')
    const settings=layout ? {layout} : kind ? {kind,...(verified && {verified})} : {}
    const revision=hash([controller,service,action,router_id,found.subscription_id,serverRevision,settings])
    if (args.confirm && (args.revision!==revision || signal?.aborted)) return fail('plan_changed','排名或订阅已变化，请重新预览。',info)
    const scene=kind && report.business?.[kind]
    const title=business.get(kind)?.preferred
    const impact='影响此链接的全部客户端，下次刷新后生效。原订阅和计划保留，不重启软路由。'
    let message
    const active=Object.keys(report.business??{}).filter(k=>report.business[k].enabled)
    if (layout) {
      if (!report.layout || !report.enabled || !active.length) return fail('home_required','需已开启家庭排序及至少一项业务优选。',info)
      if (layout===report.layout) return done('current','当前业务分组已经使用该布局。',info)
      if (layout==='flat' && active.some(k=>!report.business[k].supported)) {
        return fail('unsupported_group','请核对原有业务分组、规则与最近的完整采集窗口。',info)
      }
      const names=active.map(k=>business.get(k).group).join('、')
      message=names+(layout==='flat'
        ? ' 直接列出节点并按序故障切换。业务组不列 DIRECT 和 REJECT，排除可识别的套餐提示和 AI 专用线路。手选节点取决于客户端支持。保留独立排名与校准门槛。可用 nested 恢复原手选组。'
        : ' 恢复原手选、直连选项和隐藏优选组，保留排名与校准。')
    } else if (kind) {
      if (!scene || !report.enabled) return fail('home_required','请先预览并开启此订阅的家庭排序。',info)
      if (enabled===scene.enabled && (!verified || scene.calibrated)) return done('current','该业务订阅设置已符合要求。',info)
      if (enabled && !scene.supported) return fail(scene.reason,'请复核家庭上报和原订阅的业务分组、规则与名称。',info)
      if (verified && !scene.top.length) return fail('calibration','请先取得合格的同区 UDP 样本并由用户核实实战表现。',info)
      const selection=report.layout==='flat'?'直接按节点顺序回退，不列直连选项。':'保留手选和直连。首选和备用都不可用时走自动切换。'
      message=enabled ? '启用「'+title+'」，'+selection+'不会启动探测或修改临时选路。'+
        (kind==='ps5'?(verified?'确认用户已在当前游戏和区服完成实战校准。':'待用户确认当前游戏和区服实战校准后才发布 UDP 排名。'):'') :
        '关闭「'+title+'」，恢复该组原首项，保留家庭排序和其他业务。'
      if (enabled && kind==='youtube' && scene.cost_aware) {
        message+=' 优先单倍及以下，结合剩余流量和到期时间。先用省流备用，再尝试通用候选。最终兜底可能走多倍节点。'
        if (scene.top.some(r=>r.cost?.multiplier>1)) message+=' 当前只有多倍率实播候选可用。'
      }
    } else {
      if (enabled===report.enabled) return done('current','该路由器的家庭排序设置已符合要求。',info)
      if (enabled && (sample_state!=='ready' || !report.top.length)) return fail(sample_state,priorityHints[sample_state],info)
      message=enabled?'「自动切换」按家庭排名做故障切换，「家庭测速」继续在后台检测。原生健康检查可能消耗少量流量。过期或关闭后恢复原配置。':
        '关闭家庭排序及关联的视频和游戏优选，清除订阅校准授权，恢复云端原始分组，不停止采集。'
    }
    if (!args.confirm) return {status:'ready',...info,next:{kind:'confirm',tool:'viawisp_execute',
      arguments:{action,router_id,...settings,revision},message:impact+message+
        (enabled && !layout && report.layout!=='flat'?' 新版订阅为辅助组添加隐藏标记，兼容面板保留原有分组，手选列表仍可显示辅助组名。':'')}}
    await notify('正在核实订阅和家庭测量，再更新原链接的分组顺序…')
    const saved=await read({enabled,revision:serverRevision,confirm:true,...settings})
    const {revision:_,reason,...checked}=await read()
    const matches=state=>{
      if (layout) return state.enabled && state.layout===layout &&
        Object.keys(report.business).every(k=>state.business?.[k]?.enabled===report.business[k].enabled &&
          state.business[k].calibrated===report.business[k].calibrated)
      if (!kind) return state.enabled===enabled && state.serving===enabled &&
        (!enabled || state.published.length && hash(state.published)===hash(report.top))
      const current=state.business?.[kind]
      const expected=enabled && (kind==='youtube' || verified) ? scene.top.map(s=>s.index) : []
      const network=enabled ? (scene.network??[]).map(r=>r.index) : []
      const economy=enabled ? (scene.economy??[]).map(r=>r.index).filter(i=>!network.includes(i)) : []
      return state.enabled && current?.enabled===enabled && (!verified || current.calibrated) &&
        hash(current.published)===hash(expected) &&
        (kind!=='youtube' || hash(current.published_network??[])===hash(network) && hash(current.published_economy??[])===hash(economy))
    }
    if (![saved,checked].every(matches)) {
      return fail('unverified','设置尚未通过核验，请用 view=priority 查看生效状态。', {service,router_id})
    }
    if (layout) {
      const doc=await call('subscription probe',{id:found.subscription_id,mode:'list'},signal)
      const groups=doc?.service_groups
      if (!active.every(k=>layout==='flat' ? groups?.[k]?.type==='fallback' && groups[k].nodes_only : groups?.[k]?.type==='select')) {
        return fail('unverified','布局已保存，下载分组没有通过核验，请检查原订阅和下发状态。',{service,router_id})
      }
      const summary=Object.fromEntries(Object.entries(groups).map(([k,{node_indices,...info}])=>[k,info]))
      return done('layout_changed','已核对原订阅下载中的业务分组。'+impact,
        {service,...checked,sample_state:reason,service_groups:summary})
    }
    const status=enabled?'prioritized':'unprioritized'
    const outcome=kind ? 'scene_'+status : status
    const state=kind && enabled ? (checked.business[kind].published.length?'已发布专项顺序。':checked.business[kind].published_network?.length?'已发布网络排名，尚无实播排名。':checked.business[kind].published_economy?.length?'已开启，当前采用省流备用，尚无实播排名。':checked.layout==='flat'?'已开启，暂无专项排名，按通用节点顺序回退。':'已开启，暂走自动切换。') : ''
    return done(outcome,(kind?title:'家庭排序')+(state || (enabled?'已开启。':'已关闭。'))+impact,
      {service,...checked,sample_state:reason})
  }
  async function revoke(service,router_id,signal) {
    const result = await cloud(service,'revoke',{router_id},signal)
    return result.router_id === router_id && result.state === 'revoked'
  }
  async function plan(service,{connection_id,action='install',recovery=false},signal) {
    const associations = await openClashWorkflow({run,home})('plan',{},signal)
    if (!associations.next?.connections || !connection_id) return {result:associations}
    const record = associations.next.connections.find(r => r.connection_id === connection_id)
    if (!record) return {result:fail('unknown_connection','当前管理设备上没有这个关联，请先用 openclash_plan 核对。')}
    const {ssh,subscription_id} = record
    if (hash([hash(service),ssh]) !== connection_id) return {result:fail('context_changed','当前服务已变化。请重新选择本机关联。')}
    const scope = hash(service) + ':' + subscription_id
    const probe = await remote(ssh,'probe','',signal)
    const info = {service,ssh,subscription_id,connection_id}
    const blocked = (reason,message) => ({result:fail(reason,message,info)})
    if (probe === 'unsupported') return blocked('unsupported','请检查 OpenWrt、procd、root 授权、UCI 和可写的 /etc。')
    const routing = /^(running|stopped)-policy /.test(probe)
    const installed = /^(running|stopped) ([0-9a-f]{32}):([0-9a-f]{24}:[a-zA-Z0-9_-]{1,64})$/.exec(probe.replace(/^(running|stopped)-policy /,'$1 '))
    const empty = /^empty ([A-Za-z0-9_-]+) (\d+)$/.exec(probe)
    if (!empty && (!installed || installed[3] !== scope)) return blocked('conflict','发现其他服务或无法确认归属的文件，未覆盖。请核对原服务、关联和版本。')
    const ready = (revision,message,extra) => ({result:{status:'ready',...info,next:{kind:'confirm',tool:'openclash_router_apply',
      arguments:{action,connection_id,revision:hash([controller,revision])},message}},ssh,subscription_id,scope,...extra})
    if (installed) {
      const [,state,router_id] = installed
      Object.assign(info,{router_id,procd:state,routing})
      if (routing && action==='remove') return blocked('policy_installed','请先用 viawisp_recover 预览 remove 并核对恢复结果，再单独移除采集服务。')
      if (action === 'remove') return ready(hash([info,action,sha(init)]),
        '停用并删除这台路由器的 Viawisp 采集服务、程序和配置，同时撤销上报凭证。保留订阅与最近 7 天内的历史。',{router_id})
      const found = recovery ? undefined : (await list(service,signal)).find(r => r.router_id === router_id && r.subscription_id === subscription_id)
      if ((!recovery && (!found || found.state === 'revoked')) || state !== 'running') return blocked('inactive','已有安装已停止、已撤销或未登记。若要重装，请先预览 remove。')
      const process=await resources(ssh,router_id+':'+scope,signal)
      if (action==='upgrade') {
        if (!process || process.stats.binary_matches===null) return blocked('missing_artifact','无法确认正在运行的程序或本机安装包。')
        if (process.stats.binary_matches) return {result:done('current','路由器程序与本机包一致，无需更换。',info)}

        if (found.collection?.desired.mode==='paused') return blocked('paused','采集已暂停，请先核实能否恢复采样以验证更新。')
        if (!['healthy','stale'].includes(found.state) || process.stats.available_kib<32768) return blocked('inactive','请先核查上报状态和可用内存。')
        if (Date.now()/1000-found.last_sample<65) return blocked('recent_upload','上次上报不足 65 秒。待去重时间结束再预检，以便核验新进程的首条上报。')
        const bytes=artifact(process.arch)
        if (bytes.readUInt32BE(0)!==0x7f454c46 || bytes.readUInt16LE(18)!==(process.arch==='arm64'?183:62)) return blocked('invalid_artifact','安装包架构不符。')
        info.free_kib=process.free_kib
        info.binary_kib=Math.ceil(bytes.length/1024)
        if (!info.free_kib || info.free_kib<info.binary_kib+2048) return blocked('low_storage','需要保留旧程序和至少 2 MiB 空闲空间。')
        // Only the verified, restricted helper may identify an old passive marker.
        // Bind its exact bytes into both confirmation and the on-device checks.
        let marker = '-'
        if (routing) {
          const header = [router_id+':'+scope,process.checksum,sha(bytes),JSON.stringify({action:'status'}),''].join('\n')
          const payload=Buffer.concat([Buffer.from(header),bytes])
          let state
          try {state=JSON.parse(await remote(ssh,'recover',payload,signal))} catch {}
          if (state?.status!=='observing' || state.passive!==true || state.mode!=='observe' ||
              state.routes?.length || !/^[a-f0-9]{64}$/.test(state.marker_sha256))
            return blocked('policy_installed','存在临时选路或无法确认旧观察标记。请先核对策略，未更换程序。')
          marker=state.marker_sha256
        }
        return ready(hash([service,ssh,action,connection_id,router_id,process.checksum,sha(bytes),marker]),
          (routing?'仅在更新验证通过后清理旧纯观察标记。':'')+'标准采集已包含被动业务统计，无需恢复观察。'+
          (found.state==='stale'?'旧样本过期，若新进程仍无有效上报将尝试恢复旧程序。':'')+'程序指纹不同，无法判断版本新旧。将备份并替换为本机包中的采集程序，短暂停止采集，保留设备编号、配置和历史。不会重启 OpenClash。首条上报验证后清理临时备份，失败尝试恢复。',
          {router_id,bytes,marker,previous:process.checksum,last:found.last_sample})
      }
      return {checksum:process?.checksum,arch:process?.arch,result:done('configured','已有常驻服务。请按云端最近样本判断采集状态。',{...info,process:process?.stats??null,collector:found})}
    }
    if (recovery) return blocked('collector_required','此目标未检测到常驻服务。未安装或改动任何配置。')
    if (action === 'upgrade') return blocked('absent','该目标没有采集服务，先预检 install。')
    if (action === 'remove') return {result:done('absent','该目标没有采集服务。用 openclash_router_status 核对是否还有云端登记。',info)}
    if (history(home,connection_id).enabled()) return blocked('local_enabled','当前电脑已启用后台任务。请先取得用户同意并停用该任务。')
    const arch = ['aarch64','arm64'].includes(empty[1]) ? 'arm64' : ['x86_64','amd64'].includes(empty[1]) ? 'amd64' : null
    Object.assign(info,{arch:empty[1], free_kib:Number(empty[2])})
    if (!arch) return blocked('unsupported_arch','当前安装包只支持 ARM64 和 x86-64 OpenWrt。')
    let bytes
    try { bytes=artifact(arch) } catch { return blocked('missing_artifact','安装包缺少采集程序。请检查安装来源，源码开发版需执行 npm run build:router。') }
    if (bytes.readUInt32BE(0)!==0x7f454c46 || bytes.readUInt16LE(18)!==(arch==='arm64'?183:62)) {
      return blocked('invalid_artifact','安装包内的程序与目标架构不符。')
    }
    info.binary_kib = Math.ceil(bytes.length/1024)
    if (info.free_kib < info.binary_kib + 2048) return blocked('low_storage','持久化存储不足，除程序外至少预留 2 MiB。')
    const url = new URL(service)
    if (url.protocol !== 'https:' || url.origin !== service || url.username || url.password) return blocked('https_required','上报需要证书有效的 HTTPS 服务根地址。')
    let context
    const flow = openClashWorkflow({run,home,identities:false,allowHistory:true,onVerified:c=>{context=c},
      inspect:(target,cancel)=>inspect(target,cancel,{seconds:-1,salt:hash([home,connection_id]).padEnd(32,'0')})})
    const verified = await flow('plan',{connection_id},signal)
    if (!context) return {result:verified}
    const {report,publication,facts} = context
    if (facts.service!==service || facts.subscription_id!==subscription_id || hash(facts.ssh)!==hash(ssh)) return blocked('context_changed','管理目标变化，请重新预检。')
    if (!report.available_kib || report.available_kib<32768) return blocked('low_memory','当前可用内存未知或不足 32 MiB。')
    const obs = report.observation
    if (!obs?.runtime || !obs.path_digest || report.runtime.nodes>2000 || report.source_groups>256 || report.router_collector) {
      return blocked('unsupported_runtime','运行配置不可核对、超出采集上限或已存在采集器。')
    }
    Object.assign(info,{available_kib:report.available_kib,network_known:!!obs.network,nodes:facts.nodes,
      subscription_name:facts.subscription_name,url_test_groups:facts.url_test_groups,source_version:facts.source_version,
      publication_current:facts.source_matches})
    const revision=hash([action,connection_id,context.revision,obs.runtime,obs.path_digest,obs.network,arch,sha(bytes),sha(init)])
    const source_version=context.pin ? (publication.version ?? 0) : undefined
    return ready(revision,'在所选软路由新建 procd 开机服务，标准采集自动统计 YouTube、PSN 和游戏活动，读取现有连接和网页延迟，约每 5 分钟向所选服务上报设备代号、业务、协议、出口、流量增量、内存和延迟。云端保留 7 天。不会改动 OpenClash 或现有订阅。首次安装无旧版备份，验证失败会尝试撤销并清理。',{bytes,digest:publication.digest,pathDigest:obs.path_digest,source_version})
  }
  async function apply(service,args,signal,notify) {
    if (!args.confirm) return fail('confirmation_required','需要确认安装或移除及数据范围。')
    await notify('正在重新核对软路由、服务和授权范围…')
    const p = await plan(service,args,signal)
    if (p.result.status!=='ready') return p.result
    if (p.result.next.arguments.revision!==args.revision || signal?.aborted) return fail('plan_changed','目标或运行环境已变化，请重新预检。')
    const {ssh,subscription_id,scope,bytes,digest}=p
    const router_id=p.router_id ?? randomBytes(16).toString('hex')
    const owner=router_id + ':' + scope + '\n'
    const info={router_id,subscription_id,connection_id:args.connection_id}
    async function cleanup(rollback) {
      // Cancellation must not skip revocation after a partially completed registration.
      await notify(rollback ? '验证未通过，正在撤销本次登记…' : '正在撤销设备上报权限…')
      const revoked=await revoke(service,router_id).catch(()=>false)
      await notify('正在核对归属、停用并清理采集服务…')
      const removed=await remote(ssh,'remove',owner).then(v=>v==='removed',()=>false)
      if (!removed || !revoked) return fail('cleanup_unverified','清理未全部确认。请按 router_id 核对云端凭证，并通过 remove 复核路由器。',{...info,removed,revoked})
      if (rollback) return fail('install_unverified','未确认启动或首条上报。已撤销凭证并清理本次安装。请检查路由器证书、时间、内存和到服务端的 HTTPS 连接。',info)
      return done('removed','已核实采集服务移除和凭证撤销。历史按 7 天清理。',info)
    }
    if (args.action==='remove') return cleanup(false)
    if (args.action==='upgrade') {
      const header=owner+p.previous+'\n'+sha(bytes)+'\n'+p.marker+'\n'
      await notify('正在核对旧程序、暂存备份并重启采集器…')
      try {
        if (await remote(ssh,'upgrade',Buffer.concat([Buffer.from(header),bytes]),signal)!=='started') throw Error()
        await notify('正在核对运行程序指纹、开机状态和新进程首条上报…')
        const proc=await resources(ssh,owner.trim(),signal)
        if (!proc?.stats.binary_matches || await remote(ssh,'probe','',signal)!== (p.marker==='-'?'running ':'running-policy ')+owner.trim()) throw Error()
        for(let n=0;n<10;n++) {
          await wait(2000,undefined,{signal})
          const found=(await list(service,signal)).find(v=>v.router_id===router_id && v.subscription_id===subscription_id)
          if (found?.state==='healthy' && found.last_sample>p.last) {
            if (await remote(ssh,'commit-upgrade',header)!=='verified') throw Error()
            if (p.marker!=='-' && await remote(ssh,'probe','',signal)!=='running '+owner.trim())
              return fail('upgrade_unverified','已更新，请复查旧观察标记清理状态。',info)
            return done('upgraded','已核对新进程和上报，设备登记与历史保留，临时程序备份已清理。',{...info,collector:found})
          }
        }
      } catch { /* Re-check the running program before reporting recovery. */ }
      await notify('更新未通过验证，正在检查并恢复原采集程序…')
      await remote(ssh,'undo-upgrade',header).catch(()=>{})
      const previous=await resources(ssh,owner.trim())
      return previous?.checksum===p.previous ? fail('upgrade_restored','新程序未通过验证，已恢复原采集程序。请检查云端最近上报。',info)
        : fail('upgrade_unverified','无法确认恢复状态，先检查程序指纹和云端上报，不要重复安装。',info)
    }
    const token=randomBytes(32).toString('base64url')
    const config=JSON.stringify({origin:service,token,salt:randomBytes(32).toString('hex'),path_digest:p.pathDigest})
    try {
      await notify('预检通过，正在登记设备上报凭证…')
      const result=await cloud(service,'enroll',{router_id,subscription_id,token_hash:sha(token),digest,source_version:p.source_version},signal)
      if (result.router_id!==router_id || result.state!=='registered') throw Error()
      const input=Buffer.concat([Buffer.from(owner + sha(bytes) + '\n' + config + '\n'),bytes])
      await notify('登记完成，正在传输并校验程序、启动开机服务…')
      if (await remote(ssh,'install',input,signal)!=='started') throw Error()
      await notify('服务已启动，正在核对云端首条样本…')
      const timeout=AbortSignal.timeout(25000)
      const receipt=signal ? AbortSignal.any([timeout,signal]) : timeout
      for (let attempt=0;attempt<9;attempt++) {
        await wait(2000,undefined,{signal:receipt})
        const rows=await list(service,receipt).catch(()=>[])
        const found=rows.find(r=>r.router_id===router_id && r.subscription_id===subscription_id)
        if (found?.last_sample && ['healthy','partial'].includes(found.state)) {
          if (await remote(ssh,'probe','',signal)!=='running '+owner.trim()) break
          return done('installed','已验证开机服务和首条上报。请核对采集状态，排名需积累新样本。',{...info,collector:found})
        }
      }
    } catch { /* Never return SSH, config or authorization data. */ }
    return cleanup(true)
  }
  async function request(operation,args,signal,notify=()=>{}) {
    try {
      const auth=await call('auth status',undefined,signal)
      if (auth.migration_pending) return fail('migration_pending','请先核实原有服务并迁移本机凭证。')
      if (!auth.url) return fail('service_required','请先通过 Viawisp 接入已有 v2 服务的管理员账号。')
      if (!auth.admin || auth.v1) return fail('service_access','需要本机已有的 v2 管理员权限。单独诊断可使用 viawisp_diagnose。')
      const service=auth.url
      const recovery=operation.startsWith('policy_') && recoveryActions.includes(args.action) ||
        operation==='network' && args.action==='restore_connectivity'
      // auth status and the saved association are local. Never require a cloud
      // round trip to inspect, disarm or restore an already owned installation.
      const health=recovery ? null : await call('doctor',undefined,signal)
      if (!recovery && health.router_metrics!==1) return fail('server_upgrade_required','当前服务缺少路由器上报接口。请先核对服务版本，升级需单独授权。')
      if (!recovery && ['scenes','policy_plan','policy_apply'].includes(operation) && health.router_scenes!==1) {
        return fail('server_upgrade_required','此服务缺少业务分析接口，需另行授权升级。')
      }
      if (operation.startsWith('policy_') && args.action==='observe' && health.router_observe!==1) {
        return fail('server_upgrade_required','当前云端不支持纯观察窗口，需先升级云端。')
      }
      if (operation==='network') {
        const {result}=await plan(service,{connection_id:args.connection_id,recovery:true},signal)
        if (result.status!=='configured' || !result.process || !recovery && (result.routing || result.process.available_kib<65536))
          return fail('collector_required','请核对运行进程、可用内存与临时路由策略。')
        if (!recovery) {
          const verified=await openClashWorkflow({run,home,inspect,allowHistory:true})('plan',{connection_id:args.connection_id},signal)
          if(verified.reason==='version_mismatch'){
            const response=await run(['subscription','url',result.subscription_id],{},signal)
            const url=response.isError ? undefined : response.structuredContent?.result?.url
            const proof=await managedRepairBinding(result,await inspect(result.ssh,signal),url,signal)
            if(!proof)return fail('unverified_profile','无法核实原地址、运行节点、单文件更新任务或备份，未改动任何配置。')
            return connectivity({...result,proof},args,signal,notify)
          }
          if(verified.status!=='verified')return fail('unverified_profile','尚未核对已关联的活动订阅。')
        }
        return connectivity(result,args,signal,notify)
      }
      if (operation.startsWith('policy_')) {
        const {result,checksum,arch}=await plan(service,{connection_id:args.connection_id,recovery},signal)
        if (result.status!=='configured') return result.status==='ready' ? fail('collector_required','请先预检安装常驻采集器。') : result
        const owner=result.router_id+':'+hash(service)+':'+result.subscription_id
        const compat=recovery && result.process?.binary_matches===false
        let helper
        if (compat) {
          helper=artifact(arch)
          if (helper.length<20 || helper.readUInt32BE(0)!==0x7f454c46 || helper.readUInt16LE(18)!==(arch==='arm64'?183:62)) {
            return fail('invalid_artifact','无法验证恢复程序的目标架构，已停止。')
          }
          if (operation==='policy_apply') await notify('指纹不同，正在通过受限恢复程序复核归属和操作…')
        }
        const binding=hash([home,checksum,helper && sha(helper)])
        return await policyRequest({args,operation,info:result,home,signal,notify,compat,binding,
          mediaRates:health?.scene_priority===1 && result.process?.binary_matches===true,
          query:video_nodes=>cloud(service,'scenes',{router_id:result.router_id,...(health?.video_cost===1 && video_nodes && {video_nodes})},signal),
          invoke:async input=>{
            const header=owner+'\n'+checksum+'\n'
            if (compat && !recoveryActions.includes(input.action)) throw Error()
            const payload=compat ? Buffer.concat([Buffer.from(header+sha(helper)+'\n'+JSON.stringify(input)+'\n'),helper])
              : header+JSON.stringify(input)+'\n'
            const reply=await remote(result.ssh,compat ? 'recover':'policy',payload,signal)
            return JSON.parse(reply)
          }})
      }
      if (['link_check','compare_service','trace_service','test_resolvers'].includes(operation)) {
        const {result}=await plan(service,{connection_id:args.connection_id,recovery:true},signal)
        if (result.status!=='configured') return fail('collector_required','请核对已关联的采集服务。')
        const url=new URL(service)
        if (url.protocol!=='https:' || url.origin!==service) return fail('https_required','请核对服务地址。')
        if (operation==='test_resolvers') {
          const report=await inspect(result.ssh,signal,{testOrigin:service})
          if (!report.resolver_test?.rows) return fail('resolver_test_unavailable','未取得有效解析检查结果。',{detail:report.resolver_test?.reason??report.error,info:report.network_support})
          return done('diagnosed','已在内核运行用户下测试当前 DNS 与服务入口，未写入配置。',{
            router_id:result.router_id,connection_id:args.connection_id,service,...report.resolver_test,info:report.network_support})
        }
        if (operation==='trace_service') {
          if (!result.process || result.process.available_kib<32768) return fail('trace_unavailable','采集器进程未核实或内存不足。')
          const report=await inspect(result.ssh,signal,{traceOrigin:service,pid:result.process.pid})
          if (!report.trace) return fail('trace_unavailable','无法核实采集器连接，检查运行配置和系统支持。')
          const correlated=Object.keys(report.trace.service_errors?.collector??{}).length>0
          return done('diagnosed',correlated?'已用采集器本地地址、端口和时间匹配到服务连接错误。请单独核对 collector 统计。':
            report.trace.route?'已匹配采集器连接。错误统计涵盖该服务最近一小时可读取的日志，可能包含其他客户端。':
            '本次未匹配采集器路由，不能推断停机或直连。服务错误统计可能包含其他客户端。',{
              router_id:result.router_id,connection_id:args.connection_id,service,dns:report.dns,...report.trace})
        }
        if (operation==='compare_service') {
          const report=await inspect(result.ssh,signal,{compareOrigin:service})
          if (!report.comparison) return fail('comparison_unavailable','无法核实运行配置、当前节点或内核测试结果。')
          return done('diagnosed','已通过内核测试已关联服务的 HTTPS 入口。延迟仅表示本次探测结果，空值表示未取得有效延迟。未切换分组。',{
            router_id:result.router_id,connection_id:args.connection_id,service,dns:report.dns,
            router_self_proxy:report.flags.router_self_proxy,...report.comparison})
        }
        const owner=result.router_id+':'+hash(service)+':'+result.subscription_id
        const response=await remote(result.ssh,'link-check',owner+'\n'+service+'\n',signal)
        const readings=response.split('\n').map(line=>{
          const match=/^(ok|dns|connect|(?:dns|connect|tls|http)_timeout|tls|http|unsupported|transport) ([0-9]{3}) (benchmark|ipv4|ipv6|unknown)$/.exec(line)
          return match && {stage:match[1],http_status:Number(match[2]),address_family:match[3]}
        })
        if (readings.length>2 || readings.some(v=>!v)) return fail('unverified','无法核对软路由访问结果。')
        const [primary,ipv4]=readings
        const verified=primary.stage==='ok' && primary.http_status===200
        return done('diagnosed',verified?'软路由可通过 HTTPS 访问已关联服务的公开入口。仍需核对采集器心跳。':
          '软路由到公开入口的 HTTPS 检查未通过，请核对返回阶段。',{
          router_id:result.router_id,connection_id:args.connection_id,service,...primary,verified,ipv4})
      }
      if (operation==='plan') return (await plan(service,args,signal)).result
      if (operation==='apply') return await apply(service,args,signal,notify)
      const routers=(await list(service,signal)).filter(item=>!args.subscription_id || item.subscription_id===args.subscription_id)
      if (operation==='status') return done('status','已读取云端最近上报。离线时无法据此确认本地进程状态。',{service,routers,
        capabilities:{metrics:true,router_diagnostics:health.router_diagnostics===1,router_download:health.router_download===1,video_network:health.video_network===1,collection:health.router_collection===1,history:health.router_history===1,scenes:health.router_scenes===1,observe:health.router_observe===1,priority:health.home_priority===1,scene_priority:health.scene_priority===1,video_cost:health.video_cost===1,scene_layout:health.scene_layout===1}})
      const found=routers.find(item=>item.router_id===args.router_id)
      if (!found) return fail('unknown_router','此服务没有该设备，请用 openclash_router_status 重新选择。')
      if (operation==='selection') {
        if (health.router_collection!==1) return fail('server_upgrade_required','服务不支持云端节点快照。')
        const router_id=found.router_id
        const value=z.object({state:z.enum(['disabled','missing','sample','stale']),sampled_at:count.optional(),
          selections:z.record(z.enum(sceneKinds),z.object({source_index:count.positive(),name:z.string().optional()})).optional()
        }).parse(await cloud(service,'selection',{router_id,include_names:args.include_names===true},signal))
        for (const node of Object.values(value.selections??{})) {
          if (args.include_names && node.name) node.name=safeName(node.name)
          else delete node.name
        }
        return done('selection','仅为采集时的分组选中项。disabled 未开启或已暂停，missing 缺少匹配样本，stale 已过期。',
          {service,router_id,subscription_id:found.subscription_id,...value})
      }
      if(operation==='diagnose') {
        const state=await collection(service,found,args,signal,health)
        if(state.status!=='collection') return state
        const {digest,activity,...report}=analysis.parse(await cloud(service,'rank',{router_id:found.router_id,hours:24,limit:5},signal))
        return {...state,measurement:report,network_diagnosis:explainRouter(found,report),issues:networkIssues(report),capabilities:measurements(found,health,report),
          next:{...state.next,message:state.next.message+networkNotice(report)}}
      }
      if (operation==='collection') {
        if (args.video_probe && health.video_network!==1) return fail('server_upgrade_required','当前服务缺少视频网络排名。')
        if (health.router_collection!==1) return fail('server_upgrade_required','服务不支持云端采集管理。')
        return await collection(service,found,args,signal,health)
      }
      if (operation==='priority') {
        if (args.layout && health.scene_layout!==1) return fail('server_upgrade_required','当前服务尚不支持合并业务分组。')
        if (health.home_priority!==1) return fail('server_upgrade_required','云端尚不支持家庭排序，请先核对服务版本。')
        if (args.kind && health.scene_priority!==1) return fail('server_upgrade_required','请先核对支持业务独立排序的云端版本。')
        return await priority(service,found,args,signal,notify)
      }
      if (operation==='scenes') return await scenesRequest({args,service,found,
        query:()=>cloud(service,'scenes',{router_id:found.router_id},signal),
        names:async digest=>cloud(service,'match',{subscription_id:found.subscription_id,router_id:found.router_id,digest},signal)})
      if (operation==='revoke') {
        if (args.confirm!==true || !await revoke(service,args.router_id,signal)) return fail('revoke_unverified','未确认撤销，请复查设备状态。')
        return done('revoked','已撤销云端上报权限。路由器文件仍保留，可通过 remove 移除。',{router_id:args.router_id})
      }
      const {router_id,hours=24,limit=5}=args
      const {digest,...result}=analysis.parse(await cloud(service,'rank',{router_id,hours,limit},signal))
      if (result.status==='available' && args.include_names) {
        const pub=result.publication_current===false
          ? await cloud(service,'match',{subscription_id:found.subscription_id,router_id,digest},signal)
          : await call('subscription probe',{id:found.subscription_id,mode:'list'},signal)
        const authNow=await call('auth status',undefined,signal)
        if (!digest || pub.digest!==digest || authNow.url!==service) return fail('context_changed','服务或发布版本已变更，请重新查询。')
        for (const group of result.groups) {
          for (const node of [...group.best,group.current].filter(Boolean)) node.name=safeName(pub.nodes[node.source_index-1])
        }
      }
      const notice=networkNotice(result)
      return done(result.status,notice+'仅表示路由器侧的网络测量。下载为当前出口样本，YouTube 探测仅代表连通性。无法推断视频卡顿或游戏对战延迟。',{...result,diagnosis:explainRouter(found,result),router_id,hours,method:'url-test'})
    } catch (err) {
      if (['unknown_host_key','host_key_changed','authentication_failed'].includes(err.message)) return fail(err.message,'请在本机核实 SSH 信任和权限，禁止跳过指纹校验。')
      return fail('unavailable','无法验证云端或软路由状态。请检查管理连接和插件版本，再核对原目标。')
    }
  }
  return {request}
}

export function registerRouter({register,response,run}) {
  const {request}=routerManager({run})
  const add=(action,description,fields)=>register(action,description,fields,async (args,signal,notify)=>{
    const result=await request(action,args,signal,notify)
    return response(result,result.status==='blocked')
  },'openclash_router')
  registerPolicy({register,response,request})
  const action=z.enum(['install','remove','upgrade'])
  add('plan','预检软路由 procd 常驻采集与云端分析。默认检查安装，更换程序保留登记用 upgrade，移除用 remove。无关联时先用 openclash_plan。',{
    connection_id:connectionKey.optional(),action:action.default('install')
  })
  add('apply','经用户确认后使用 openclash_router_plan 的 next.arguments 安装或移除路由器服务并验证。',{
    connection_id:connectionKey,action,revision:connectionKey,confirm
  })
  add('status','列出云端登记的软路由、最近上报、内存和状态。无需路由器 SSH 或本机关联。',{subscription_id:subscription.optional()})
  add('rank','查看云端按路由器、网络和配置分开的网页延迟排名及流量增量。',{
    router_id:rid,hours:z.int().min(1).max(168).default(24),limit:z.int().min(1).max(20).default(5),include_names:z.boolean().default(false)
  })
  add('revoke','经用户确认后仅撤销该设备的上报凭证，保留路由器安装和最近 7 天内的历史。',{router_id:rid,confirm})
}
