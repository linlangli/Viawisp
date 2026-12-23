// One protocol for the Skill, lightweight MCP clients and the terminal.
// Only execute crosses a write boundary. All plans go back through the same
// typed handlers for a fresh target, revision and permission check.
import { management, changes as managementChanges, recoveries, queries } from './management.mjs'
import { sceneKinds } from './catalog.mjs'
import { z } from 'zod'
import { homedir, hostname } from 'node:os'
import { connectionKey, hash } from './openclash-history.mjs'
import { ssh } from './ssh.mjs'
import { endpoint } from './onboarding.mjs'
import { connectService } from './servers.mjs'
import { openClashWorkflow, target } from './openclash-setup.mjs'
import { inspectOpenClash } from './openclash.mjs'
import { syncSubscription } from './openclash-sync.mjs'
import { routerManager } from './openclash-router.mjs'
import { kind, opts, partialOpts, videos } from './openclash-policy.mjs'

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const rid = z.string().regex(/^[a-f0-9]{32}$/)
const link = {
  ssh:target.optional(), subscription_id:id.optional(),
  subscription_name:z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/).optional()
}
const connection = {connection_id:connectionKey.optional()}
const service = {domain:endpoint.optional(),method:z.enum(['saved','file','service_ssh']).optional(),
  service_ssh:ssh.optional().describe('只接入已部署的订阅服务主机。绝不能填软路由。')}
