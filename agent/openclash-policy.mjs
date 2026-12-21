import { sceneKinds, bindScenes } from './catalog.mjs'
import { hostname } from 'node:os'
import { z } from 'zod'
import { connectionKey,hash } from './openclash-history.mjs'
import { safeName } from './openclash-setup.mjs'
import { chromePath,measureVideos } from './openclash-playback.mjs'

const count=z.int().nonnegative()
const node=count.min(1).max(2000)
const nodes=z.array(node).min(2).max(4).refine(v=>new Set(v).size===v.length).describe('取路由器正在使用的版本的源序号，第一项为准备后固定的初始节点')
const digest=z.string().regex(/^[a-f0-9]{64}$/)
const rid=z.string().regex(/^[a-f0-9]{32}$/)
export const kind=z.enum(sceneKinds)
const mode=z.enum(['observe','paused','auto'])
const label=z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/)
const height=z.union([z.literal(1080),z.literal(2160)])
const streams=count.min(1).max(2)
const youtube=z.strictObject({nodes,height,streams})
const ps5=z.strictObject({nodes,device:z.ipv4().describe('用户确认的 PS5 固定内网 IPv4'),game:label,region:label,
  destination:z.ipv4().describe('已核验的单一游戏区服公网 IPv4'),port:count.min(1).max(65535),
  echo:z.ipv4().describe('仅限有权使用的同区 UDP 回显端点，禁止使用游戏服、PSN 或任意公共服务'),echo_port:count.min(1024).max(65535)})
const schemas = bindScenes({video:youtube, udp:ps5})
export const opts=z.strictObject(schemas).partial()
export const partialOpts=z.strictObject(Object.fromEntries(sceneKinds.map(id=>[id,schemas[id].partial().optional()])))
export const videos=z.array(z.string().regex(/^[a-zA-Z0-9_-]{11}$/)).min(1).max(2)
export const recoveryActions=['status','pause','rollback','remove']

// Preserve the original wire modes. "observe" by itself was ambiguous:
// a session marker, an old fixed video route, or an armed PS5 measurement.
export function routePhase(r, changed=false) {
  const unknown=changed || ['changed','unverified'].includes(r.guard)
  const auto_enabled=r.mode==='auto'
  const scheduled=r.kind==='ps5' && r.mode!=='paused'
  const test_state=r.testing ? 'running' : scheduled ? 'scheduled' : 'idle'
  const phase=unknown?'unknown':r.testing?'testing':auto_enabled?'auto':scheduled?'testing':'fixed'
  return { ...r, phase, test_state, auto_enabled, ...(r.event && {paused:r.mode==='paused' && r.event!=='prepared'}) }
}
function stateOf(state) {
  if (state.status==='observing' || state.observation) return {...state,phase:'passive'}
  const key=state.routes?'routes':'scenes'
  const routes=state[key]?.map(r=>routePhase(r,state.state==='changed')) || []
  const phases=new Set(routes.map(r=>r.phase))
  const phase=phases.size>1?'mixed':routes[0]?.phase??(state.state && state.state!=='healthy'?'unknown':'none')
  return {...state,phase,...(state[key] && {[key]:routes})}
}
const guard=z.enum(['idle','busy','warming','cooldown','manual','changed','unverified','probe_failed'])
const reason=z.enum(['missing','current_ok','no_qualified_node','decoder_limited','need_second_run','unstable','margin','improved'])
const numeric=z.number().nonnegative()
export const videoCost=z.object({
  multiplier:z.number().positive().max(1000).nullable(),state:z.enum(['normal','low','exhausted','expired','unknown','stale']),
  fetched_at:count.nullable(),expires_at:count.max(253402300799).nullable(),remaining_mib:numeric.nullable(),
  daily_mib:numeric.nullable(),allowance_mib:numeric.nullable().optional()
})
export const videoCandidate=z.object({index:node,cost:videoCost})
const stats=z.object({source_index:node,eligible:z.boolean(),cost:videoCost.optional(),packets:count.optional(),loss_pct:numeric.optional(),
  p95_ms:count.nullable().optional(),median_ms:numeric.nullable().optional(),jitter_p95_ms:count.nullable().optional(),
  quality_pct:count.optional(),stalls:count.optional(),waiting_ms:count.optional(),startup_ms:count.optional(),
  buffer_ms:count.optional(),dropped_pct:numeric.optional()})
