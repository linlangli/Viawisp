// Session-scoped plans. The API also checks a signed revision inside its write transaction.
import { setTimeout as delay } from 'node:timers/promises'
import { randomBytes, createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { collectorVersion, explain, measurements, networkIssues, networkNotice } from './diagnostics.mjs'
import { analysis, routerRow } from './openclash-router.mjs'
import { scheduler } from './openclash-scheduler.mjs'
import { endpoint } from './onboarding.mjs'
import { bundle } from './servers.mjs'
import {templateErrors,templateGroups} from './templates.mjs'
import {subscriptionHealth} from './subscription-health.mjs'
import {cloudSync} from './subscription-sync.mjs'
import {verifyDownload} from './workflow-checks.mjs'
import {buildFailure,failedPublication} from './build-diagnostics.mjs'
import {acceptSource} from './source-admission.mjs'
import { ssh } from './ssh.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const name = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/)
const handle = z.string().regex(/^[a-f0-9]{32}$/)
const bySubscription = {id:id.optional(),subscription_name:name.optional()}
const snapshot = z.string().regex(/^[a-f0-9]{24}$/)
const operation = (action, fields) => z.strictObject({action:z.literal(action), ...fields})
const server = {domain:endpoint,ssh}
const patch = z.record(z.string(),z.unknown()).describe('只传变化字段。routing.exact / suffix / dns 为域名到分组的增量映射，null 移除单项。route_templates 按名称替换模板。google_dns 独立覆盖 google_access 的 DNS 开关。列表整体替换。')
export const changes = z.discriminatedUnion('action', [
  operation('device.probe',{...bySubscription,mode:z.enum(['network','download','youtube','both']),
    node:z.string().min(1).max(512).optional(),video:z.string().regex(/^[a-zA-Z0-9_-]{11}$/).optional()}),
  operation('policy.apply',{...bySubscription,groups:templateGroups}),
  operation('source.import',{id,values:z.strictObject({name,handle})}),
  operation('source.remove',{id}),
  operation('source.add',{...bySubscription,values:z.union([z.strictObject({source_id:id}),z.strictObject({source_id:id,name,handle})])}),
  operation('source.detach',{...bySubscription,values:z.strictObject({source_id:id})}),
  operation('profile.create',{id,values:patch}),
  operation('profile.patch',{...bySubscription,values:patch}),
  operation('profile.remove',{id}),
  operation('monitor.patch',{...bySubscription,values:z.strictObject({
    ai_monitor:z.boolean().optional(),auto_monitor:name.nullable().optional(),
    auto_monitor_ms:z.int().min(100).max(5000).nullable().optional()
  })}),
  operation('subscription.create',{id:id.describe('策略 ID'),values:z.strictObject({name})}),
  operation('subscription.edit',{...bySubscription,values:z.strictObject({name:name.optional(),paused:z.boolean().optional()})}),
  operation('subscription.bind',{...bySubscription,values:z.strictObject({profile:id})}),
  ...['refresh','unbind','remove'].map(k=>operation('subscription.'+k,bySubscription)),
  ...['run','enable','disable'].map(k=>operation('device.'+k,{...bySubscription,
    ...(k==='disable'?{}:{network:id.optional()}),...(k==='enable'?{minutes:z.int().min(5).max(1440).optional()}:{})})),
  ...['enable','rotate','revoke'].map(k=>operation('client.'+k,{id,...(k==='revoke'?{}:{
    role:z.enum(['read','manage']).default('read'),days:z.int().min(1).max(365).default(30)})})),
  ...['deploy','migrate','upgrade','repair','backup'].map(k=>operation('server.'+k,{
    ...server,...(k==='deploy'?{proxy:z.enum(['external','caddy']).optional()}:{})}))
])
export const recoveries = z.discriminatedUnion('action',[
  operation('undo',{id:handle.describe('配置变更回执')}),
  operation('subscription.rollback',{...bySubscription,values:z.strictObject({version:z.int().positive()})}),
  operation('server.restore',{...server,backup:snapshot})
])
export const queries = z.discriminatedUnion('action',[
  ...['source','subscription','profile','monitor','device','history'].map(k=>operation(k,
    k==='source'||k==='profile'?{id:id.optional()}:bySubscription)),
  operation('policy.compile',{...bySubscription,groups:templateGroups}),
  operation('subscription.health',{...bySubscription}),
  operation('subscription.quota',{...bySubscription}),
  operation('subscription.verify',{...bySubscription,route:z.strictObject({
    domain:z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i),
    target:name
  }).optional()}),
  operation('network',{...bySubscription,router_id:z.string().regex(/^[a-f0-9]{32}$/).optional()}),
  operation('receipt',{id:handle}),operation('job',{id}),operation('client',{}),
  operation('server',{domain:endpoint.optional(),ssh:ssh.optional()})
])

const sha = data => createHash('sha256').update(data).digest('hex')
const packagedFiles=(dir,pattern)=>readdirSync(dir,{recursive:true,withFileTypes:true})
  .filter(f=>f.isFile() && pattern.test(f.name))
  .map(f=>join(f.parentPath??f.path,f.name).slice(dir.length+1)).sort()