const priorityGoals = ['collection','prioritize','unprioritize']
const syncGoals = ['sync','unsync','reschedule','refresh']
const changes = ['connectivity','connect','link','install','upgrade','uninstall','observe','prepare','test','enable',...priorityGoals,...syncGoals]
const undo = ['restore_connectivity','pause','rollback','remove']
const select = sceneKinds.map(id => 'optimize_' + id)
const details = {
  ...connection,...link,...service,router_id:rid.optional(),kind:kind.optional(),options:opts.optional(),videos:videos.optional(),
  download_probe:z.boolean().optional().describe('仅标准采集。授权后由路由器每小时最多下载一次 2 MiB，仅诊断。'),
  video_probe:z.boolean().optional().describe('仅标准采集，明确授权后开启 YouTube 轻量探测。'),
  report_choices:z.boolean().optional().describe('仅 collection，显式开启或关闭业务节点序号上报，省略保留原设置。'),
  mode:z.enum(['standard','latency','paused']).optional().describe('仅 collection。标准采集、仅延迟、暂停并保留心跳。'),
  seconds:z.union([z.literal(300),z.literal(360)]).optional(),
  verified:z.literal(true).optional().describe('仅用于用户已确认实战校准的 PS5 自动切换或订阅游戏优选'),
  layout:z.enum(['flat','nested']).optional().describe('仅用于 prioritize 并省略 kind。flat 将已开启业务合并为节点故障切换组，nested 恢复手选及直连。')
}
const inputs = {
  discover:{local_only:z.boolean().optional(),cloud_only:z.boolean().optional()},
  diagnose:{...connection,ssh:target.optional(),router_id:rid.optional(),check_service:z.boolean().optional(),compare_service:z.boolean().optional(),trace_service:z.boolean().optional(),test_resolvers:z.boolean().optional(),verify_subscription:z.boolean().optional()},
  status:{...connection,router_id:rid.optional(),view:z.enum(['scenes','rank','priority','selection','collection']).optional(),
    hours:z.int().min(1).max(168).optional(),include_names:z.boolean().optional()},
  plan:{goal:z.enum([...changes,...select]),...details,options:partialOpts.optional()},
  recover:{goal:z.enum(['status',...undo]),...connection,kind:kind.optional()},
  execute:{goal:z.enum([...changes,...undo]),...details,revision:connectionKey,confirm:z.literal(true)}
}
const descriptions = {
  discover:'软路由起点。列出当前服务、已登记设备和本机关联。cloud_only 仅查云端登记与心跳，无需本机关联。local_only 仅读本机，适用于云端离线。',
  diagnose:'只读检查。仅传 router_id 从云端诊断心跳、采集与补传。传已信任的 ssh 单独诊断 OpenClash，或传 connection_id 复核订阅及节点映射。',
  status:'用 view=collection 和 router_id 查云端心跳、队列和策略回执。查看 YouTube 和 PS5 当前分组最终节点用 view=selection 和 connection_id 实时读取，或只传 router_id 读取云端最后一次样本。云端上报和业务实测用 router_id，网页排名及网络质量报告用 view=rank，订阅家庭排序用 view=priority。本机实时策略只传 connection_id。不会切换。',
  plan:'只读预览。collection 仅传 router_id、mode、seconds，云端持久化采集设置。prioritize/unprioritize 用 router_id 启停家庭排序，另传 kind 可单独管理 youtube 或 ps5 的订阅优选。prioritize 单独传 layout=flat 将已开启业务合并为直接列出节点的分组，layout=nested 恢复手选与直连。sync/unsync 用 connection_id 设置或恢复 OpenClash 订阅自动更新，reschedule 调整单文件更新时间，refresh 立即执行单文件刷新。connect 复用服务，link 关联，install/upgrade/uninstall 管理采集器，标准采集自带业务观察，prepare 固定，test 实测，enable 自动。optimize_youtube/optimize_ps5 仅评估。',
  recover:'独立本地恢复预检。status 仅查看，pause 暂停某业务，rollback 回退并暂停，remove 结束观察或恢复两组原分流。无需云端在线。',
  execute:'唯一写入入口。用户明确授权当前计划后，复制 next.arguments 并加 confirm=true。执行前复核，执行后回读。'
}
const phase = z.enum(['none','unknown','passive','fixed','testing','auto','mixed'])
const fields = z.record(z.string(),z.unknown())
const output = z.object({result:z.strictObject({
  protocol:z.literal(1),goal:z.string(),status:z.enum(['input','ready','blocked','done']),
  outcome:z.string(),reason:z.string().nullable(),phase,planned_phase:phase.nullable(),
  data:fields,
  next:z.strictObject({
    kind:z.enum(['ask','confirm','stop','done']),message:z.string(),field:z.string().optional(),
    tool:z.enum(Object.keys(inputs).map(k=>'viawisp_'+k)).optional(),arguments:fields.optional(),
    choices:z.array(z.unknown()).optional()
  })
})})
const transitions={ask:'input',confirm:'ready',stop:'blocked',done:'done'}
const response=(goal,outcome,reason,next,data={})=>({
  protocol:1,goal,status:transitions[next.kind],outcome,reason:reason??null,
  phase:data.phase??'unknown',planned_phase:data.planned_phase??null,data,next
})
const stop=(goal,reason,message,data)=>response(goal,'blocked',reason,{kind:'stop',message},data)
const ask=(goal,reason,message,field,tool,args,choices,data)=>response(goal,'input',reason,{
  kind:'ask',message,field,...(tool && {tool:'viawisp_'+tool,arguments:args}),...(choices && {choices})
},data)
const finish=(goal,outcome,message,data)=>response(goal,outcome,null,{kind:'done',message},data)
const serviceRequired=goal=>ask(goal,'service_required','请提供已有服务的 HTTPS 域名或公网 IPv4，不含路径和令牌。只读诊断可直接用 viawisp_diagnose。','domain','plan',{goal:'connect'})
const invalid=goal=>stop(goal,'input','参数与任务不匹配。请核对目标、业务和本次预检结果。')
const collectorActions = {install:'install',upgrade:'upgrade',uninstall:'remove'}
const requiredTool = goal=>goal==='link'?'openclash_save':
  priorityGoals.includes(goal)||syncGoals.includes(goal)||['connectivity','restore_connectivity'].includes(goal)?'viawisp_execute':
  Object.hasOwn(collectorActions,goal)?'openclash_router_apply':'openclash_policy_apply'

