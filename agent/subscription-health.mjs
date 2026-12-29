// Read-only projection for the MCP client. Public output is constructed from
// counts, fixed codes and labels; never forward API bodies or exceptions.
import {z} from 'zod'
import {cloudSync} from './subscription-sync.mjs'
import {verifyDownload} from './workflow-checks.mjs'
import {buildFailure} from './build-diagnostics.mjs'
import {safeName} from './openclash-setup.mjs'

import {requestTrace,httpReason} from './source-trace.mjs'
const count=z.int().nonnegative()
const percent=z.number().min(0).max(100).nullable()
const sourceState=z.enum(['online','cache','missing'])
const failure=z.enum(['source_access','source_timeout','source_tls','source_http','source_format','source_unavailable'])
const stats=z.object({
  request_trace:requestTrace.nullish().catch(null),
  name:z.string().max(80),observed_at:count.nullable(),latest_state:sourceState.nullable(),
  last_success_at:count.nullable(),fetch_error:failure.nullable().catch(null),
  cache_fetched_at:count.nullable(),same_error_failures:count,
  attempts_24h:count,successes_24h:count,success_pct_24h:percent,consecutive_failures:count.nullable(),
  pass_pct:percent,previous_pass_pct:percent,pass_delta_pp:z.number().min(-100).max(100).nullable()
})
const history=z.object({id:z.string(),pid:z.string().nullable(),updated_at:z.string(),
  checked_at:count,interval_hours:count.nullable(),due:count.nullable(),
  sources:z.array(stats),history_limited:z.boolean()})
const number=x=>count.safeParse(x).success?x:null
const labels={normal:'正常',transient:'短暂异常',cached:'缓存可用',persistent:'持续异常',
  restricted:'访问受限',suspected_invalid:'疑似失效',unknown:'证据不足'}
const reasons={source_access:'访问被拒绝',source_timeout:'请求超时',source_tls:'TLS 失败',
  source_format:'格式异常',source_http:'HTTP 异常',source_unavailable:'请求失败'}
function sourceRow(name,published,record,now){
  const state=sourceState.safeParse(published?.state).data??null
  const latest=record?.latest_state??null
  const passed=number(published?.passed)
  const error=record?.fetch_error??null
  const n=record?.consecutive_failures
  // Diagnostic labels are independent from detach and node eligibility.
  let status='unknown'
  if(latest==='online')status='normal'
  else if(error==='source_access')status='restricted'
  else if(latest==='missing'&&record?.same_error_failures>=3&&error==='source_format')status='suspected_invalid'
  else if(n>=2)status='persistent'
  else if(latest==='cache'&&state==='cache'&&passed>0)status='cached'
  else if(latest)status='transient'
  const fetched=record?.cache_fetched_at
  return {...record,name,status,label:labels[status],state,latest_state:latest,fetch_error:error,
    cause:httpReason(record?.request_trace?.http_status)??reasons[error]??null,passed,tested:number(published?.tested),isolated:number(published?.isolated),
    cache_age_seconds:latest==='cache'&&fetched!=null&&fetched<=now?now-fetched:null}
}

export function sourceHealth(summary,details,now){
  const rows=new Map((summary?.sources??[]).map(r=>[r.name,r]))
  const records=new Map((details?.sources??[]).map(r=>[r.name,r]))
  const names=new Set([...rows.keys(),...records.keys()])
  const sources=[...names].map(name=>sourceRow(name,rows.get(name),records.get(name),now))
  const passed=number(summary?.passed)
  const published=sources.filter(r=>rows.has(r.name))
  const complete=published.length>0&&published.every(r=>r.state&&r.passed!=null)&&
    published.reduce((n,r)=>n+r.passed,0)===passed
  const cached=complete?published.reduce((n,r)=>n+(r.state==='cache'?r.passed:0),0):null
  for(const row of sources){
    row.contribution_pct=complete&&passed&&row.passed!=null?Math.round(1000*row.passed/passed)/10:null
    row.name=safeName(row.name)
  }
  return {sources,passed,candidates:number(summary?.candidates),isolated:number(summary?.isolated),
    cached_passed:cached,cache_share_pct:complete&&passed?Math.round(1000*cached/passed)/10:null}
}

async function optional(fn,signal){
  try{return await fn()}catch(err){if(signal?.aborted)throw err;return null}
}

