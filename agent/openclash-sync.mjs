import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { spawnSync } from 'node:child_process'
import { z } from 'zod'
import { execute } from './ssh.mjs'
import { localSync } from './subscription-sync.mjs'
import { openClashWorkflow } from './openclash-setup.mjs'
import { hash, connectionKey } from './openclash-history.mjs'

const script=readFileSync(new URL('./openclash-sync.rb',import.meta.url),'utf8')
const reasons={
  download_failed:'已核对地址，软路由本次下载未通过。',
  path:'仅支持安全的标准 OpenClash 配置文件路径。',
  pending:'OpenClash 有未提交的设置或更新正在进行。请先核实当前操作。',
  changed:'来源或路由器设置已变化，请复查。',
  unsupported:'尚未验证此 OpenClash 的原生循环更新能力。',
  scoped_unsupported:'此设备无法验证按文件更新的支持或系统定时服务，未启用全局开关。',
  invalid_crontab:'无法安全读取此设备的系统定时配置，未启用全局更新。',
  watchdog:'没有核实运行中的 OpenClash 守护进程。',
  other_subscriptions:'全局自动更新还会影响其他订阅，未更改。请先核对订阅范围。',
  ambiguous:'配置名称重复或订阅过多，无法安全选择。',
  different:'当前文件已绑定其他下载地址，未覆盖。',
  transformed:'发现订阅转换或过滤，无法保证源配置一致。',
  retain_rules:'OpenClash 保留原规则，无法同步新分组。请先核对保留设置。',
  occupied:'预留的订阅记录名称已占用。请复查原设置。',
  drift:'此前设置已被修改，未覆盖。请检查 OpenClash 订阅和备份。',
  already_managed:'已有其他自动更新计划，保留原设置。',
  refresh_failed:'首次刷新未通过。先检查设置和运行状态，不要重复执行。',
  unverified:'未能验证 OpenClash 更新状态。请核对当前订阅、设置和备份。'
}
const digest=z.string().regex(/^[a-f0-9]{64}$/)
const state=z.object({
  alignment_backup:connectionKey.nullish(),same_sections:z.object({group_changes:z.array(z.enum(['structure','settings','members','other','自动切换','YouTube','PS5','家庭测速'])),modes:z.array(z.enum(['fake-ip','redir-host','absent','other'])).length(2),dns_keys:z.array(z.enum(['nameserver','proxy-server-nameserver','nameserver-policy','enhanced-mode','enable','listen','fallback','default-nameserver'])),custom_dns:z.boolean(),proxies:z.boolean(),'proxy-groups':z.boolean(),rules:z.boolean(),dns:z.boolean(),other:z.boolean()}).nullish(),
  utc_offset:z.int().min(-50400).max(50400).optional(),download_digest:digest.optional(),reason:z.enum(Object.keys(reasons)).nullable(),
  enabled:z.boolean(),minutes:z.int().nonnegative().nullable(),others:z.int().nonnegative(),
  same_address:z.int().nonnegative(),blank:z.int().nonnegative(),retain_rules:z.boolean(),
  scoped:z.boolean(),minute:z.int().min(0).max(59).nullable(),global:z.boolean(),
  guard:z.int().nonnegative().max(255).nullable(),
  timer_result:z.string().regex(/^(?:begin|rc=\d{1,3})$/).nullable(),
  timer:z.object({clock:z.int(),since:z.int(),owner:z.boolean(),running:z.int(),pending:z.boolean(),tab_dir:z.boolean(),
    service_enabled:z.boolean(),service_running:z.boolean(),standard_spool:z.boolean()}).nullable(),
  refresh_stage:z.enum(['unknown','not_seen','updated','unchanged','validation_failed','download_failed','started']),
  watchdog:z.boolean(),backup:connectionKey.nullable(),stamp:digest,
  record:z.enum(['matching','disabled','missing','different','transformed','ambiguous'])
})
const result=z.union([state,z.strictObject({reason:z.enum(Object.keys(reasons))})])
const blocked=(reason,message,fields={})=>({status:'blocked',reason,...fields,next:{kind:'stop',message}})
const done=(status,message,fields)=>({status,...fields,next:{kind:'done',message}})
const clean=({stamp,reason,download_digest,...safe})=>safe
const timerRunning=state=>state.timer?.service_enabled && state.timer.service_running &&
  state.timer.owner && state.timer.tab_dir && state.timer.running>0