// Only use values returned by an allowlisted handler. Do not forward an
// arbitrary next.tool, executable text, raw SSH output or an unvalidated plan.
function normalize(goal,value,executing=false) {
  const {status:outcome,reason,next,...data}=value
  if (reason==='service_required' && !executing) return serviceRequired(goal)
  if (outcome==='blocked') return stop(goal,reason,next.message,data)
  if (outcome==='input' && !executing) {
    if (reason==='choose_subscription') return ask(goal,reason,next.message,'subscription_id','plan',
      {goal:'link',...next.arguments},next.choices)
    if (reason==='router_required') return ask(goal,reason,next.message,'ssh','plan',
      {goal:'link',...next.arguments},next.connections)
  }
  if (outcome==='ready' && !executing && next.kind==='confirm' && next.tool===requiredTool(goal)) {
    const {action,...args}=next.arguments
    if (action!==(goal==='link'?undefined:collectorActions[goal]??goal)) return invalid(goal)
    const confirm={goal,...args}
    if (!z.strictObject(inputs.execute).safeParse({...confirm,confirm:true}).success) return invalid(goal)
    return response(goal,outcome,null,{kind:'confirm',tool:'viawisp_execute',arguments:confirm,message:next.message},data)
  }
  if (next?.kind==='done') return finish(goal,outcome,next.message,data)
  return stop(goal,'invalid_transition','未能验证任务状态，停止操作并复查原目标。')
}

function allowed(goal) {
  return goal==='collection'?['router_id','mode','seconds','report_choices','video_probe','download_probe']:goal==='link' ? Object.keys(link) : goal==='connect'?Object.keys(service):priorityGoals.includes(goal)?['router_id','kind',...(goal==='prioritize'?['verified','layout']:[])]:
    ['connection_id',...({prepare:['options'], test:['kind','videos'], enable:['kind','verified'],
      pause:['kind'],rollback:['kind']}[goal]??[])]
}
export const routerSchemas = Object.fromEntries([...changes,...select,...undo].map(goal=>{
  const schema=undo.includes(goal)?inputs.recover:inputs.plan
  return [goal,z.strictObject(Object.fromEntries(allowed(goal).map(k=>[k,schema[k]])))]
}))
export const routerQueries={status:z.strictObject(inputs.status),diagnose:z.strictObject(inputs.diagnose),
  discover:z.strictObject(inputs.discover)}
function validParameters(goal,args) {
  const allow=allowed(goal)
  return Object.keys(args).every(k=>args[k]===undefined || allow.includes(k)) &&
    (!args.layout || !args.kind && !args.verified) && (!args.verified || args.kind==='ps5') && (!args.videos || args.kind==='youtube')
}

function missingOptions(args) {
  const {options,goal}=args
  if (!options?.youtube && !options?.ps5) return ask(goal,'options_required','请选择业务。分组生效后立即固定到首项。','options','plan',args,
    [{youtube:{}},{ps5:{}},{youtube:{},ps5:{}}])
  const nodes=['请提供 2–4 个已核对的当前运行版本节点序号，首项为固定出口。']
  const questions={
    youtube:{height:['请选择目标画质。',[1080,2160]],streams:['请选择并发路数。',[1,2]],nodes},
    ps5:{device:['请核对 PS5 固定内网 IPv4。'],game:['请提供游戏代号。'],region:['请提供区服代号。'],
      destination:['请核对实际游戏目标 IPv4。'],port:['请核对实际游戏 UDP 端口。'],
      echo:['请提供已获授权的同区独立回显 IPv4，不能使用游戏服。'],echo_port:['请提供授权 UDP 回显端口。'],nodes}
  }
  for (const [business,items] of Object.entries(questions)) {
    if (!options[business]) continue
    for (const [field,[message,choices]] of Object.entries(items)) {
      if (options[business][field]===undefined) return ask(goal,'options_required',message,'options.'+business+'.'+field,'plan',args,choices)
    }
  }
}

