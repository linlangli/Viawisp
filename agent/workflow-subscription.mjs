import {z} from 'zod'
import {digest, key} from './workflow-state.mjs'
import {endpoint} from './onboarding.mjs'

const id=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const name=z.string().trim().min(1).max(40).regex(/^[\p{L}\p{N} ._·-]+$/u)
export const setupInput=z.strictObject({
  domain:endpoint.optional(),source_id:id.optional(),source_name:name.optional(),
  handle:key.optional().describe('本人执行 viawisp import-source 后得到的一次性编号。'),
  profile_id:id.optional().describe('复用指定的单来源策略。省略时生成基础策略。')
})

function publication(profile,subscriptions){
  const names=new Set(subscriptions.map(s=>s.name))
  const label=profile.name.replace(/[^\p{L}\p{N}]/gu,'').slice(0,7)||'日常'
  const base=label+'·'+profile.sources.length+'机场'
  let name=base
  for(let i=2;names.has(name);i++)name=base+'-'+i
  return {action:'subscription.create',id:profile.id,values:{name}}
}

export async function createSubscription(ctx,input){
  if(!ctx.auth.admin||ctx.auth.v1)return ctx.block('admin_required','请先连接管理员账户。')
  const profiles=await ctx.call('profile list')
  if(!input.id&&profiles.length>1)
    return ctx.ask('id','请选择创建订阅使用的策略。',profiles.map(({id,name})=>({id,name})))
  const profile=input.id?profiles.find(p=>p.id===input.id):profiles[0]
  if(!profile)return ctx.block('missing_profile','请先核对策略，首次创建可使用 subscription.setup。')
  return ctx.manage(input.values?{action:'subscription.create',id:profile.id,values:input.values}:
    publication(profile,await ctx.call('subscription list')))
}

// Exactly one typed preview per invocation. No secret, free text or authority
// travels to the next step. Re-read the inventory on every continuation.
export async function setupSubscription(ctx,input){
  const {auth,call,block,ask,manage,done}=ctx
  const domain=input.domain??(auth.url?new URL(auth.url).hostname:undefined)
  if(!auth.url||auth.v1||!auth.admin||new URL(auth.url).hostname!==domain){
    if(Object.keys(input).some(k=>k!=='domain'))
      return block('wrong_service','请先连接目标实例，再在该实例导入机场。')
    const intent=auth.url?'server.connect':'server.setup'
    return {...done({connected:false},'尚未接入。先检查服务，接入后继续新建订阅。'),
      next:{tool:'viawisp_plan',arguments:{intent,input:{domain,onboard:true}}}}
  }
  const sources=await call('source list')
  const {source_id,source_name,profile_id}=input
  let {handle}=input
  const existing=profile_id&&(await call('profile list')).find(p=>p.id===profile_id)
  if(profile_id&&!existing)return block('missing_profile','未找到指定策略，请先核对。')
  if(existing&&(handle||existing.sources.length!==1))
    return block('profile_conflict','复用策略时只支持已有的单来源策略。')
  const targetId=source_id??existing?.sources[0]
  const matches=sources.filter(s=>(!targetId||s.id===targetId)&&(!source_name||s.name===source_name))
  if(handle||!matches.length){
    if(source_id&&!source_name&&!handle)return block('source_missing','指定机场已不存在，请核对来源。')
    if(source_id&&sources.some(s=>s.id===source_id)||source_name&&sources.some(s=>s.name===source_name))
      return block('source_conflict','来源编号或名称已存在，请核对。此流程不替换机场。')
    if(profile_id)return block('source_mismatch','复用策略时请指定该策略已有的机场。')
    if(!source_name)return ask('source_name','请提供机场简称，不要发送原始地址。')
    if(!handle&&ctx.privateInput){
      handle=await ctx.privateInput()
      if(typeof handle!=='string')return handle
    }
    if(!handle)return ask('handle','请本人执行 viawisp import-source 私密输入机场地址，仅提供一次性编号。')
    const target=source_id??'src-'+digest(source_name).slice(0,16)
    if(sources.some(s=>s.id===target))return block('source_conflict','请指定未使用的来源编号。')
    const result=await manage({action:'source.import',id:target,values:{name:source_name,handle}})
    if(result.data?.preview?.replaces)return block('source_conflict','来源已存在，未替换。')
    if(result.apply)result.continuation={intent:'subscription.setup',input:{domain,source_id:target}}
    return result
  }
  if(matches.length!==1)return ask('source_id','请选择一个已有机场，或仅提供新机场简称 source_name。',
    matches.map(({id,name})=>({id,name})))
  const source=matches[0]
  const pid=profile_id??'basic-'+digest(source.id).slice(0,16)
  const profile=existing||(await call('profile list')).find(p=>p.id===pid)
  if(!profile){
    const label=source.name.replace(/[^\p{L}\p{N}]/gu,'').slice(0,10)||'日常'
    const result=await manage({action:'profile.create',id:pid,values:{name:label+'基础',sources:[source.id]}})
    if(result.apply)result.continuation={intent:'subscription.setup',input:{domain,source_id:source.id,profile_id:pid}}
    return result
  }
  if(profile.sources.length!==1||profile.sources[0]!==source.id)
    return block('profile_conflict','策略引用的机场不一致，未修改现有策略。')
  const subscriptions=await call('subscription list')
  const linked=subscriptions.filter(s=>s.pid===pid)
  if(linked.length>1)return block('ambiguous','此策略已有多条订阅，请按名称验证或用 subscription.create 单独新建。')
  if(linked.length===1)return {...done({reused:true},'已找到此策略的订阅，继续验证下载。'),
    next:{tool:'viawisp_status',arguments:{intent:'subscription.verify',input:{id:linked[0].id}}}}
  return manage(publication(profile,subscriptions))
}
