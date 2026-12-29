// Project only fields with known semantics. Preview data can also contain
// private source details, endpoint settings and untrusted provider metadata.
import {z} from 'zod'

const labels={
  quota_mode:'套餐显示',quota_position:'套餐位置',quota_warn_days:'到期提醒（天）',quota_warn_percent:'流量提醒（%）',
  google_access:'Google 预设分流',google_dns:'Google 专用加密 DNS',
  exact:'精确域名',suffix:'域名后缀',dns:'加密 DNS 出口',route_templates:'业务模板',
  name:'名称',paused:'暂停',profile:'策略绑定',version:'版本',build:'构建',sources:'机场数',groups:'分组',
  interval_hours:'更新间隔（小时）',ai_monitor:'AI 监控',auto_monitor:'自动切换监控',auto_monitor_ms:'监控阈值（毫秒）',
  allowed_countries:'地区',minimum_purity:'纯净度下限',min_retained_percent:'最低保留比例',ranking:'排名条件',
  exclude_keywords:'排除词数',mode:'采集模式',seconds:'间隔（秒）',report_choices:'上报选择',
  download_probe:'下载探测',video_probe:'视频探测',role:'权限',days:'有效天数',publication:'发布内容'
}
const impactSchema=z.strictObject({
  subscriptions:z.int().nonnegative().optional(),shared:z.int().nonnegative().optional(),
  removed_routers:z.int().nonnegative().optional(),clone:z.boolean().optional(),
  clears_device_history:z.boolean().optional(),clears_home_priority:z.boolean().optional(),
  republish:z.boolean().optional()
})
// The journal can retain counts, fixed keys and build prefixes, never names,
// source IDs, domains, template arguments or free-form preview fields.
export const reportSchema=z.strictObject({
  action:z.string().regex(/^[a-z_.0-9]{1,64}$/),impact:impactSchema,
  fields:z.array(z.enum(Object.keys(labels))).max(32),
  builds:z.tuple([z.string().regex(/^[0-9a-f]{12}$/),z.string().regex(/^[0-9a-f]{12}$/)]).optional()
})
const array=v=>Array.isArray(v)?v:[]
const safe=v=>typeof v==='string'?
  (v.length>80||/[:/?#\\\p{Cc}\p{Cf}]|[a-zA-Z0-9_-]{28,}/u.test(v)?'已隐藏':v):
  typeof v==='boolean'||Number.isFinite(v)?v:null
const value=v=>v===null?'无':v===true?'是':v===false?'否':String(v)
const different=(a,b)=>JSON.stringify(a)!==JSON.stringify(b)
function describe(changes,impact){
  const parts=changes.slice(0,4).map(c=>labels[c.field]+(c.group?'「'+c.group+'」':'')+
    (Object.hasOwn(c,'before')?' '+value(c.before)+' → '+value(c.after):'有变更'))
  if(changes.length>4)parts.push('另有 '+(changes.length-4)+' 项')
  if(impact.subscriptions!==undefined)parts.push('涉及 '+impact.subscriptions+' 条订阅')
  if(impact.clone)parts.push('复制共享策略')
  if(impact.removed_routers)parts.push('移除 '+impact.removed_routers+' 个设备登记')
  if(impact.clears_device_history)parts.push('清除设备历史')
  if(impact.clears_home_priority)parts.push('清除家庭排序')
  return parts.join('，')
}

export function reportPlan(intent,data){
  const p=data.preview??{},action=intent.startsWith('router.')?intent:data.action??intent
  const changes=[],impact={}
  const add=(field,before,after,extra={})=>{
    if(!different(before,after))return
    const a=safe(before),b=safe(after)
    changes.push({field,...extra,...(a!==b&&{before:a,after:b})})
  }
  const before=p.before??{},after=p.after??{}
  if(Array.isArray(p.affected))impact.subscriptions=p.affected.length
  if(Array.isArray(p.shared_with))impact.shared=p.shared_with.length
  if(p.clone)impact.clone=true
  if(p.router_enrollments_removed?.length)impact.removed_routers=array(p.router_enrollments_removed).length
  for(const k of ['clears_device_history','clears_home_priority'])if(p[k]===true)impact[k]=true
  if(p.refresh||action==='subscription.refresh')impact.republish=true
  if(action==='server.upgrade'){
    add('version',p.inspect?.active_version,p.version)
    add('build',p.inspect?.active_digest?.slice(0,12),p.target_digest?.slice(0,12))
    if(Number.isSafeInteger(data.subscriptions_count))impact.subscriptions=data.subscriptions_count
  }else if(action==='router.collection'){
    for(const k of ['mode','seconds','download_probe','video_probe','report_choices'])
      if(data.resolved?.[k]!==undefined)add(k,data.collection?.desired?.[k],data.resolved[k])
  }else if(action==='subscription.refresh'){
    changes.push({field:'publication'})
  }else if(action==='subscription.unbind'||action==='subscription.bind'){
    add('profile',before.pid,after.profile)
  }else if(action==='subscription.rollback'){
    add('version',undefined,after.version)
  }else if(action.startsWith('client.')){
    for(const k of ['role','days'])add(k,before[k],p[k])
  }else if(typeof p.before==='string'||typeof p.after==='string'){
    add('name',p.before,p.after)
  }else if(p.before||p.after){
    if(p.changed?.includes('quota_label')){
      for(const [key,fallback] of Object.entries({mode:'both',position:'suffix',warn_days:3,warn_percent:10}))
        add('quota_'+key,before.quota_label?.[key]??fallback,after.quota_label?.[key]??fallback)
    }
    if(p.changed?.includes('google_access'))add('google_access',!!before.google_access,!!after.google_access)
    if(p.changed?.some(k=>k==='google_dns'||k==='google_access'))
      add('google_dns',before.google_dns??!!before.google_access,after.google_dns??!!after.google_access)
    for(const field of ['exact','suffix','dns']){
      const a=before.routing?.[field]??{},b=after.routing?.[field]??{}
      for(const key of new Set([...Object.keys(a),...Object.keys(b)]))
        add(field,a[key],b[key],{group:safe(key)})
    }
    const oldTemplates=before.route_templates??{},newTemplates=after.route_templates??{}
    for(const name of new Set([...Object.keys(oldTemplates),...Object.keys(newTemplates)])){
      if(!different(oldTemplates[name],newTemplates[name]))continue
      changes.push({field:'route_templates',group:safe(name)})
      for(const kind of ['exact','suffix','dns']){
        const a=oldTemplates[name]?.[kind]??{},b=newTemplates[name]?.[kind]??{}
        for(const host of new Set([...Object.keys(a),...Object.keys(b)]))
          add(kind,a[host],b[host],{group:safe(host)})
      }
    }
    for(const k of ['name','paused','interval_hours','minimum_purity','min_retained_percent','ai_monitor','auto_monitor','auto_monitor_ms']){
      if(after[k]!==undefined||p.changed?.includes(k)||action.endsWith('.remove'))add(k,before[k],after[k])
    }
    for(const k of ['sources','exclude_keywords'])if(different(before[k],after[k])){
      const a=array(before[k]).length,b=array(after[k]).length
      if(a!==b)add(k,a,b)
      else changes.push({field:k})
    }
    for(const k of ['ranking','allowed_countries'])if(different(before[k],after[k])){
      const regions=v=>Array.isArray(v)&&v.every(s=>/^[A-Z]{2}$/.test(s))?v.join(','):null
      const a=regions(k==='ranking'?before[k]?.countries:before[k]),b=regions(k==='ranking'?after[k]?.countries:after[k])
      if(a!==b)add(k,a,b)
      else changes.push({field:k})
    }
    const groups=array(p.compilation?.changes)
    const type=g=>g?[safe(g.type),safe(g.source)].filter(Boolean).join(' · '):null
    for(const g of groups.slice(0,32)){
      const a=type(g.before),b=type(g.after),group=safe(g.name)
      if(a!==b)add('groups',a,b,{group})
      else changes.push({field:'groups',group})
    }
    if(!groups.length&&(different(before.groups,after.groups)||p.changed?.includes('groups')))changes.push({field:'groups'})
  }
  const fields=[...new Set(changes.map(c=>c.field))]
  const build=changes.find(c=>c.field==='build')
  const builds=build&&[build.before,build.after].every(v=>/^[0-9a-f]{12}$/.test(v))?[build.before,build.after]:undefined
  return {manifest:reportSchema.parse({action,impact,fields,builds}),changes}
}

export function reportResult({manifest,changes},result){
  const {action,impact,fields,builds}=manifest
  const {status,data={},receipt,backup}=result
  const phase=({needs_confirmation:'planned',running:'pending',succeeded:'verified'})[status]??'unverified'
  const verification={state:phase}
  if(receipt&&data.receipt===receipt&&data.action===action&&['queued','running','done','failed','unverified'].includes(data.state))
    verification.receipt_state=data.state
  if(data.verification)verification.service=Object.fromEntries(
    ['identity','build','inventory','total','downloads','failed','skipped'].flatMap(k=>{
      const v=data.verification[k]
      return typeof v==='boolean'||Number.isSafeInteger(v)?[[k,v]]:[]
    }))
  if(Number.isSafeInteger(data.passed)&&phase==='verified')verification.passed=data.passed
  if(action==='source.add'&&phase==='verified'&&data.download_verified===true){
    verification.download_verified=true
    verification.source_passed=data.source.passed
    verification.download_nodes=data.download.nodes
  }
  if(Number.isSafeInteger(data.isolated)&&data.isolated>0&&phase==='verified')verification.isolated=data.isolated
  let recovery={available:false}
  if(backup&&action.startsWith('server.'))
    recovery={available:true,intent:'server.restore',input:{backup}}
  else if(receipt&&data.receipt===receipt&&data.action===action&&data.can_undo===true)
    recovery={available:true,intent:'undo',input:{id:receipt}}
  else if(receipt)recovery={available:false,check:{intent:'receipt',input:{id:receipt}}}
  else if(phase==='planned'&&data.preview?.reversible)recovery={available:false,check_receipt_after_execution:true}
  const rows=changes??fields.map(field=>field==='build'&&builds?{field,before:builds[0],after:builds[1]}:{field})
  return {action,phase,changes:rows,impact,description:describe(rows,impact),verification,recovery,
    ...(!changes&&{abbreviated:true})}
}