export async function subscriptionHealth({entry,subscription,invoke,run,origin,signal,health,clock,inventory,rank}){
  const {id,pid,updated_at}=entry
  const findings=[],priority=['critical','warning','unknown']
  const note=(code,advice,level='warning')=>{
    if(!findings.some(f=>f.code===code))findings.push({code,level,advice})
  }
  const detail=pid&&health.subscription_health===1?
    await optional(async()=>history.parse(await invoke('subscription health '+id)),signal):null
  if(detail&&(detail.id!==id||detail.pid!==pid||detail.updated_at!==updated_at))return
  const now=detail?.checked_at??Math.floor(clock()/1000)
  const {sources,...publication}=sourceHealth(entry.summary,detail,now)
  let interval=detail?.interval_hours??null
  if(!pid)note('unbound','核对订阅的策略绑定。')
  else if(!detail){
    const profiles=await optional(()=>invoke('profile list'),signal)
    interval=number(profiles?.find(r=>r.id===pid)?.interval_hours)
    note('history_unavailable',health.subscription_health===1?'来源历史不可用，请稍后重查。':'旧服务仅展示发布摘要，完整历史需要服务端支持。','unknown')
  }
  const download=entry.paused?{state:'skipped'}:
    await verifyDownload(run,origin,id,signal,true)
  const countsMatch=download?.verified&&publication.passed!=null?
    download.nodes===publication.passed+(download.emergency_nodes??0):null
  if(entry.paused)note('paused','订阅已暂停，跳过下载。')
  else if(download?.verified===false)note('invalid_content','原链接下载或解析失败，请核对发布状态。','critical')
  else if(!download)note('download_unknown','未能确认下载，请检查管理连接。','unknown')
  else if(countsMatch===false)note('count_mismatch','下载节点总数与发布统计不一致，请核实当前下发版本。')
  const lastFailure=entry.last_build_failure?buildFailure(entry.last_build_failure):null
  if(lastFailure)note('build_failure','最近刷新失败，请查看构建诊断。')
  if(['queued','running'].includes(entry.source_admission))note('pending','机场预检尚未完成，先查询原任务。')
  if(publication.passed===0)note('no_available_nodes','核对机场及当前发布内容。','critical')
  if(publication.isolated>0)note('isolated','核对已隔离的配置异常节点，勿当作测速失败。')
  if(sources.some(r=>r.status==='restricted'))note('source_access','核对机场订阅授权、有效期和访问限制。')
  if(sources.some(r=>r.latest_state==='missing'||r.status==='persistent'))
    note('source_degraded','查看来源拉取历史，保留可用缓存，不自动解绑。')
  if(sources.some(r=>r.state==='cache'||r.latest_state==='cache'))
    note('source_cache','检查缓存时间和可用节点贡献，等待上游恢复。')
  if(sources.some(r=>r.passed===0))note('zero_contribution','核对来源的配置隔离、检测及筛选统计。')
  if(!sources.length||publication.passed==null||publication.cached_passed==null||interval==null&&pid||
    detail&&sources.some(r=>r.status==='unknown'||r.state===null))
    note('insufficient_evidence','缺少发布或计划数据，请核对策略与最近构建。','unknown')
  const collection=health.router_metrics===1?await optional(inventory,signal):null
  if(!collection)note('inventory_unknown','软路由登记信息不完整，无法判断同步状态。','unknown')
  const routers=[]
  for(const router of collection?.routers??[]){
    const report=await optional(()=>rank(router.router_id),signal)
    const sync=cloudSync(report,now)
    routers.push({...router,sync,measurement:report?.status??'unknown',network:report?.network_health?.level??'unknown'})
    if(router.link!=='online'||router.applied===false||router.mode==='paused')
      note('collection_unconfirmed','核对心跳和采集设置，采集状态不代表订阅已同步。')
    if(!['current','derived'].includes(sync.state))note('sync_'+sync.state,sync.advice,sync.state==='unknown'?'unknown':'warning')
    if(['critical','warning'].includes(report?.network_health?.level))
      note('network_'+report.network_health.level,'用 network 核对家庭网络已有样本，避免把缺测当作失败。',report.network_health.level)
  }
  findings.sort((a,b)=>priority.indexOf(a.level)-priority.indexOf(b.level))
  const level=findings[0]?.level??'normal'
  const actions=[...new Set(findings.map(f=>f.advice))]
  const status={normal:'正常',critical:'异常',warning:'需要关注',unknown:'证据不足'}[level]
  const state=download?.state??(download?.verified?'verified':download?'invalid':'unknown')
  const message='订阅健康'+status+'，下载'+({verified:'和解析通过',invalid:'未通过',unknown:'未核实',skipped:'已跳过'})[state]+
    (publication.passed==null?'':'，机场节点通过 '+publication.passed+' 个')+
    (download?.emergency_nodes?'，下载另含 '+download.emergency_nodes+' 个应急节点':'')+
    (publication.cached_passed?'，缓存贡献 '+publication.cache_share_pct+'%':'')+
    (entry.paused?'，已暂停':interval===null?'':interval?'，每 '+interval+' 小时刷新':'，未开启定时刷新')+
    (routers.length?'。软路由'+routers.map(r=>r.sync.label).join('、'):'')+'。未启动测速。'
  return {message,data:{read_only:true,probe_started:false,checked_at:now,level,
    subscription:{...subscription,name:safeName(subscription.name)},publication,
    schedule:{interval_hours:interval,next_due_at:entry.paused?null:detail?.due??null},
    download:{...download,state,counts_match:countsMatch},sources,history_available:!!detail,history_limited:detail?.history_limited??null,
    last_build_failure:lastFailure,mode:collection?.mode??'unknown',routers,
    findings:findings.map(({code,level})=>({code,level})),actions}}
}