export function taskManager({run, inspect=inspectOpenClash, home=homedir(), workflow, request, exchange, wait}) {
  const flow=workflow??openClashWorkflow({run,home,inspect})
  const router=request??routerManager({run,home,inspect}).request
  const local=(connection_id,signal)=>router('policy_plan',{action:'status',connection_id},signal)
  async function connect(args,execute,signal,notify) {
    const {goal,domain,method,service_ssh,revision}=args
    if (execute && !method) return invalid(goal)
    if (service_ssh && method!=='service_ssh') return invalid(goal)
    if (!domain) return execute?invalid(goal):serviceRequired(goal)
    const auth=async()=>{
      const reply=await run(['auth','status'],{},signal)
      if (reply.isError || !reply.structuredContent?.result) throw Error()
      return reply.structuredContent.result
    }
    const before=await auth()
    const origin='https://'+domain
    if (before.migration_pending) return stop(goal,'migration_pending','请先在完整版核对并迁移原凭证。')
    if (before.url===origin && before.admin && !before.v1 && !method) {
      const found=await router('status',{},signal)
      if (!found.routers || found.service!==origin) return stop(goal,found.reason??'context_changed','请检查原管理服务及云端能力。')
      return finish(goal,'connected','已复用当前管理员连接，订阅和计划均保留。',{service:origin})
    }
    if (!method) return execute?invalid(goal):ask(goal,'method_required','请选择本机已有凭证、私有接入文件或已授权的服务主机。','method','plan',args,['saved','file','service_ssh'])
    if (method==='service_ssh' && !service_ssh) return execute?invalid(goal):
      ask(goal,'service_host_required','请提供已部署 Viawisp 的服务主机 SSH 目标。不要使用软路由地址。','service_ssh','plan',args)
    const params={goal,domain,method,service_ssh}
    const scope=hash([hostname(),home,before.url,before.admin,before.v1,params])
    const data={service:origin,previous_service:before.url,method,service_ssh}
    if (!execute) return response(goal,'ready',null,{kind:'confirm',tool:'viawisp_execute',
      arguments:{...params,revision:scope},message:'将验证目标并设置本机服务连接。原服务端订阅、定时计划和路由器不变。'},data)
    if (scope!==revision || signal?.aborted) return stop(goal,'plan_changed','本机服务或目标已变化，重新预检。')
    await notify('正在验证已有服务和本机管理权限…')
    const result=await connectService(run,{domain,ssh:service_ssh,use_file:method==='file'},signal)
    const after=await auth()
    if (result.isError || after.url!==origin || after.v1 || !after.admin || after.migration_pending) {
      return stop(goal,'access_unverified','未核实目标 v2 管理员权限，请重新发现本机状态，不要重复连接。',{...data,current_service:after.url})
    }
    return finish(goal,'connected','已核实管理连接。请重新发现软路由。'+(method==='file'?'请清理本机接入文件。':''),data)
  }
  async function selectLocal(goal,tool,args,signal) {
    const index=await flow('plan',{},signal)
    if (!index.next?.connections) return normalize(goal,index)
    const rows=index.next.connections
    if (!rows.length) return ask(goal,'link_required','本机尚无关联。先核对已授权的软路由并单独预览保存关联。','ssh','plan',{goal:'link'})
    return ask(goal,'choose_connection','请选择本机受信的路由器关联。','connection_id',tool,args,rows)
  }

  async function read(tool,args,signal) {
    if (tool==='diagnose') {
      const checks=[args.check_service && 'link_check',args.compare_service && 'compare_service',
        args.trace_service && 'trace_service',args.test_resolvers && 'test_resolvers',
        args.verify_subscription && 'verify_download'].filter(Boolean)
      if (checks.length) {
        if (checks.length!==1 || !args.connection_id || args.ssh || args.router_id) return invalid(tool)
        if (checks[0]==='verify_download') return normalize(tool,await syncSubscription(
          {run,inspect,home,local,exchange,wait},{goal:'verify_download',connection_id:args.connection_id},signal))
        return normalize(tool,await router(checks[0],{connection_id:args.connection_id},signal))
      }
      if (args.router_id) {
        if (args.ssh || args.connection_id) return invalid(tool)
        return normalize(tool,await router('diagnose',args,signal))
      }
      if (args.ssh && args.connection_id) return invalid(tool)
      if (args.ssh) {
        const {source_digest,observation,...report}=await inspect(args.ssh,signal)
        if (report.error) return stop(tool,report.error,'请核对 SSH、OpenClash 运行状态和检查依赖。')
        return finish(tool,'inspected','已只读核对软路由。网页延迟仅用于筛选。',{ssh:args.ssh,report})
      }
      if (!args.connection_id) return ask(tool,'router_required','请提供已信任的软路由 SSH 目标，或用已保存的 connection_id 复核。','ssh',tool,{})
      return normalize(tool,await flow('plan',args,signal))
    }
    if (tool==='discover') {
      if (args.cloud_only) {
        if (args.local_only) return invalid(tool)
        const found=await router('status',{},signal)
        if (!found.routers) return normalize(tool,found)
        return finish(tool,'discovered','仅查云端，使用 router_id 管理采集。',{scope:'cloud',service:found.service,routers:found.routers,capabilities:found.capabilities})
      }
      const index=await flow('plan',{},signal)
      if (!index.next?.connections) return normalize(tool,index)
      const data={service:index.next.service,connections:index.next.connections,scope:args.local_only?'local':'cloud_and_local'}
      if (args.local_only) return finish(tool,'discovered','已列出本机关联，未访问云端。',data)
      const found=await router('status',{},signal)
      if (!found.routers) return stop(tool,found.reason,'无法读取云端登记。已有关联仍可通过 viawisp_recover 复查。',data)
      if (found.service!==data.service) return stop(tool,'context_changed','当前服务已改变，重新核对设备。')
      return finish(tool,'discovered','云端查询使用 router_id，本机操作使用 connection_id。多设备时按目标选择。',
        {...data,capabilities:found.capabilities,routers:found.routers})
    }
    if (args.view==='selection') {
      if (args.hours || args.router_id && args.connection_id) return invalid(tool)
      if (args.router_id) return normalize(tool,await router('selection',args,signal))
      if (!args.connection_id) return selectLocal(tool,tool,args,signal)
      return normalize(tool,await flow('selection',args,signal))
    }
    if (args.connection_id) {
      if (Object.keys(args).length!==1) return invalid(tool)
      return normalize(tool,await local(args.connection_id,signal))
    }
    if (args.hours && args.view!=='rank') return invalid(tool)
    if (['priority','collection'].includes(args.view) && args.include_names!==undefined) return invalid(tool)
    let {router_id,view='scenes',...options}=args
    if (!router_id) {
      const found=await router('status',{},signal)
      if (!found.routers) return normalize(tool,found)
      if (!found.routers.length) return stop(tool,'no_router','未发现登记的软路由。可先用 viawisp_discover 核对本机关联。')
      if (found.routers.length!==1) return ask(tool,'choose_router','请选择要查看的云端设备。','router_id',tool,args,found.routers,{service:found.service})
      router_id=found.routers[0].router_id
    }
    return normalize(tool,await router(view,{router_id,...options},signal))
  }

  async function perform(tool,args,signal,notify) {
    if (['discover','diagnose','status'].includes(tool)) return read(tool,args,signal)
    const {goal,confirm,revision,...params}=args
    const execute=tool==='execute'
    if (!validParameters(goal,params)) return invalid(goal)
    const approval=execute?{confirm,revision}:{}
    if (goal==='connect') return connect(args,execute,signal,notify)
    if (priorityGoals.includes(goal)) {
      if (goal==='collection' && (!params.mode || !params.seconds)) return invalid(goal)
      if (!params.router_id) {
        if (execute) return invalid(goal)
        const found=await router('status',{},signal)
        if (!found.routers) return normalize(goal,found)
        if (!found.routers.length) return stop(goal,'no_router','需要此订阅已登记的家庭采集器。')
        return ask(goal,'choose_router','请选择提供家庭排名的云端路由器登记。','router_id','plan',
          {goal,...params},found.routers,{service:found.service})
      }
      return normalize(goal,await router(goal==='collection'?'collection':'priority',{...params,action:goal,...approval},signal,notify),execute)
    }
    if (goal==='link') {
      if (execute && (!params.ssh || !params.subscription_id || params.subscription_name)) return invalid(goal)
      return normalize(goal,await flow(execute?'save':'plan',{...params,...approval},signal),execute)
    }
    if (!params.connection_id) return execute?invalid(goal):selectLocal(goal,tool,args,signal)
    const {connection_id}=params
    if (['connectivity','restore_connectivity'].includes(goal)) {
      return normalize(goal,await router('network',{connection_id,action:goal,...approval},signal,notify),execute)
    }
    if (syncGoals.includes(goal)) {
      const change=await syncSubscription({run,inspect,home,local,exchange,wait},args,signal,notify)
      return normalize(goal,change,execute)
    }
    if (Object.hasOwn(collectorActions,goal)) {
      const result=await router(execute?'apply':'plan',{connection_id,action:collectorActions[goal],...approval},signal,notify)
      return normalize(goal,result,execute)
    }
    if (select.includes(goal)) {
      const state=await local(connection_id,signal)
      if (!['observing','configured','absent'].includes(state.status)) return normalize(goal,state)
      const business=goal.slice('optimize_'.length)
      const route=state.routes?.find(r=>r.kind===business)
      const {next,...data}=state
      if (state.status==='observing' || state.status==='absent') {
        const cloud=await router('scenes',{router_id:state.router_id},signal)
        if (cloud.status==='blocked') return normalize(goal,cloud)
        if (cloud.service!==state.service || cloud.router_id!==state.router_id || cloud.state!=='healthy' ||
            (state.status==='observing' && cloud.observation?.since!==state.since) || !cloud.observation?.windows) return stop(goal,'waiting_observation','未取得完整业务窗口。请核对标准采集、设备版本和心跳，保留分流。',data)
        return finish(goal,'observing','被动统计仅说明业务活动。主动实测和切换需单独授权。',{...data,phase:'passive',
          observation:cloud.observation,activity:cloud.activity,source_version:cloud.source_version,
          publication_current:cloud.publication_current,measured_at:cloud.measured_at})
      }
      if (!route || state.state!=='ready') return stop(goal,'review_required','所选业务未准备或运行状态已变化。请复查既有分组，未覆盖。',data)
      return finish(goal,'configured','可用 viawisp_status 查询云端实测。实测、开启切换及恢复分别预检。',{...data,business})
    }
    if (!execute) {
      if (goal==='prepare') {
        const missing=missingOptions(args)
        if (missing) return missing
      }
      if (['test','enable','pause','rollback'].includes(goal) && !params.kind) return ask(goal,'kind_required','请选择业务。','kind',tool,args,sceneKinds)
      if (goal==='test' && params.kind==='youtube' && !params.videos) return ask(goal,'videos_required','请按并发路数提供不同的公开样片 ID。','videos',tool,args)
      if (goal==='enable' && params.kind==='ps5' && !params.verified) return ask(goal,'calibration','请先确认游戏实战、语音和组队正常，且同区回显与实战一致。','verified',tool,args)
    }
    const result=await router(execute?'policy_apply':'policy_plan',{action:goal,...params,...approval},signal,notify)
    return normalize(goal,result,execute)
  }
  return async (tool,args,signal,notify=()=>{})=>{
    try {
      const parsed=z.strictObject(inputs[tool]).safeParse(args)
      if (!parsed.success) return invalid(tool)
      return output.parse({result:await perform(tool,parsed.data,signal,notify)}).result
    } catch (error) {
      const reason=['host_key_changed','unknown_host_key','authentication_failed'].includes(error.message)?error.message:'unavailable'
      return stop(tool,reason,'无法验证操作结果，请先核对当前服务、本机关联和设备状态。不要重复执行。')
    }
  }
}