const fingerprint=(dir,files)=>sha(files.map(file=>file+'='+sha(readFileSync(join(dir,file)))).join('\n'))
const skillPath=join(root,'skills/viawisp')
const binaryCache=new Map()
function binaryDigest(arch) {
  try {
    const path=join(root,'router/bin/linux-'+arch)
    const {size,ino,mtimeMs,ctimeMs}=statSync(path)
    const key=[size,ino,mtimeMs,ctimeMs].join('/')
    if(binaryCache.get(arch)?.key!==key) binaryCache.set(arch,{key,value:sha(readFileSync(path))})
    return binaryCache.get(arch).value
  } catch { return null }
}
function fingerprints() {
  const agent=packagedFiles(join(root,'agent'),/\.(mjs|sh|rb|py)$/).map(f=>'agent/'+f)
  const local=['bin/viawisp','bin/viawisp.rb','lib/remote.rb','lib/subscription_check.rb','lib/device_probe.rb','lib/client_auth.rb',
    'router/catalog.json','router/viawisp.init','server/compose/manage.py','server/presets.json','server/diagnosis.json','server/build_diagnostics.json']
  return {
    version:JSON.parse(readFileSync(join(root,'package.json'))).version,
    mcp:fingerprint(root,[...agent,...local]),
    skill:fingerprint(skillPath,packagedFiles(skillPath,/\.md$/)),
    router:{amd64:binaryDigest('amd64'),arm64:binaryDigest('arm64')},
    server:JSON.parse(bundle()['package.json']).serverDigest
  }
}
function skillState() {
  const installed = {}
  const files=packagedFiles(skillPath,/\.md$/)
  const expected=fingerprint(skillPath,files)
  for (const [agent,path] of Object.entries({agents:join(homedir(),'.agents'),claude:process.env.CLAUDE_CONFIG_DIR||join(homedir(),'.claude')})) {
    const dir=join(path,'skills/viawisp')
    try { statSync(join(dir,'SKILL.md')) } catch { installed[agent]='missing'; continue }
    try { installed[agent]=fingerprint(dir,files)===expected?'matched':'different' }
    catch { installed[agent]='different' }
  }
  return installed
}

const stop = (reason,message,data={}) => ({status:'blocked',outcome:reason,reason,next:{kind:'stop',message},data})
const done = (data,message='已读取当前状态。') => ({status:'done',outcome:'verified',next:{kind:'done',message},data})
const receiptResult = (r,task={action:'receipt',id:r.receipt}) => {
  if (['queued','running'].includes(r.state)) return {
    status:'input',outcome:'pending',data:r,
    next:{kind:'ask',message:r.admission==='pending'?'机场预检中，未切换绑定。按原回执跟踪，勿重复导入。':'任务已提交，稍后用回执查询。尚未确认发布成功，勿重复执行。',
      tool:'viawisp_status',arguments:{task}}}
  if (r.state==='failed'){
    const data=failedPublication(r)
    const prefix=data.admission==='not_activated'?'机场未激活，未替换原订阅。核对后可从机场库重新选择。':'发布失败，'
    return stop('publication_unverified',prefix+data.diagnostic.message+'。'+data.diagnostic.advice+' 不要重复提交。',data)
  }
  if(r.action==='source.add'){
    if(r.state==='cancelled')return stop('publication_unverified','机场预检已取消，本次没有切换绑定。',r)
    if(!r.download_verified)return stop('unverified',r.admission==='published'?
      '机场已发布，当前下载内容尚未核验。请按原回执复查，不重复导入。':
      '未核实当前绑定、机场贡献或发布版本。请按原回执复查，勿重复执行。',r)
    return done(r,'新增机场通过 '+r.source.passed+' 个节点，已验证当前发布版本和下载内容。请在客户端刷新原订阅。')
  }
  if (r.state!=='done') return stop('publication_unverified','发布失败或无法核验。检查上次版本，支持撤销时先用 recover 预览。',r)
  return done(r,r.job?'发布任务已完成且订阅仍可读取，客户端需刷新。':'已核验变更回执。')
}
export const impact = {
  'subscription.remove':'永久删除链接和版本记录，所有客户端失效，无法撤销。',
  'subscription.rollback':'恢复历史内容，清除家庭排序，保留现有策略与计划。',
  'subscription.unbind':'解除绑定并停止该策略对本链接的定时更新。',
  'subscription.bind':'更改绑定，下一次发布后生效。',
  'subscription.refresh':'重新拉取并检测，成功后替换原链接的内容。',
  'subscription.create':'将新建独立链接并启动检测任务。',
  'subscription.edit':'改名或暂停、恢复会影响该链接的使用者。',
  'source.import':'保存或替换来源，关联策略下次检测时使用。',
  'policy.apply':'按模板更新指定分组并重新发布原订阅。离线验证分组结构，实际成员取决于发布时的检测。',
  'source.add':'新机场先加密存入机场库。仅预检通过且贡献可用节点时，才切换当前订阅的绑定并发布，随后核对原链接下载。失败不切换，保留机场库记录。',
  'source.detach':'先用剩余来源构建，检查通过后切换绑定并发布。失败时保留原绑定和原配置。',
  'source.remove':'移除未引用的来源。',
  'profile.create':'保存新策略，不创建订阅。',
  'profile.remove':'移除未绑定的策略及历史测量，撤销只能还原配置。',
  'profile.patch':'仅更新目标订阅的策略并重新发布，原链接不变。',
  'monitor.patch':'更改目标订阅的监控设置并重新发布，监控可能自动触发重筛。',
  undo:'恢复变更前的配置。涉及策略时重新检测并发布，不恢复历史测量。'
}
const summary = ({id,name,pid,paused,updated_at})=>({id,name,pid,paused,updated_at})
// Describes telemetry placement, independently of any publication or ranking policy.
function placement(entry,routers) {
  const candidates=routers.filter(r=>r.subscription_id===entry.id && r.state!=='revoked')
    .map(({router_id,state,last_sample,collection})=>({
      router_id,state,last_sample,link:collection?.link,applied:collection?.applied,mode:collection?.desired.mode
    }))
  return {mode:candidates.length?'home':'basic',local_background_required:false,
    latency_source:candidates.length?'router':'client',routers:candidates}
}
const safeProfile = ({id,name,sources,groups,interval_hours,ranking,ai_monitor,auto_monitor,auto_monitor_ms,google_access,google_dns,routing,route_templates,quota_label})=>
  ({id,name,sources,groups:groups?.map(g=>g.name),interval_hours,ranking,ai_monitor,auto_monitor,auto_monitor_ms,google_access,google_dns,routing,route_templates,quota_label})

