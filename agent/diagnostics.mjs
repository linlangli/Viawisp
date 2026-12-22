// Read-only summaries. Never use these labels to order or remove subscription nodes.
import { z } from 'zod'

const count=z.int().nonnegative()
const tag=z.string().regex(/^[0-9a-f]{12}$/)
const pct=z.number().min(0).max(100).nullable()
const codes=z.array(z.string().regex(/^[a-z_]{1,40}$/)).max(32)
export const buildInfo=z.object({
  arch:z.enum(['amd64','arm64']),version:z.string().regex(/^\d+\.\d+\.\d+[A-Za-z0-9.+-]*$/).max(80),
  digest:z.string().regex(/^[a-f0-9]{64}$/)
})
export const diagnosticFields={
  sync:z.object({
    state:z.enum(['current','base_only','derived','older_base','same_nodes','nodes_differ','unknown']),
    base:tag,delivered:tag,observed:tag,archived:count.nullable(),published_at:z.string().max(64),
    last_match_at:count.nullable(),changes:z.object({added:count,removed:count,changed:count}).nullable()
  }).nullable().optional(),
  network_health:z.object({
    level:z.enum(['normal','warning','critical','unknown']),issues:codes,windows:count,excluded:count,
    groups:z.array(z.object({group:count.positive(),latest_at:count.nullable().optional(),expected:count.nullable(),tested:count,failed:count,
      eligible:count,success_pct:pct,coverage_pct:pct,issues:codes})).max(256)
  }).optional()
}

export function networkIssues(report) {
  const issues=[]
  if(report.status!=='available') issues.push('measurement_'+report.status)
  if(report.network_health) issues.push(...report.network_health.issues)
  else if(report.status!=='missing'){
    // Old services aggregate last values across the whole query period, without
    // individual timestamps. Flag the observation but do not infer fresh results.
    issues.push('diagnostics_unavailable')
    if(report.groups.some(g=>g.observed>=3 && g.failed_latest*5>=g.observed*4)) issues.push('historical_failures')
  }
  const state=report.sync?.state
  if(state && !['current','derived'].includes(state)) issues.push('sync_'+state)
  else if(!state && report.publication_current===false) issues.push('sync_unknown')
  return issues
}

export function networkNotice(report) {
  const status=report.network_health?.level
  const network={
    critical:'近期大量测速失败，请核对检测目标、家庭网络及样本，勿直接判定节点失效。',
    warning:'测速覆盖、成功率或候选数量需要检查。',
    unknown:'可用测量不足或上下文异常，无法判定网络质量。',
    normal:'近期测速未触发异常提示。'
  }[status]??'缺少分级数据，无法判断近期网络质量。'
  const sync={
    current:'与当前下发内容一致。',derived:'同一基础版的不同家庭下发内容。',
    base_only:'路由器使用基础版，当前下发包含派生配置。',older_base:'路由器对应历史基础版，请核对更新计划。',
    nodes_differ:'路由器与当前基础版节点有差异。',same_nodes:'节点身份一致，配置版本关系未确认。'
  }[report.sync?.state]??'订阅版本关系未核实。'
  return network+sync
}

export function collectorVersion(row,server,targets={}) {
  const {health,heartbeat,link}=row.collection??{}
  const build=health?.build
  const target=targets[build?.arch]
  const state=!build||!target?'unknown':build.digest===target?'matched':'different'
  const missing=[]
  if(server.router_diagnostics===1 && heartbeat && health && !health.download_supported) missing.push('home_download')
  return {router_id:row.router_id,state,link,heartbeat,arch:build?.arch,version:build?.version,
    running:build?.digest.slice(0,12),target:target?.slice(0,12),missing}
}

export function measurements(row,server,report) {
  const {desired,health,link,applied}=row.collection??{}
  const standard=desired?.mode==='standard'
  const http=report.network_health?.groups??[]
  const lastHttp=http.reduce((at,g)=>Math.max(at,g.latest_at??0),0)
  const download=report.quality?.downloads[0]
  const youtube=report.quality?.youtube??[]
  const latest=youtube.reduce((at,v)=>Math.max(at,v.latest_at),0)
  const item=(supported,enabled,at,fresh)=>({supported,enabled:desired?enabled:null,
    applied:applied??null,online:link==='online',measured_at:at??null,fresh:at?(fresh??null):null})
  return {
    home_http:item(true,desired?.mode!=='paused',lastHttp||null,
      http.some(g=>g.tested>0) && report.network_health.level!=='unknown'),
    home_download:item(server.router_download!==1?false:health?.download_supported??(server.router_diagnostics===1&&health?false:null),
      standard && desired.download_probe,download?.measured_at,download?.fresh),
    youtube_network:item(server.video_network===1,standard && desired.video_probe,latest||null,
      youtube.some(v=>v.fresh))
  }
}