const timerStopped=data=>blocked('timer_inactive',
  '已保存单文件记录，但未确认系统定时服务读取了该目录。请复核定时服务。可另行预检 refresh 刷新此文件，或用 unsync 恢复。',data)

// The plan sends only a digest for comparison. A missing record gets its
// private address over SSH stdin only after approval, never in MCP output.
export async function nativeSync(ssh,fields,signal) {
  const input=script+'\n__END__\n'+fields.join('\n')+'\n'+(['align','align_timer'].includes(fields[0])?script:'')
  const timeout=AbortSignal.timeout(fields[0]==='plan'?30000:240000)
  const output=await execute(ssh,'ruby -',input,signal?AbortSignal.any([signal,timeout]):timeout)
  const decoded=spawnSync('ruby',['-ryaml','-rjson','-e','puts JSON.generate(YAML.safe_load(STDIN.read))'],
    {input:output,encoding:'utf8',timeout:5000,maxBuffer:4096})
  return result.parse(JSON.parse(decoded.stdout))
}

// A pruned publication is never treated as a matched subscription. This
// proof authorizes only a preview for repairing a previously owned overlay.
export async function managedRepairBinding({service,ssh,subscription_id},report,url,signal,exchange=nativeSync) {
  const prefix=service+'/subscriptions/'
  const live=report?.runtime
  if(!/^https:\/\/[a-zA-Z0-9.-]+$/.test(service)||!url?.startsWith(prefix)||
     !/^[a-zA-Z0-9_-]{43}\.yaml$/.test(url.slice(prefix.length))||!digest.safeParse(report?.source_digest).success||
     !report.flags?.enable||report.mode!=='rule'||!report.proxies_read||!report.rules_read||
     !live?.nodes||live.providers||live.chained||report.source_nodes!==live.nodes||
     live.active_nodes!==live.nodes||live.aligned_nodes!==live.nodes)return
  const expected=createHash('sha256').update(url).digest('hex')
  const s=await exchange(ssh,['plan',report.source_digest,expected],signal)
  if(s.reason||!s.scoped||!s.enabled||s.global||!s.watchdog||s.guard!==0||s.record!=='matching'||
     !s.backup||s.minutes!==60||!timerRunning(s))return
  return {source:report.source_digest,binding:hash([subscription_id,expected,s.stamp,s.backup,s.minute])}
}