const passive={mode:z.literal('observe'),passive:z.literal(true),since:count.positive()}
const cloudReport=z.object({
  video_costs:z.array(videoCandidate).max(4).optional(),
  observation:z.object({...passive,windows:count,snapshots:count,covered_seconds:count,youtube:count,psn:count,game:count}).optional(),
  state:z.enum(['waiting','healthy','partial','stale','version_mismatch','paused','revoked']),
  measured_at:count.nullable(),publication_current:z.boolean().nullable(),source_version:count.nullable(),digest:digest.optional(),
  activity:z.array(z.object({topic:z.enum(['youtube','game','psn']),exit:z.int().min(-1),devices:count,
    download_bytes:count,upload_bytes:count,last_seen:count})).max(20),
  scenes:z.array(z.object({kind,mode,guard,reason,nodes,current:node,changed_at:count,measured_at:count.nullable(),
    batches:count,streams:streams.nullable(),height:height.nullable(),ranking:z.array(stats).max(4),
    best:node.nullable(),suggested:node.nullable()})).max(2)
})

const errors={
  passive_only:'当前仅作被动观察。若要准备专用分组，请先单独预览 remove 结束本次观察。',
  locked:'路由器正在执行其他操作或已有探测，稍后复查状态。',
  different_suite:'一小时内请复用同一台电脑、相同样片和顺序，或等旧样本过期后重测。',
  storage:'无法安全保存或读取本次备份，先检查设备存储和权限。',
  exists:'已存在临时策略，请先查 status。如需替换，先确认移除旧策略。',
  absent:'未准备专用组。先预检 prepare。',
  unsupported:'请核对设备地址、候选、UDP 能力、原有 youtube_domain 规则、末尾 MATCH 和同名冲突。未接管共享组。',
  game_lock:'检测到游戏活动、未知连接或缺少连续 5 分钟空闲记录。待下一完整空闲窗口后重查。',
  runtime:'无法核对运行配置、内存、网络或控制器，暂缓变更。',
  ports:'专用回环端口被占用，未改动现有监听。',
  plan_changed:'目标、策略或候选已变动，请重新预检。',
  restored:'变更未通过验证，已核实恢复到变更前选择或配置。',
  restore_unverified:'恢复未通过核验，暂停操作，核对控制器、专用组和备份。',
  switch_unverified:'切换未通过核验，自动写入已暂停。请复查实际选择。',
  changed:'运行配置、规则或节点映射变化。请检查 OpenClash 状态，禁止继续套用旧方案。',
  scene_missing:'该业务尚无专用组。',
  manual:'检测到人工选路，请核对当前选择。重新启用前须明确授权。',
  calibration:'需先确认区服、实际对局路径、语音和组队正常，回显对比与游戏内反馈一致。',
  no_backup:'该组没有可回退的上次选择。',
  offline:'候选当前不可用，保留原选择。',
  guard:'游戏锁或运行状态变化，已阻止写入。',
  unverified_media:'无法验证每个媒体出口，已放弃本轮。请检查转发权限、播放情况和游戏活动。',
  probe_failed:'未取得完整实播，检查浏览器、回环转发、广告中断和流量预算。',
  input:'操作参数不完整或互相冲突，请按业务重新选择。'
}
const local=z.object({
  mode:passive.mode.optional(),passive:passive.passive.optional(),since:passive.since.optional(),
  status:z.enum(['observing','configured','absent','ready','prepared','paused','auto','removed','rolled_back','blocked','verified','testing','recorded','probing']),
  reason:z.enum(Object.keys(errors)).optional(),state:z.enum(['ready','changed']).optional(),
  already_detached:z.boolean().optional(),backup:connectionKey.optional(),current:count.optional(),previous:count.optional(),revision:connectionKey.optional(),
  digest:digest.optional(),streams:streams.optional(),height:height.optional(),nodes:nodes.optional(),
  routes:z.array(z.object({kind,mode,nodes,current:count,expected:node,previous:count,changed_at:count,cooldown_seconds:count,
    testing:z.boolean().optional(),event:z.enum(['enable','test','pause','manual','prepared','switched','rolled_back','unverified','changed'])})).max(2).optional()
})
const stop=(reason,message=errors[reason],extra={})=>({status:'blocked',reason,...extra,next:{kind:'stop',message}})
const done=(status,message,fields={})=>({status,...fields,next:{kind:'done',message}})
const plans={
  observe:'仅在原采集器登记观察起点，统计 YouTube、PSN 和游戏线索。保留现有规则和节点选择，不重载、不主动探测、不自动切换。只记录业务活动，无法推断播放质量或游戏延迟。',
  prepare:'保存选择和原配置指纹，再临时重载 Mihomo，连接可能短暂中断。所选业务将立即固定到候选第一项，创建专用组及回环监听。不会启动实测或自动切换。失败尝试恢复，不改写订阅。',
  enable:'仅开启所选专用组的自动切换。达到门槛并确认空闲后选择候选，保留上次选择，冷却 30 分钟。新连接出口可能变化。',
  pause:'暂停该业务的自动切换和定时探测，保留当前出口和规则。',
  rollback:'回退该组到上次选择并暂停自动切换，不关闭现有连接。',
  remove:'停用两项业务的智能选路，移除专用组和探测监听，恢复原始运行配置并保留其他组当前选择。重载可能短暂中断连接。',
  test:'通过此电脑的 Chrome 经软路由逐节点实播，上传数值摘要，不切换业务出口。本机每个 UTC 日合计最多约 1 GiB，注意节点倍率。'
}
const messages={
  observing:'软路由处于纯观察模式。保留原分流和出口，不主动探测或切换。用 openclash_router_scenes 核对下一次上报。',
  configured:'请核对实时分组、备份、手动覆盖和冷却状态。',absent:'当前没有临时业务策略。',
  prepared:'已核对专用分组和规则，出口固定到首项。主动实测和自动切换均未启动。',
  probing:'已启用 PS5 空闲时的同区回显测量。保持原选择，不自动切换。等待新样本。',
  paused:'已暂停自动选路，保留当前选择。',auto:'已启用该业务的受控切换，等待新窗口。此结果不表示已换节点。',
  removed:'已确认原分流生效，移除临时策略。',rolled_back:'已回读上次选择，自动选路已暂停。',
  recorded:'本轮实播已核实，等待下一完整窗口上报。用 openclash_router_scenes 复查后再测第二轮。'
}