export function management({run,services,mode='full',clock=Date.now,versions=fingerprints,dependencies=()=>scheduler().capabilities()}) {
  const loaded = versions()
  const plans = new Map()
  async function manage(tool,args,signal,notify) {
    const invoke = async (command,data) => {
      const reply=await run(command.split(' '),data?{data}:{},signal)
      const value=reply.structuredContent?.result
      if(command.startsWith('job status ') && ['failed','cancelled'].includes(value?.state)) return value
      // A failed publication has a valid receipt with an error code. The CLI
      // flags error-bearing responses; a transport error has no matching ID.
      if(value?.state==='failed'&&handle.safeParse(value.receipt).success&&
        (command==='server receipt '+value.receipt||command==='server task_execute'&&value.receipt===data?.body?.ticket?.split('.')[1]))return value
      if (reply.isError || (value?.error && !value?.receipt) || value==null) {
        const code=String(value?.error).match(/HTTP \d+ \(([a-z_]+)\)/)?.[1]
        throw Error(code || 'unavailable')
      }
      return value
    }
    const inventory=async (health,service)=>health.router_metrics===1?
      z.array(routerRow).parse(await invoke('subscription router',{action:'status',service})):[]
    const service = async (action,input) => {
      const handler=services.get('server_'+action)
      if (!handler) throw Error('unsupported')
      const result=await handler(input,signal,notify)
      if (result.isError) throw Error('server_check_failed')
      return result.structuredContent.result
    }
    try {
      const auth=await invoke('auth status')
      const current=versions()
      const changed=['version','mcp','skill','server','router'].filter(key=>JSON.stringify(loaded[key])!==JSON.stringify(current[key]))
      const stale=changed.length>0
      const localOnly=args.local_only===true
      const connected=auth.admin && !auth.v1 && !auth.migration_pending
      if(tool==='discover') {
        const host=dependencies()
        const data={mode,protocol:1,local_background_required:false,local_diagnostics:'on_demand',loaded,installed:current,restart_required:stale,skills:skillState(),
          dependencies:{...host.dependencies,browser:host.browser_found,mihomo:host.mihomo_found,user_service:host.user_service},
          service:auth.url,permission:auth.admin?'admin':auth.operator?'operator':'none',migration_pending:auth.migration_pending,
          server_check:localOnly?'skipped':!auth.url?'not_connected':!connected?'admin_required':'unavailable'}
        data.components={plugin:{version:current.version},mcp:{version:loaded.version,state:stale?'restart_required':'matched',changed},
          skills:data.skills,server:{state:data.server_check},collectors:[]}
        const catalog=await invoke('capability catalog')
        data.capabilities=catalog.capabilities.map(c=>c.id)
        data.scenes=catalog.scenes.map(s=>s.id)
        if (!localOnly && connected) {
          try {
            const health=await invoke('doctor')
            data.server={version:health.server_version??null,api:health.api,task_protocol:health.task_protocol??null,
              policy_templates:health.policy_templates===1,source_workflows:health.source_workflows===1,
              subscription_health:health.subscription_health===1,detach_preflight:health.detach_preflight===1,source_preflight:health.source_preflight===1,remote_clients:health.remote_clients===1,pending:health.pending,
              digest:!health.server_digest?'unknown':health.server_digest===current.server?'matched':'different'}
            data.components.server={version:data.server.version,state:data.server.digest,
              running:health.server_digest?.slice(0,12),target:current.server.slice(0,12),
              missing:['task_protocol','router_diagnostics','router_download','extension_catalog','source_preflight'].filter(k=>health[k]!==1)}
            data.server_check=health.task_protocol===1?'compatible':'upgrade_required'
            data.subscriptions=(await invoke('subscription list')).map(summary)
            const routers=await inventory(health,auth.url)
            data.components.collectors=routers.filter(r=>r.state!=='revoked').map(row=>collectorVersion(row,health,current.router))
            data.routers=routers.map(({router_id,subscription_id,state,last_sample})=>({router_id,subscription_id,state,last_sample}))
            for(const entry of data.subscriptions) entry.collection=placement(entry,routers)
          } catch { data.inventory_incomplete=true }
        }
        data.recommendations=[]
        if(stale) data.recommendations.push('restart_agent')
        if(!Object.values(data.skills).includes('matched') || Object.values(data.skills).includes('different')) data.recommendations.push('check_skill_installation')
        if(data.server_check==='upgrade_required') data.recommendations.push('preview_server_upgrade')
        else if(data.components.server.state==='different'||data.components.server.missing?.length) data.recommendations.push('check_server_build')
        if(data.components.collectors.some(c=>c.state!=='matched'||c.missing.length)) data.recommendations.push('check_collector_build')
        if(data.inventory_incomplete) data.recommendations.push('check_inventory')
        if(!auth.url) data.recommendations.push('connect_existing_service')
        return done(data,stale?'运行中的插件与安装包不同，请重启 Agent。':
          data.server_check==='upgrade_required'?'先预览服务端升级，保留现有连接。':'按当前权限和功能标记选择任务。版本指纹不同不代表版本更旧。')
      }
      const executing=tool==='execute'
      const saved=executing?plans.get(args.revision):null
      if(executing) {
        plans.delete(args.revision)
        if(args.confirm!==true || !saved || saved.expires<=clock() || saved.origin!==auth.url)
          return stop('expired','目标已变化或预览已失效，请重新预览。')
      }
      const task=saved?.task ?? (args.task && structuredClone(args.task))
      if (!task) return stop('task_required','需要指定任务。')
      if(stale && !['status','diagnose'].includes(tool)) return stop('restart_required','插件已更新，重启 Agent 后重新预览。')
      const {action}=task
      const [area,verb]=action.split('.')
      const report=(data)=>{
        if(tool!=='diagnose') return done(data)
        const issues=[]
        if(data.subscription?.paused) issues.push('paused')
        if(data.subscription && !data.subscription.pid) issues.push('unbound')
        if(data.subscription?.summary?.passed===0 || data.server?.passed===0) issues.push('no_available_nodes')
        if(data.subscription?.summary?.sources?.some(s=>s.state!=='online')) issues.push('source_degraded')
        if(data.subscription?.last_build_failure)issues.push('build_failure')
        if(data.local?.last?.failed_at) issues.push('device_probe_failed')
        if(data.router) {
          const {state,link,applied,mode}=data.router
          if(link!=='online') issues.push(link==='offline'?'router_offline':'heartbeat_unknown')
          if(applied===false) issues.push('settings_pending')
          if(mode==='paused') issues.push('collection_paused')
          if(state!=='healthy') issues.push('router_'+state)
          issues.push(...networkIssues(data.measurement))
        }
        if(data.task_protocol!==undefined && data.task_protocol!==1) issues.push('upgrade_required')
        if(data.ai?.failures || data.auto?.failures) issues.push('monitor_failures')
        return done({...data,issues,diagnosis:explain(data,issues)},data.measurement?networkNotice(data.measurement):issues.length?'发现需要核对的状态，未执行变更。':'已完成现有数据检查，未主动测速。')
      }
      const request=(preview, effect, context={})=>{
        if (preview.clears_device_history) effect+=' 将清除该订阅的设备测量记录。'
        if (preview.router_enrollments_removed?.length)
          effect+=' 将移除该订阅的软路由登记、家庭排序和上报历史，需重新接入。撤销不能恢复这些数据。'
        for(const [k,p] of plans) if(p.expires<=clock()) plans.delete(k)
        if(plans.size>=100) plans.delete(plans.keys().next().value)
        const revision=randomBytes(12).toString('hex')
        const expires=Math.min(clock()+300000,context.deadline??Infinity)
        plans.set(revision,{origin:auth.url,task,expires,...context})
        return {status:'ready',outcome:'ready',data:{service:auth.url,action,preview,expires:Math.floor(expires/1000)},
          next:{kind:'confirm',message:mode==='workflow'?effect:effect+' 请核对目标及影响，明确同意后执行。',tool:'viawisp_execute',arguments:{goal:'manage',revision}}}
      }
      if(area==='server' && task.ssh && task.domain) {
        const {domain,ssh,proxy,backup}=task
        const target={domain,ssh}
        const checking=verb==='deploy'||verb==='migrate'
        const inspect=await service(checking?'plan':'inspect',checking?{...target,proxy}:target)
        if(!verb) return done(inspect)
        if(inspect.blockers.length || inspect.maintenance_busy || inspect.plan?.maintenance_busy || (checking?inspect.plan?.action!==verb:!inspect.managed)
          || verb==='restore' && !inspect.snapshots.includes(backup))
          return stop('server_not_ready','请核对主机、部署方式、维护锁和快照。',{inspect})
        if(verb==='upgrade' && inspect.active_digest===loaded.server)
          return done({inspect},'当前服务与本机包指纹一致，无需升级。')
        // Free memory and disk vary between preflight and execution.
        const {memory_kib,disk_kib,...environment}=inspect.environment??{}
        const guard=sha(JSON.stringify({...inspect,environment}))
        if(!executing) return request({target,inspect,backup,version:loaded.version,target_digest:loaded.server},
          verb==='backup'?'在服务主机保存私有快照。':verb==='repair'?'启动停用的服务组件。':
          checking?'将在目标主机安装服务并启动计划，请核对反代、数据卷和证书协议。':
          '先备份，升级或恢复将重启整个实例，所有订阅可能短暂中断。',{guard})
        if(guard!==saved.guard) return stop('server_changed','部署状态有变化，请重新检查。')
        await notify?.('已复核主机和预览，正在执行服务操作…',undefined,'executing')
        const result=await service(verb,{...target,...(proxy?{proxy}:{}),...(backup?{backup}:{}),confirm:true})
        if(result.backup)await notify?.('viawisp:snapshot:'+result.backup)
        await notify?.('正在核验运行版本、快照和服务状态…',undefined,'verify')
        const verified=await service('inspect',target).catch(()=>null)
        if(!verified?.managed || verified.maintenance_busy || verified.blockers.length || (checking || verb==='upgrade') && verified.active_digest!==loaded.server ||
           ['upgrade','backup','restore'].includes(verb)&&!result.backup || verb==='restore'&&result.restored!==backup ||
           result.backup && !verified.snapshots.includes(result.backup) ||
           verb!=='backup' && !(await service('verify',target).catch(()=>null))?.verified)
          return stop('unverified','服务变更尚未验证，请检查服务状态，保留快照编号。',{result})
        return done({result,verified},'已复核目标主机与操作结果。')
      }
      if(!connected) return stop('admin_required','请先复用已有 v2 管理员连接，勿重复部署。')
      if(area==='server' && (task.ssh||task.domain)) return stop('invalid_target','请同时提供主机和域名。')
      const track=async receipt=>{
        const read=async()=>{
          const r=await invoke('server receipt '+receipt)
          if(r.receipt!==receipt||action==='source.add'&&
            (r.action!==action||r.subscription!==task.id||r.source_id!==task.values.source_id))throw Error('unverified')
          return r
        }
        let r=await read()
        for(let i=0;i<2 && ['queued','running'].includes(r.state);i++){
          await delay(600,undefined,{signal})
          r=await read()
        }
        if(r.action==='source.add'&&r.state!=='failed'){
          if(r.state==='done')await notify?.('正在核对机场贡献、发布版本和原订阅链接下载…',undefined,'verify')
          r=await acceptSource(r,{read,run,origin:auth.url,signal})
        }
        return receiptResult(r)
      }
      if(action==='receipt') return await track(task.id)
      if(action==='job') {
        const job=await invoke('job status '+task.id)
        return job.state==='done'?done(job,'任务已完成。'):receiptResult(job,task)
      }
      const health=await invoke('doctor')
      if(action==='server') return report({...health,task_protocol:health.task_protocol??null})
      if(action==='client') return done({clients:await invoke('server clients'),legacy:await invoke('server remote_mcp_status')})
      if(area==='client') {
        if(health.remote_clients!==1) return stop('upgrade_required','当前服务未提供独立客户端授权。')
        const clients=await invoke('server clients')
        const old=clients.find(c=>c.id===task.id)
        if(Boolean(old)===(verb==='enable') || executing && old?.revision!==saved.previous)
          return stop('client_changed','客户端已改变，请查询后明确选择启用、轮换或撤销。')
        const endpoint=auth.url+'/api/v2/mcp'
        if(!executing) return request({endpoint,client:task.id,before:old,role:task.role,days:task.days},
          verb==='revoke'?'仅撤销该客户端。':'覆盖本机剪贴板，旧凭证失效。可查看全部订阅的设备报告。'+
          (task.role==='manage'?'还可更改采集和排序。':'仅限查看。'),{previous:old?.revision})
        return done(await invoke('server clients',{client:task.id,action:verb,role:task.role,days:task.days,
          revision:old?.revision,endpoint,confirm:true}),'已回读客户端授权。若已复制请粘贴到可信客户端后清空剪贴板，勿在对话中发送。')
      }
      if(action==='source') return done({sources:(await invoke('source list')).filter(r=>!task.id||r.id===task.id)})
      if(action==='profile') return done({profiles:(await invoke('profile list')).filter(r=>!task.id||r.id===task.id).map(safeProfile)})
      if (['source.add','source.detach'].includes(action) && health.source_workflows!==1)
        return stop('upgrade_required','服务端尚不支持原子变更来源，请预览升级，不要拆分执行。')
      if(action==='source.add'&&health.source_preflight!==1)
        return stop('upgrade_required','服务端缺少机场预检和发布验收，请单独预览升级。未导入或修改绑定。')
      if(['profile.create','profile.patch'].includes(action)&&health.domain_routing!==1&&
          ['routing','route_templates','google_dns'].some(key=>Object.hasOwn(task.values,key)))
        return stop('upgrade_required','当前服务不支持独立域名与 DNS 策略。请单独预览服务升级，保留原配置。')
      if(area==='policy'&&health.policy_templates!==1)
        return stop('upgrade_required','服务未提供模板编译，请先单独预览服务升级。')
      const subscriptionTarget=['policy.compile','policy.apply','source.add','source.detach','profile.patch','monitor.patch','monitor','history','device','network','subscription'].includes(action)
        || area==='device' || area==='subscription' && verb!=='create'
      let entry
      if(subscriptionTarget) {
        const list=await invoke('subscription list')
        if(action==='subscription' && !task.id && !task.subscription_name) return done({subscriptions:list.map(summary)})
        const matches=mode==='workflow'&&!task.id&&!task.subscription_name?list:
          list.filter(r=>task.id?r.id===task.id:r.name===task.subscription_name)
        if(matches.length!==1 || task.id && task.subscription_name && matches[0].name!==task.subscription_name)
          return {status:'input',outcome:'target_required',reason:'ambiguous',data:{},
            next:{kind:'ask',field:'id',choices:(matches.length?matches:list).map(summary),message:'请指定唯一的订阅 ID。'}}
        entry=matches[0]
        if(!executing) {task.id=entry.id; delete task.subscription_name}
        if(['source.add','subscription.refresh'].includes(action)&&['queued','running'].includes(entry.source_admission))
          return stop('job_pending','已有机场预检任务，请先查询原回执，不重复导入或刷新。')
        const rank=async router_id=>analysis.parse(await invoke('subscription router',
          {action:'rank',service:auth.url,router_id,hours:24,limit:5}))
        if(action==='subscription.health'){
          const report=await subscriptionHealth({entry,subscription:summary(entry),invoke,run,origin:auth.url,
            signal,health,clock,rank,inventory:async()=>placement(entry,await inventory(health,auth.url))})
          const latest=report&&(await invoke('subscription list')).find(r=>r.id===entry.id)
          const after=await invoke('auth status')
          if(!latest||after.url!==auth.url||!after.admin||after.migration_pending||after.v1||
            JSON.stringify(summary(latest))!==JSON.stringify(summary(entry))||
            latest.source_admission!==entry.source_admission||
            JSON.stringify(latest.last_build_failure)!==JSON.stringify(entry.last_build_failure)||
            JSON.stringify(latest.summary)!==JSON.stringify(entry.summary))
            return stop('context_changed','检查期间实例、订阅或绑定变化，请重新检查。')
          return done(report.data,report.message)
        }
        if(action==='subscription.quota'){
          if(!entry.pid)return stop('binding_required','订阅未绑定策略。')
          const metrics=await invoke('profile metrics '+entry.pid)
          const sources=metrics.sources.map(({name,state,fetched_at,quota={},quota_hint={}})=>{
            const expires_at=quota.expires_at??quota_hint.expires_at
            return {name,state,fetched_at,expires_at,remaining_bytes:quota.remaining_bytes??quota_hint.remaining_bytes,
              remaining_percent:quota.remaining_percent,
              seconds_to_expiry:expires_at==null?undefined:expires_at-Math.floor(clock()/1000)}
          })
          return done({id:entry.id,sources},'最近一次采集，缓存可能滞后。缺失字段表示未知。')
        }
        if(action==='subscription.verify'){
          if(entry.paused)return stop('paused','订阅已暂停，跳过下载。')
          const report=await verifyDownload(run,auth.url,entry.id,signal,mode==='workflow',undefined,task.route)
          if(report?.verified===false)return stop('download_unverified','已确认链接失效或下载内容无效。',{id:entry.id,invalid_content:true})
          if(!report)return stop('download_unverified','下载或 YAML 检查未通过，请核对发布和订阅状态。',mode==='workflow'?{id:entry.id}:{})
          if(task.route&&report.route_match!==true)return stop('route_unverified','下载成功，但未确认该域名首先匹配指定分组。请检查当前发布与规则顺序。',{id:entry.id})
          return done(report,'已下载并解析订阅，未启动节点测速。')
        }
        if(area==='policy'&&!executing){
          task.action='policy.apply'
          task.values={groups:task.groups}
          delete task.groups
          if(action==='policy.compile'){
            const {preview}=await invoke('server policy_compile',{origin:auth.url,body:task})
            if(preview?.action!==task.action||preview.id!==entry.id||!verifiedCompilation(preview,task))
              return stop('unverified','编译结果与目标不符。')
            return done({preview},'模板分组已用离线样本通过 Mihomo 配置检查，未保存、发布或测试真实节点。')
          }
        }
        if(action==='subscription'){
          const subscription={...entry}
          if(entry.last_build_failure)subscription.last_build_failure=buildFailure(entry.last_build_failure)
          return report({subscription})
        }
        if(action==='history') return done({versions:await invoke('history list '+entry.id)})
        if(action==='monitor') return report({subscription:summary(entry),profile:entry.pid?safeProfile(await invoke('profile get '+entry.pid)):null,
          ai:entry.ai_monitor,auto:entry.auto_monitor})
        if(action==='network' || action==='device.enable') {
          const inventoryRows=await inventory(health,auth.url)
          const collection=placement(entry,inventoryRows)
          const data={subscription:summary(entry),collection,
            server:{passed:entry.summary?.passed,candidates:entry.summary?.candidates}}
          if(action==='network'&&health.router_metrics!==1)
            return report({...data,collection:{mode:'unknown'},note:'服务缺少软路由清单，家庭网络状态未知。'})
          const routers=collection.routers
          if(action==='network') {
            if(!routers.length && !task.router_id)
              return report({...data,note:'基础模式。服务端检查可用性，支持 url-test 的分组由客户端实测。没有家庭延迟样本，未启动电脑测速。'})
            const router=task.router_id?routers.find(r=>r.router_id===task.router_id):routers.length===1?routers[0]:null
            if(!router) return {status:'input',outcome:'target_required',data,
              next:{kind:'ask',field:'router_id',choices:routers,message:'请指定本订阅下唯一有效的软路由。'}}
            const {digest,activity,...measurement}=await rank(router.router_id)
            const row=inventoryRows.find(r=>r.router_id===router.router_id)
            return report({...data,router:{...router,queued:row.collection?.health?.queued},measurement,capabilities:measurements(row,health,measurement),
              sync:cloudSync(measurement,Math.floor(clock()/1000)),collector:collectorVersion(row,health,current.router),
              note:networkNotice(measurement)+'最近 24 小时云端记录。检查心跳、样本时间和版本。下载只代表该出口，YouTube 连通性不能证明播放流畅。未启动测速。'})
          }
          if(routers.length) return stop('router_registered','订阅已有软路由，请先查网络报告。如需比较当前电脑网络，可按需单次诊断。',data)
        }
        if(action==='device.probe') {
          const {mode,node,video}=task
          const browser=['youtube','both'].includes(mode)
          const host=dependencies()
          if(!host.mihomo_found || browser && !host.browser_found)
            return stop('device_unavailable',browser?'本机实播需要 Mihomo 和浏览器。':'本机诊断需要 Mihomo。')
          if(video && !browser) return stop('invalid_video','只有实播模式可指定视频。')
          const {nodes,digest}=await invoke('subscription probe',{id:entry.id,mode:'list'})
          if(!/^[a-f0-9]{64}$/.test(digest)) return stop('unverified','无法核对订阅版本。')
          if(executing && saved.digest!==digest) return stop('subscription_changed','订阅版本已变化，请重新选择节点。')
          if(!node || nodes.filter(n=>n===node).length!==1) return {status:'input',outcome:'target_required',data:{},
            next:{kind:'ask',field:'node',choices:nodes,message:'请指定一个完整节点名，仅在这台电脑上诊断一次。'}}
          if(!executing) return request({subscription:summary(entry),mode,node,video,upload:false},
            '在当前电脑上单次诊断，消耗流量，结果仅保存到本机，不上传、不注册后台任务。'+(browser?'将启动浏览器实播。':''),{digest})
          const sample=await invoke('subscription probe',{id:entry.id,origin:auth.url,digest,node,mode,video,confirm:true})
          if(sample.node!==node || sample.origin!=='device' || sample.uploaded) return stop('unverified','未能核实单次诊断结果。')
          return done({sample},'已完成本机单次诊断，未上传或修改策略。')
        }
        if(area==='device') {
          const device=(action,options={})=>invoke('subscription device',{id:entry.id,origin:auth.url,action,...options})
          const local=await device('status')
          if(!verb) return report({local,devices:await device('list')})
          if(verb!=='disable' && (!entry.pid||entry.paused||!health.device_metrics||!dependencies().mihomo_found))
            return stop('device_unavailable','请检查订阅绑定、暂停状态、Mihomo 和服务端采集支持。')
          const guard=sha(JSON.stringify([summary(entry),local]))
          if(!executing) return request({subscription:summary(entry),local,network:task.network,minutes:task.minutes},
            verb==='disable'?'停用本机定时任务。':(verb==='enable'?'将注册本机后台定时任务。':'本机执行一次。')+'对全部节点测速并上传设备和网络代号、节点序号与样本，会消耗流量。',{guard})
          if(guard!==saved.guard) return stop('device_changed','当前设备或订阅已变化。')
          const result=await device(verb,{network:task.network,minutes:task.minutes,confirm:true})
          const checked=await device('status')
          if(verb==='run'?JSON.stringify(result)!==JSON.stringify(checked.last):checked.configured!==(verb==='enable'))
            return stop('unverified','请复查本机任务状态。')
          return done({result,checked},'已核验本机任务结果。')
        }
      }
      if(health.task_protocol!==1) return stop('upgrade_required','服务端不支持带版本保护的任务，请先预览升级。')
      if(executing) {
        if(saved.remaining && !await remainingOnline(saved.remaining))
          return stop('context_changed','其他在线来源状态已变化，未解绑。请重新预览。')
        const receipt=saved.ticket.split('.')[1]
        try {
          const r=await invoke('server task_execute',{origin:auth.url,body:{change:task,ticket:saved.ticket,confirm:true}})
          if(r.receipt!==receipt) throw Error('unverified')
          return await track(receipt)
        } catch(e) {
          return stop(/^[a-z_]{1,48}$/.test(e.message)?e.message:'unverified','执行结果未确认。先查回执或当前配置，不自动重试。',{receipt})
        }
      }
      async function remainingOnline(ids){
        const age=clock()-Date.parse(entry.updated_at)
        if(entry.last_build_failure||!Number.isFinite(age)||age< -60000||age>86400000)return false
        const rows=entry.summary?.sources
        if(!Array.isArray(ids)||!ids.length||!Array.isArray(rows))return false
        const sources=await invoke('source list')
        return sources.some(({id,name})=>{
          if(!name||!ids.includes(id)||sources.filter(s=>s.name===name).length!==1)return false
          const matches=rows.filter(r=>r.name===name)
          const row=matches[0]
          return matches.length===1&&row.state==='online'&&Number.isSafeInteger(row.passed)&&row.passed>0
        })
      }
      const plan=await invoke('server task_plan',{origin:auth.url,body:task})
      if(plan.preview?.action!==action || plan.preview?.id!==task.id ||
        action==='source.add'&&(plan.preview.preflight!==true||plan.preview.source_id!==task.values.source_id||plan.preview.refresh!==true)||
        action==='policy.apply'&&!verifiedCompilation(plan.preview,task) ||
        !/^[0-9]{10}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(plan.ticket) ||
        !Number.isSafeInteger(plan.expires) || Number(plan.ticket.split('.')[0])!==plan.expires)
        return stop('invalid_preview','服务端预览与目标不匹配，未执行。')
      let remaining
      if(mode==='workflow'&&action==='source.detach'){
        if(plan.preview.preflight!==true)return stop('upgrade_required','服务端尚不支持解绑预检，请先升级服务。')
        const {source_id,before,after}=plan.preview
        if(source_id!==task.values.source_id||!Array.isArray(before?.sources)||!before.sources.includes(source_id)||
          JSON.stringify(before.sources.filter(id=>id!==source_id))!==JSON.stringify(after?.sources))
          return stop('invalid_preview','解绑来源与预览不匹配，未执行。')
        plan.preview.remaining_online=await remainingOnline(after.sources)
        if(plan.preview.remaining_online)remaining=after.sources
      }
      const warnings=plan.preview.compilation?.warnings??[]
      let effect=impact[action]
      if(plan.preview.remaining_online===false)effect+=' 无法核实其他在线来源有通过检测的节点，解绑可能导致订阅不可用。'
      if(warnings.includes('shared_ai_regions'))effect+=' 允许地区会影响本策略的全部 AI 来源组，不按地区顺序排序。'
      if(warnings.includes('removed_url_test_tolerance'))effect+=' 故障切换组将移除自动测速容差。'
      return request(plan.preview,effect+(plan.preview.clone?' 共享策略将复制并仅重绑当前订阅，关联设备历史可能重置。':''),
        {remaining,ticket:plan.ticket,deadline:plan.expires*1000})
    } catch(e) {
      if(args.task?.action?.startsWith('policy.')&&Object.hasOwn(templateErrors,e.message))
        return stop(e.message,templateErrors[e.message])
      return stop(/^[a-z_]{1,48}$/.test(e.message)?e.message:'unavailable','请核对权限、版本和目标状态，重新预览。未验证时勿重复执行。')
    }
  }
  // Expose only the read-only receipt identifier to the workflow journal.
  manage.receipt = revision => plans.get(revision)?.ticket?.split('.')[1]
  return manage
}

function verifiedCompilation(preview,task){
  const c=preview.compilation
  return c?.validation==='offline_mihomo_groups'&&c.live_nodes_checked===false&&
    Array.isArray(c.bindings)&&c.bindings.length===task.values.groups.length&&
    c.bindings.every(({name,preset},i)=>name===task.values.groups[i].name&&preset===task.values.groups[i].preset)
}