const managementInputs = {
  discover:{environment:z.literal(true),local_only:z.boolean().optional()},
  status:{task:queries}, diagnose:{task:queries},
  plan:{goal:z.literal('manage'),task:managementChanges},
  recover:{goal:z.literal('manage'),task:recoveries},
  execute:{goal:z.literal('manage'),revision:connectionKey,confirm:z.literal(true)}
}
const managementHelp = {
  discover:'传 environment=true 核对插件、运行中 MCP、Skill、服务端及采集器的构建与能力差异。local_only=true 禁止联网。',
  status:'传 task.action 查看 server/source/profile/subscription/monitor/network/device/history/job/receipt/client。可用订阅 ID 或 subscription_name。',
  diagnose:'用 task.action=network 按订阅查采集器、网络分级与订阅版本差异。传 task 做只读检查，支持订阅、监控、设备、服务和任务回执，不触发测速。',
  plan:'仅明确要求本机单次测速时用 device.probe。管理任务用 goal=manage 和 task。profile.patch 与 monitor.patch 按订阅 ID 或 subscription_name 定位，只传变化的 values。source.import 仅接受本机私密输入的编号。client.enable 默认只读。',
  recover:'传 goal=manage 和 task，undo 按回执撤销配置，subscription.rollback 恢复内容，server.restore 恢复快照。',
  execute:'管理任务仅传原 goal=manage、revision 和 confirm=true。回执 pending 时继续用 status 查询。'
}