export async function scenesRequest({args,service,found,query,names}) {
  const {digest:version,...result}=cloudReport.parse(await query())
  if (result.state!=='healthy' && result.scenes.length) return stop('changed')
  if (args.include_names && result.scenes.length) {
    const map=await names(version)
    if (!version || map.digest!==version || !Array.isArray(map.nodes)) return stop('changed')
    for (const scene of result.scenes) {
      for (const row of scene.ranking) row.name=safeName(map.nodes[row.source_index-1])
    }
  }
  const message=result.state!=='healthy'?'采集状态未就绪，暂不推荐。':
    result.observation?'仅统计本次观察近 24 小时内的完整窗口。YouTube、PSN 和游戏活动不能证明视频质量、PS5 身份或游戏延迟。':
    !result.scenes.length?'仅有近 24 小时活动线索，尚无业务实测。请核对路由端版本和专用组。':
    'best 仅代表通过门槛的实测候选，suggested 才表示达到改善条件。请同时核对 guard、mode 和时间。回显不代表游戏内延迟。'
  if (result.observation && (result.scenes.length || result.state!=='healthy')) return stop('changed')
  return done('scenes',message,{router_id:found.router_id,service,...stateOf(result)})
}

export async function policyRequest({args,operation,info,home,signal,notify,query,invoke,compat=false,binding,mediaRates=false}) {
  const {action,kind:scene,options,verified,videos,connection_id}=args
  const apply=operation==='policy_apply'
  if (apply && args.confirm!==true) return stop('confirmation_required','需要先预检和确认。')
  if (!info.process?.binary_matches && !(compat && info.process?.binary_matches===false && binding && recoveryActions.includes(action))) {
    return stop('collector_version','程序指纹不同或无法核验。可用 viawisp_recover 检查和恢复。更换程序需单独授权。')
  }
  const videoTest=action==='test' && scene==='youtube'
  if ((action==='prepare')!==!!options || options && !options.youtube && !options.ps5 ||
      (['enable','pause','rollback','test'].includes(action))!==!!scene ||
      videoTest!==!!videos ||
      verified!==undefined && (scene!=='ps5' || action!=='enable') || apply && action==='status') return stop('input')
  if (videoTest && !chromePath()) return stop('chrome_missing','请在已安装 Chrome 或 Chromium 的管理电脑执行实播。')
  if (apply) await notify('正在复核采集器归属、授权、策略和游戏锁…')
  const input={action,kind:scene,options,verified,...(videos && {suite:hash([hostname(),home,videos])})}
  const call=async data=>{
    const result=local.parse(await invoke(data))
    if (data.action!=='status') return result
    // Never expose a policy revision, file digest or unverified mode via status.
    const {revision,digest,...state}=result
    if (state.status==='configured' && state.state && state.backup && state.routes?.length &&
        new Set(state.routes.map(r=>r.kind)).size===state.routes.length) return state
    if (state.status==='observing' && state.passive && state.mode==='observe' && state.since && !state.routes?.length) return state
    if (state.status==='absent' && !state.routes?.length && !state.passive) return {status:'absent'}
    return state.status==='blocked'?state:{status:'blocked',reason:'runtime'}
  }
  const check=await call(input)
  const identity={ssh:info.ssh,service:info.service,router_id:info.router_id,subscription_id:info.subscription_id,connection_id,compatibility_recovery:compat}
  const issue=r=>stop(r.reason||'runtime',undefined,{...identity,backup:r.backup})
  if (check.status==='blocked') return issue(check)
  if (check.status==='observing' && ['observe','status'].includes(action) && check.passive && check.mode==='observe' && check.since) {
    return done(check.status,messages.observing,{...identity,...stateOf(check)})
  }
  if (action==='status' && ['configured','absent'].includes(check.status)) return done(check.status,messages[check.status],{...identity,...stateOf(check)})
  if (check.status!=='ready' || !check.revision) return stop('plan_changed')
  if (videoTest && (videos.length!==check.streams || new Set(videos).size!==videos.length)) return stop('input','请为每一路指定不同的公开样片 ID，数量与准备时的 streams 一致。')
  let video_costs
  if (!['pause','remove','rollback'].includes(action)) {
    const requested=options?.youtube?.nodes ?? (videoTest ? check.nodes : undefined)
    const cloud=cloudReport.parse(await query(requested))
    if (cloud.state!=='healthy' || !check.digest || cloud.digest!==check.digest) return stop('changed')
    if (requested && cloud.video_costs) {
      video_costs=cloud.video_costs
      if (hash(video_costs.map(r=>r.index))!==hash(requested)) return stop('changed')
    }
  }
  const fields={connection_id,action,kind:scene,options,verified,videos}
  const revision=hash([hostname(),identity,fields,check.revision,binding,video_costs])
  if (!apply) {
    const message=action==='remove' && check.passive ? '仅结束本次纯观察，保留常驻采集、历史、原分流和出口，不重载。':
      action==='test' && scene==='ps5'?'保持当前出口，开启空闲时同区授权 UDP 回显实测，每节点每轮 100 包共 3 轮。云端保留 7 天摘要。可暂停，不启用自动切换。':
      plans[action]+(action==='enable' && scene==='ps5'?'空闲时会向已授权的同区端点定时发送回显包。':'')
    const charges=(video_costs??[]).map(({index,cost})=>{
      const rate=cost.multiplier===null?'倍率未知':cost.multiplier+' 倍'
      const balance=cost.remaining_mib===null?'流量未知':'剩余 '+cost.remaining_mib+' MiB'
      const expiry=cost.expires_at?new Date(1000*cost.expires_at).toISOString().slice(0,10)+' UTC 到期':'到期时间未知'
      const warning=({expired:'已到期',exhausted:'已用尽',low:'预算紧张',stale:'数据过期'})[cost.state]
      return '#'+index+' '+[rate,balance,expiry,warning].filter(Boolean).join('，')
    }).join('。')
    const billing=charges?' 实播也消耗套餐流量，建议避开多倍和预算紧张的节点。'+charges+'。':''
    const planned_phase={observe:'passive',prepare:'fixed',test:'testing',enable:'auto',pause:'fixed',rollback:'fixed',remove:'none'}[action]
    return {status:'ready',...identity,...(video_costs && {video_costs}),backup:check.backup,current:check.current,previous:check.previous,nodes:check.nodes,planned_phase,
      streams:check.streams,height:check.height,next:{kind:'confirm',tool:'openclash_policy_apply',
        arguments:{...fields,revision},message:(compat?'程序指纹不同，将使用本机包的受限恢复程序，不替换采集器。':'')+message+billing}}
  }
  if (args.revision!==revision || signal?.aborted) return stop('plan_changed')
  await notify(action==='prepare'?'正在保存原选择、重载临时规则并回读…':videoTest?'正在检查实播通道和额度…':'正在执行并回读策略状态…')
  const confirmed={...input,revision:check.revision}
  let response=await call(confirmed)
  if (response.status==='blocked') return issue(response)
  if (videoTest && response.status==='testing') {
    const step=(action,extra)=>call({...confirmed,action,...extra})
    try {
      response=await measureVideos({home,ssh:info.ssh,plan:response,ids:videos,invoke:step,notify,signal,mediaRates})
    } catch (error) {
      await step('cancel').catch(()=>{})
      if (error.message==='budget') return stop('budget','今日实播额度不足，请等额度恢复。')
      return stop(error.message==='unverified_media'?'unverified_media':'probe_failed')
    }
  }
  if (response.status==='blocked') return issue(response)
  const expected={observe:'observing',prepare:'prepared',enable:'auto',pause:'paused',remove:'removed',rollback:'rolled_back',test:videoTest?'recorded':'probing'}
  if (response.status!==expected[action]) return stop('runtime')
  const state=await call({action:'status'})
  if (state.status==='blocked') return issue(state)
  if (videoTest) {
    if (state.status!=='configured' || state.state!=='ready' || !state.routes.some(r=>r.kind==='youtube' && !r.testing)) {
      return stop('changed')
    }
  } else {
    if (action==='observe') {
      if (state.status!=='observing' || !state.passive || state.mode!=='observe' || !state.since || state.since!==response.since) return stop('runtime')
      return done('observing',messages.observing,{...identity,...stateOf(state)})
    }
    if (action==='remove' && check.passive && state.status==='absent') return done('removed','已结束纯观察，原采集器和分流保留。',{...identity,phase:'none'})
    const route=state.routes?.find(r=>r.kind===scene)
    if (action==='remove' ? state.status!=='absent' :
      state.status!=='configured' || state.backup!==response.backup || state.state!=='ready' && action!=='pause' ||
      action==='prepare' && (state.routes?.length!==Object.keys(options).length || !Object.entries(options).every(([k,v])=>
        state.routes.some(r=>r.kind===k && routePhase(r).phase==='fixed' && r.event==='prepared' && r.current===v.nodes[0] && JSON.stringify(r.nodes)===JSON.stringify(v.nodes)))) ||
      action==='test' && (route?.mode!=='observe' || route.event!=='test') ||
      action==='enable' && route?.mode!=='auto' || action==='pause' && (route?.mode!=='paused' || route.event!=='pause') ||
      action==='rollback' && (route?.mode!=='paused' || route.event!=='rolled_back' || route.current!==response.current)) {
      return stop('readback','未核实操作后的实际状态。请先使用 viawisp_recover 查看当前策略，不要重复执行。',{...identity,backup:response.backup})
    }
  }
  return done(response.status,response.already_detached?'专用分组和规则已消失，仅清理旧登记，未覆盖现在的配置。':messages[response.status],{...identity,...stateOf(state),...response})
}

export function registerPolicy({register,request,response}) {
  const fields={connection_id:connectionKey,action:z.enum(['status','observe','prepare','enable','pause','rollback','remove','test']),
    kind:kind.optional(),options:opts.optional(),verified:z.literal(true).optional().describe('仅用户确认 PS5 实战校准后使用'),
    videos:videos.optional()}
  const handle=op=>async (args,signal,notify)=>{
    const result=await request(op,args,signal,notify)
    return response(result,result.status==='blocked')
  }
  register('scenes','查看同一台软路由的 YouTube 并发实播与 PS5 同区 UDP 实测排名、改善建议及保护状态。无需 SSH。',
    {router_id:rid,include_names:z.boolean().default(false)},handle('scenes'),'openclash_router')
  register('plan','只读预览。observe 纯观察，prepare 固定首项，test 传 youtube 和样片或 ps5 开启同区回显。恢复不依赖云端。',fields,
    handle('policy_plan'),'openclash_policy')
  register('apply','用户确认后，原样使用 openclash_policy_plan 的 next.arguments 并确认。准备或移除将临时重载 Mihomo。',
    {...fields,revision:connectionKey,confirm:z.literal(true)},handle('policy_apply'),'openclash_policy')
}