export async function syncSubscription({run,inspect,home,local,exchange=nativeSync,wait=sleep},
  {goal,connection_id,revision,confirm},signal,notify) {
  let evidence, mismatch, runtimeMismatch
  const verify=openClashWorkflow({run,inspect,home,identities:false,allowHistory:true,
    onMismatch:v=>{ mismatch=v },onVerified:v=>{ evidence=v },onRuntimeMismatch:v=>{runtimeMismatch=v}})
  const diagnosis=fields=>localSync({now:Math.floor(Date.now()/1000),publishedAt:evidence?.publishedAt,...fields})
  const check=()=>verify('plan',{connection_id},signal)
  const association=await check()
  if(goal==='verify_download'&&association.reason==='runtime_unverified'&&runtimeMismatch){
    const {report,current,publishedAt}=runtimeMismatch
    const unloaded=current&&report.source_modified>report.runtime_modified&&
      (report.runtime.aligned_nodes!==report.source_nodes||report.runtime.nodes!==report.source_nodes)
    const sync=diagnosis({publishedAt,matchesSource:current,runtime:unloaded?'not_loaded':'mismatch'})
    return blocked(association.reason,sync.label+'。'+sync.advice,{sync})
  }
  if (association.reason==='version_mismatch' && mismatch && ['verify_download','refresh'].includes(goal)) evidence=mismatch
  else if (association.status!=='verified' || !evidence) return blocked(association.reason??'unverified',association.next.message)
  const {facts,report}=evidence
  const {service,ssh,subscription_id,subscription_name}=facts
  const scope={service,ssh,subscription_id,subscription_name,connection_id}
  const policy=await local(connection_id,signal)
  if (!['absent','observing'].includes(policy.status) || policy.service!==service ||
      policy.subscription_id!==subscription_id) return blocked('policy','请核对常驻采集及本地选路。仅纯观察或无临时分流时可设置。',scope)
  const get=async args=>{
    const reply=await run(args,{},signal)
    if (!reply.isError) return reply.structuredContent?.result
  }
  const {url}=await get(['subscription','url',subscription_id])??{}
  const auth=await get(['auth','status'])
  const prefix=service+'/subscriptions/'
  if (!auth?.admin || auth.url!==service || auth.v1 || auth.migration_pending || !url?.startsWith(prefix) ||
      !/^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?$/.test(service) || !/^[a-zA-Z0-9_-]{43}\.yaml$/.test(url.slice(prefix.length))) {
    return blocked('context_changed','管理服务或订阅地址未通过核验。')
  }
  const expected=createHash('sha256').update(url).digest('hex')
  if (goal==='verify_download' || mismatch) {
    const proof=mismatch && await managedRepairBinding(scope,report,url,signal,exchange)
    if (mismatch && !proof)
      return blocked('unverified_profile','定时任务与原订阅地址未通过核对。')
    const checked=await exchange(ssh,['verify_download',digest.parse(report.source_digest),expected],signal)
    if (checked.reason || !checked.download_digest) {
      const sync=diagnosis({downloadFailed:checked.reason==='download_failed',transformed:checked.reason==='transformed'})
      return blocked('unverified','软路由未能校验已绑定的订阅下载，未刷新文件。'+sync.advice,{sync})
    }
    const current=await run(['subscription','probe'],{data:{id:subscription_id,mode:'list'}},signal)
    const publication=current.structuredContent?.result
    if (current.isError || !Array.isArray(publication?.nodes) || !publication.nodes.length ||
        digest.parse(publication.digest)!==checked.download_digest) {
      return blocked('unverified','未核实软路由下载内容与最新发布一致，请核对是否刚刚更新。')
    }
    if (goal==='refresh') {
      const f=checked.same_sections
      const timerOnly=f && !f['proxy-groups'] && f.group_changes.length>0 &&
        f.group_changes.every(x=>['settings','自动切换','家庭测速','YouTube','PS5'].includes(x))
      if(!f?.proxies||(!f['proxy-groups']&&!timerOnly)||!f.rules||!f.other||f.custom_dns||
         f.dns_keys.join(',')!=='enhanced-mode'||f.modes.join(',')!=='absent,redir-host'||
         !checked.backup||!checked.scoped||checked.guard!==0||checked.record!=='matching')
        return blocked('version_mismatch','仅支持修复原生更新遗漏的 DNS 模式，其他差异请先核对。')
      const nextRevision=hash([goal,connection_id,proof,checked.download_digest,checked.stamp,checked.backup,hash(script)])
      const data={alignment:true,timer_only:timerOnly,connection_id,subscription_id,minute:checked.minute,minutes:checked.minutes,nodes:publication.nodes.length}
      if(!confirm)return {status:'ready',...data,next:{kind:'confirm',tool:'viawisp_execute',
        message:timerOnly?'自动分组与云端不同。仅备份并更新定时校正程序，保留源文件和原计划，不重载 OpenClash。等待原生定时更新同步分组，20 秒后再下载同一订阅核对，读取失败最多重试三次。只在唯一差异是缺少 DNS 模式时校正，可能丢弃跨版本采集窗口。安装失败尝试回退。':'已核对云端原件，唯一区别是本地源文件缺少 enhanced-mode。备份源文件和任务脚本，恢复原订阅文件。保留定时和运行中的 DNS 模式，不重载 OpenClash。更新校正程序并现场调用。原生更新后等待 20 秒再下载同一订阅核对，读取失败最多重试三次，仅在相同差异时修复。失败尝试回退。可能丢弃跨版本采集窗口。',
        arguments:{action:goal,connection_id,revision:nextRevision}}}
      if(revision!==nextRevision || signal?.aborted)return blocked('plan_changed','预览后源文件、下载或任务变化。')
      await notify(timerOnly?'正在备份和更新定时校正程序，保留当前源文件。':'正在备份和校正订阅源文件，并核对原单文件任务。')
      const result=await exchange(ssh,[timerOnly?'align_timer':'align',report.source_digest,expected,checked.stamp,checked.backup,checked.download_digest],signal)
      const info={...data,backup:result.alignment_backup}
      if(result.reason||!result.alignment_backup||result.guard!==0||!result.enabled)return blocked('unverified',reasons.unverified,info)
      if(timerOnly)return done('scheduled','已复核校正程序及定时任务，尚未刷新源文件。请在下次原生更新后核对下载及上报。',info)
      const after=await check()
      if(after.status!=='verified'||evidence.report.source_digest!==checked.download_digest||
        evidence.facts.subscription_id!==subscription_id||evidence.facts.service!==service)return blocked('unverified',reasons.unverified,info)
      return done('synced','源文件已与本次云端原件逐字节匹配，运行节点和单文件定时任务已复核。',info)
    }
    const matchesSource=checked.download_digest===report.source_digest
    const f=checked.same_sections
    const transformed=!!(mismatch&&f?.proxies&&f['proxy-groups']&&f.rules&&f.other&&!f.custom_dns&&
      f.dns_keys?.join(',')==='enhanced-mode'&&f.modes?.join(',')==='absent,redir-host')
    const sync=diagnosis({checked,matchesSource,runtime:mismatch?'unknown':'aligned',transformed,
      publishedAt:matchesSource||facts.source_version?evidence.publishedAt:undefined})
    return done('verified','本次下载与云端一致。'+sync.label+'。'+sync.advice+'未刷新文件或重载。',{
      connection_id,subscription_id,sync,verified:true,nodes:publication.nodes.length,
      same_sections:checked.same_sections,refresh_stage:checked.refresh_stage,timer_result:checked.timer_result,matches_source:checked.download_digest===report.source_digest,enabled:checked.enabled,
      minute:checked.minute,minutes:checked.minutes})
  }
  const read=source=>exchange(ssh,['plan',digest.parse(source),expected],signal)
  const preview=await read(report.source_digest)
  const data={...scope,...clean(preview),phase:policy.status==='observing'?'passive':'none',
    nodes:facts.nodes,source_version:facts.source_version,edition:evidence.publication.edition===true}
  if (preview.reason) return blocked(preview.reason,reasons[preview.reason],data)
  if (goal!=='unsync' && preview.scoped && preview.backup && preview.guard!==0) {
    return blocked('guard','单文件任务的运行条件已变化，请复查活动配置和更新记录。',data)
  }
  const reschedule=goal==='reschedule'
  const refresh=goal==='refresh'
  const enable=goal!=='unsync'
  if (enable && !refresh && preview.scoped && preview.backup && !timerRunning(preview)) return timerStopped(data)
  if ((reschedule || refresh) && (!preview.scoped || !preview.backup || preview.guard!==0)) {
    return blocked('unverified','仅可操作已核验的单文件定时任务。',data)
  }
  const nextRevision=hash([goal,connection_id,evidence.revision,policy.status,policy.router_id,
    {...preview,timer:preview.timer?.since},expected])
  if (confirm && (revision!==nextRevision || signal?.aborted)) return blocked('plan_changed','目标或设置已变化，请重新预检。',data)
  if (!refresh && !reschedule && enable===!!preview.backup) return done('current','设置已符合要求，无需修改。',data)
  const message=refresh?'立即执行已核验的单文件刷新。保留原备份、定时和其他订阅，重载可能短暂断网。':
    reschedule?'将此单文件任务调整为约两分钟后首次执行，之后每小时执行一次。保留原备份和其他任务，重载可能短暂断网。':enable?
    '将备份当前配置和更新设置，'+(preview.record==='missing'?'为活动文件添加此订阅，':'复用匹配的订阅，')+
    (preview.scoped?'保留全局开关与其他订阅，添加每小时仅刷新此文件的系统定时任务。约两分钟内首次执行。':
      '启用 OpenClash 原生每 60 分钟更新并立即刷新一次。')+
    '重载可能短暂断网。可用 unsync 恢复更新设置。':
    '恢复本工具保存的更新设置，移除本工具新增的订阅记录及本地备份。保留已下载配置和云端分组。'
  if (!confirm) return {status:'ready',...data,next:{kind:'confirm',tool:'viawisp_execute',message,
    arguments:{action:goal,connection_id,revision:nextRevision}}}
  const backup=preview.backup??randomBytes(12).toString('hex')
  await notify(refresh?'正在执行已核验的单文件刷新…':reschedule?'正在核对并重新安排单文件更新…':enable?'正在备份并设置订阅更新，首次刷新可能重载 OpenClash…':'正在恢复原更新设置…')
  const applied=await exchange(ssh,[goal,report.source_digest,expected,preview.stamp,backup,
    enable && preview.record==='missing'?url:''],signal)
  const actual={...data,...clean(applied)}
  if (applied.reason) return blocked(applied.reason,reasons[applied.reason],actual)
  if (!enable && !applied.backup && !applied.enabled) return done('restored','已回读原更新设置，保留当前配置。',actual)
  if (!enable || applied.backup!==backup || !applied.enabled) return blocked('unverified',reasons.unverified,actual)
  if (preview.scoped && !refresh) {
    if (!applied.scoped || applied.global || applied.minutes!==60 || applied.minute===null ||
        !applied.watchdog || applied.guard!==0 || applied.record!=='matching') return blocked('unverified',reasons.unverified,actual)
    if (!timerRunning(applied)) return timerStopped(actual)
    return done('scheduled','已回读单文件定时任务。约两分钟后复查运行分组及源文件，确认首次下载。',actual)
  }
  await notify('正在核验活动源文件、内核运行状态、订阅绑定及更新周期…')
  for (let i=0;i<12;i++) {
    await wait(5000,undefined,{signal})
    const after=await check()
    if (after.status!=='verified' || evidence.publication.version) {
      if (refresh && ['download_failed','validation_failed','not_seen'].includes(applied.refresh_stage)) break
      continue
    }
    if (evidence.facts.service!==service || evidence.facts.subscription_id!==subscription_id) break
    const fresh=await read(evidence.report.source_digest)
    if (fresh.reason || !fresh.enabled || fresh.minutes!==60 || fresh.backup!==backup ||
        fresh.record!=='matching' || !fresh.watchdog || (refresh?(!fresh.scoped || fresh.guard!==0):!evidence.facts.auto_update)) continue
    if (fresh.scoped && !timerRunning(fresh)) return timerStopped({...actual,...clean(fresh)})
    if (refresh && ['download_failed','validation_failed'].includes(fresh.refresh_stage)) break
    return done('synced','已核验订阅版本、运行内核和每 60 分钟的更新设置。',{...actual,...clean(fresh),
      source_version:evidence.facts.source_version,nodes:evidence.facts.nodes,edition:evidence.publication.edition===true})
  }
  return blocked('unverified',reasons.unverified,actual)
}