export function registerTasks(server,run,{services=new Map(),mode='full'}={}) {
  const task=taskManager({run})
  const manage=mode==='guided'?null:management({run,services,mode})
  for (const [name,original] of Object.entries(inputs)) {
    const extra=managementInputs[name]
    const schema=manage?{...original,...extra}:original
    if (manage && original.goal) schema.goal=z.enum([...original.goal.options,'manage'])
    if (manage && extra.task) schema.task=extra.task.optional()
    if (manage && extra.environment) schema.environment=extra.environment.optional()
    server.registerTool('viawisp_'+name,{
      description:(manage?managementHelp[name]+' ':'')+descriptions[name],inputSchema:z.strictObject(schema),outputSchema:output,
      annotations:{readOnlyHint:name!=='execute',destructiveHint:name==='execute'}
    },async (args,{signal,_meta,sendNotification})=>{
      let progress=0
      const notify=message=>_meta?.progressToken===undefined?undefined:
        sendNotification({method:'notifications/progress',params:{progressToken:_meta.progressToken,progress:++progress,message}}).catch(()=>{})
      let result
      if (mode==='tasks' && name==='discover' && !Object.keys(args).length) args={environment:true}
      if (manage && (args.task || args.environment || args.goal==='manage')) {
        const input=z.strictObject(extra).safeParse(args)
        if(!input.success) result=invalid(name)
        else {
          const value=await manage(name,input.data,signal,notify)
          result=response(args.task?.action??name,value.outcome,value.reason,value.next,value.data)
        }
      } else result=await task(name,args,signal,notify)
      return {structuredContent:{result},content:[{type:'text',text:JSON.stringify(result)}],isError:result.status==='blocked'}
    })
  }
}
