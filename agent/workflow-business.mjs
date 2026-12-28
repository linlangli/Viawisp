// Keep composition declarative: the dispatcher still issues one plan, one
// approval and one receipt per mutation. No command names from remote data.
import {z} from 'zod'
import {templateGroups,templates} from './templates.mjs'
import {serverStep} from './workflow-server.mjs'
import {digest} from './workflow-state.mjs'
import {checkReferences} from './workflow-policy.mjs'
import {sequenceError,sequenceSteps,stepName} from './workflow-rules.mjs'
import {ssh} from './ssh.mjs'
import {batchMode,editBatch} from './workflow-batch.mjs'
import {setupInput} from './workflow-subscription.mjs'

const resource=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const target={id:resource.optional(),subscription_name:z.string().trim().min(1).max(80).optional()}
export const scheduleInput=z.strictObject(target)
export async function subscriptionSchedule(ctx,input){
  if(!ctx.auth.admin||ctx.auth.v1)return ctx.block('admin_required','请先核对管理员连接。')
  const row=await selectSubscription(ctx.call,input,ctx.ask,ctx.block,{includePaused:true})
  if(row.status)return row
  const {id,name,pid,paused,updated_at}=row
  const subscription={id,name,pid,paused:!!paused,updated_at}
  if(!pid)return ctx.done({subscription,interval_hours:null},'尚未绑定策略，无法确定定时刷新周期。')
  const profiles=(await ctx.call('profile list')).filter(p=>p.id===pid)
  const hours=profiles.length===1?profiles[0].interval_hours:undefined
  if(!Number.isInteger(hours)||hours<0)return ctx.block('unverified','无法核实绑定策略的刷新周期。',{subscription})
  return ctx.done({subscription,interval_hours:hours},(paused?'订阅已暂停。':'')+
    (hours?'绑定策略设为每 '+hours+' 小时刷新一次。':'绑定策略未开启定时刷新。'))
}
const group=templateGroups.element.shape
const requested=z.strictObject({name:group.name,preset:group.preset,allowed_regions:group.allowed_regions,
  region_only:z.literal(true).optional()})
export const batchInput=z.strictObject({...target,requested:z.array(requested).min(2).max(32).optional()
  .describe('仅用于一次核对完整的多组要求。保留原意，不得删减。省略时逐组选择。')})
export const wizardInput=z.strictObject({...target,
  group:group.name.optional(),create:group.create,preset:group.preset.optional(),
  regions:z.union([z.literal('keep'),group.allowed_regions.unwrap()]).optional(),
  include:group.include,domains:group.domains,
  region_only:z.literal(true).optional().describe('只改现有唯一 AI 来源组的允许地区，拒绝改变组类型。')
})
export const compileInput=wizardInput.extend({groups:templateGroups.optional()
  .describe('多组补丁。单组优先省略 groups，按向导依次选择 group、preset 和 regions。')})
export const sequenceInput=z.strictObject({...target,
  steps:sequenceSteps.describe('按顺序。首步升级可用 needed。success 要求上一步成功。failure 仅用于下载验证明确失败后刷新。'),
  ssh:ssh.optional(),source_id:resource.optional().describe('仅当前清理步骤，按候选选择一个来源。'),
  addition:z.union([z.literal('new'),z.strictObject({source_id:resource})]).optional(),
  source_name:setupInput.shape.source_name,handle:setupInput.shape.handle,
  anchor:z.string().regex(/^[a-f0-9]{64}$/).optional().describe('仅原样传回 next 中的值，不自行生成。')
})

export function subscriptionChoices(rows,ask,block){
  if(rows.some(r=>!resource.safeParse(r.id).success)||new Set(rows.map(r=>r.id)).size!==rows.length)
    return block('unverified','订阅标识无法核实，请重新查询。')
  const choices=rows.map(({id,name,pid,paused,updated_at})=>({id,name,pid,paused:!!paused,updated_at}))
  const repeated=choices.every(r=>r.name===choices[0].name)
  return ask('id',repeated?'找到同名订阅。请展示编号、订阅 ID 和策略，让用户选择后继续原操作。':'请选择此次操作的订阅。',choices)
}

export async function selectSubscription(call,input,ask,block,{includePaused=false}={}){
  const rows=await call('subscription list')
  const matches=rows.filter(r=>(!input.id||r.id===input.id)&&(!input.subscription_name||r.name===input.subscription_name))
  if(!matches.length)return block('subscription_missing','未找到匹配的订阅，请核对原目标。')
  if(matches.length!==1)return subscriptionChoices(matches,ask,block)
  const item=matches[0]
  if(!resource.safeParse(item.id).success)return block('unverified','订阅标识无法核实。')
  if(item.paused&&!includePaused)return block('paused','订阅已暂停，未执行后续步骤。')
  return item
}

async function profileFor(ctx){
  if(!ctx.item.pid)return ctx.block('binding_required','请先核对订阅的策略绑定。')
  // Bind questions to the full spec, including edits that keep group names.
  // Keep the full profile out of the questions shown to the model.
  const profile=(await ctx.call('profile list')).find(p=>p.id===ctx.item.pid)
  if(!profile)return ctx.block('missing_profile','绑定的策略已不存在。')
  const editable=profile.groups?.filter(g=>!g.strategy&&!['keyword','selected','none'].includes(g.source)).map(g=>g.name)
  return {profile:{editable,groups:profile.groups?.map(g=>g.name),references:profile.groups?.map(g=>g.include??[]),
    ai:profile.groups?.filter(g=>g.source==='ai'),
    regions:profile.ranking?.countries,sources:profile.sources},revision:digest(profile)}
}

function canLimitRegions(profile,name,preset,regions){
  const [ai]=profile.ai
  return profile.ai.length===1&&ai.name===name&&ai.type===templates.find(t=>t.preset==='privacy').type&&
    preset==='privacy'&&Array.isArray(regions)&&ai.check?.tolerance===undefined
}

export async function policyWizard(ctx,input,mode='policy.wizard'){
  const readOnly=mode==='policy.compile'||mode==='policy.batch.compile'
  if(input.groups){
    if(Object.keys(input).some(k=>!['groups','id'].includes(k)))
      return ctx.block('mixed_policy_input','单组向导参数和 groups 补丁请分开使用。')
    if(!ctx.questionGuard&&!input.groups.some(g=>g.include?.length))
      return ctx.manage({action:mode,...input})
  }
  const current=await profileFor(ctx)
  if(!current.profile)return current
  const {profile}=current
  const {group:name,preset,create,regions,include,domains,id}=input
  const groups=profile.groups??[]
  const guard=digest(batchMode(mode)?[id,ctx.item.name,ctx.item.pid,current.revision]:[id,current.revision])
  if(ctx.questionGuard&&ctx.questionGuard!==guard)return ctx.block('context_changed','原策略已变化，请重新选择分组。')
  const ask=(field,message,choices)=>({...ctx.ask(field,message,choices,{id,groups}),questionGuard:guard})
  if(!groups.length)return ctx.block('explicit_groups_required','请先核对隐式分组，向导不会覆盖整套分组。')
  if(batchMode(mode)){
    const {requested}=input
    if(requested){
      if(new Set(requested.map(g=>g.name)).size!==requested.length)
        return ctx.block('duplicate_group','同一组不能接受多条冲突指令。请核对后重新发起整批请求。')
      if(requested.some(g=>!profile.editable.includes(g.name)))
        return ctx.block('custom_group_conflict','部分分组不存在或含自定义限制，整批未编译。')
      const ai=requested.filter(g=>g.preset==='privacy')
      for(const g of requested){
        if(g.allowed_regions&&g.preset!=='privacy')return ctx.block('regions_require_ai','只有 AI 优选可以调整允许地区。')
        if(g.region_only&&(!canLimitRegions(profile,g.name,g.preset,g.allowed_regions)||ai.length!==1))
          return ctx.block('region_scope','无法验证唯一的 AI 来源组，不能把仅调整地区扩大为修改模板。')
      }
    }
    const result=editBatch(ctx,profile,guard,readOnly,requested)
    if(!result.params)return result
    const changes=requested?.filter(g=>!g.region_only).map(g=>g.name)
    return compilePlan(ctx,result.params,guard,readOnly,changes)
  }
  if(input.region_only){
    if(!canLimitRegions(profile,name,preset,regions)||include||domains||create)
      return ctx.block('region_scope','允许地区对全部 AI 来源组生效。未核实唯一匹配的 AI 组或可能改变组类型，请先核对策略。')
  }
  if(input.groups){
    const invalid=checkReferences(ctx,profile,input.groups,guard,true)
    return invalid??ctx.manage({action:mode,...input})
  }
  if(!create&&!profile.editable.length)return ctx.block('custom_group_conflict','当前没有可以直接套用模板的分组。')
  if(!name)return ask('group',create?'请输入新分组名称。':'请选择可套用模板的分组。新增组需明确传 create=true。',create?undefined:profile.editable)
  if(create&&groups.includes(name))return ctx.block('group_exists','该组已存在，不能重复创建。')
  if(!create&&!groups.includes(name))
    return {...ask('group','分组不存在。请核对目标，选择已有分组。若要新增分组，另行明确选择新增。',profile.editable),
      reason:'unknown_group',answers:profile.editable}
  if(!create&&!profile.editable.includes(name))return ctx.block('custom_group_conflict','该组包含自定义策略、成员或引用限制，不能直接套用模板。')
  if(!preset)return ask('preset','请选择模板编号。模板标题不能代替分组引用，默认保留原有引用。',templates.map(({preset,title,description})=>({preset,title,description})))
  if(preset==='privacy'&&!regions)
    return {...ask('regions','允许地区会影响此策略全部 AI 来源组。仅填 regions，传 keep 保留当前设置，或传大写两位地区代码数组。'),
      data:{id,group:name,preset,current_regions:profile.regions}}
  if(preset!=='privacy'&&regions!==undefined)return ctx.block('regions_require_ai','只有 AI 优选支持允许地区。')
  const change={name,preset,...(create&&{create}),...(regions&&regions!=='keep'&&{allowed_regions:regions}),
    ...(include&&{include}),...(domains&&{domains})}
  const params={id,groups:templateGroups.parse([change])}
  const invalid=checkReferences(ctx,profile,params.groups,guard,false)
  if(invalid)return invalid
  return compilePlan(ctx,params,guard,readOnly,input.region_only?[]:undefined)
}

async function compilePlan(ctx,params,guard,readOnly,editable){
  const {id}=params
  const compiled=await ctx.query({action:'policy.compile',...params})
  if(compiled.status!=='succeeded')return compiled
  if(editable&&compiled.data.preview.compilation?.changes?.some(g=>!editable.includes(g.name)))
    return ctx.block('region_scope','编译结果还会修改分组，已停止。')
  if(compiled.data.preview.before?.id&&compiled.data.preview.before.id!==ctx.item.pid)
    return ctx.block('context_changed','订阅的策略绑定已变化，请重新核对。')
  if(readOnly)return compiled
  const plan=await ctx.manage({action:'policy.apply',...params})
  if(!plan.apply)return plan
  if(digest(plan.data.preview)!==digest(compiled.data.preview)||
    plan.data.preview.before?.id&&plan.data.preview.before.id!==ctx.item.pid)
    return ctx.block('context_changed','离线编译和变更预览不一致，请重新核对。')
  plan.confirmInput=params
  plan.questionGuard=guard
  plan.continuation={intent:'subscription.verify',input:{id}}
  return plan
}

// A generic "add an airport" must never infer an existing source. New secrets
// enter through import-source only. Names and handles stay out of continuations.
async function appendSource(ctx,{id,addition,source_name,handle}){
  if(['queued','running'].includes(ctx.item.source_admission))
    return ctx.block('job_pending','该订阅已有机场预检任务，先按原回执查询，勿再次导入。')
  const current=await profileFor(ctx)
  if(!current.profile)return current
  const members=current.profile.sources
  const rows=await ctx.call('source list')
  if(!Array.isArray(members)||!rows.every(r=>resource.safeParse(r.id).success)||
    new Set(rows.map(r=>r.id)).size!==rows.length||members.some(k=>!rows.some(r=>r.id===k)))
    return ctx.block('unverified','无法核实已有来源和绑定。')
  const guard=digest([id,ctx.item.name,current.revision,rows.map(r=>[r.id,r.name])])
  if(ctx.questionGuard&&ctx.questionGuard!==guard)
    return ctx.block('context_changed','来源或订阅策略已变化，请重新核对。')
  const ask=(...args)=>({...ctx.ask(...args),questionGuard:guard})
  const available=rows.filter(r=>!members.includes(r.id))
  if(!addition)return ask('addition','请指定新机场或选择一个已有来源。不要发送机场链接。',[
    {title:'私密导入新机场',addition:'new'},
    ...available.map(r=>({title:'追加已有来源',name:r.name,addition:{source_id:r.id}}))
  ])
  const importing=addition==='new'
  let values,name
  if(importing){
    if(!source_name)return ask('source_name','请提供新机场的简称，不要提供链接。')
    const source_id='src-'+digest(source_name).slice(0,16)
    if(rows.some(r=>r.id===source_id||r.name===source_name))
      return ctx.block('source_conflict','来源已存在，请核对已有来源或更换简称。')
    if(!handle&&ctx.privateInput){
      handle=await ctx.privateInput()
      if(typeof handle!=='string')return handle
    }
    if(!handle)return ask('handle','请本人执行 viawisp import-source 私密输入链接，仅提供一次性导入编号。')
    name=source_name
    values={source_id,name,handle}
  }else{
    const source=available.find(r=>r.id===addition.source_id)
    if(!source)return ctx.block('source_changed','该来源不存在或已绑定。')
    name=source.name
    values=addition
  }
  const plan=await ctx.manage({action:'source.add',id,values})
  if(!plan.apply)return plan
  const p=plan.data.preview
  if(p.id!==id||p.source_id!==values.source_id||p.source_name!==name||!!p.importing!==importing||
    p.refresh!==true||p.before?.id!==ctx.item.pid||digest(p.before.sources??[])!==digest(members)||
    digest(p.after?.sources??[])!==digest([...members,values.source_id]))
    return ctx.block('context_changed','追加预览和所选目标、已有来源或发布范围不一致。')
  plan.questionGuard=guard
  return plan
}

async function cleanup(ctx,input){
  const current=await profileFor(ctx)
  if(!current.profile)return current
  const list=await ctx.query({action:'source'})
  if(list.status!=='succeeded')return list
  const {sources}=current.profile
  const samples=ctx.item.summary?.sources
  if(!Array.isArray(samples)||!samples.length)
    return ctx.block('sources_unknown','没有上次发布的来源记录，无法判断是否失效。')
  const bound=sources.map(id=>list.data.sources.find(s=>s.id===id))
  const observed=bound.map(source=>{
    const rows=samples.filter(r=>r.name===source?.name)
    return source&&rows.length===1?rows[0]:undefined
  })
  if(observed.length!==samples.length||new Set(observed).size!==observed.length||
    observed.some(r=>!r||!['online','cache','missing'].includes(r.state)))
    return ctx.block('sources_unknown','来源和发布记录无法一一匹配，请先核对订阅。')
  const candidates=bound.filter((_,i)=>observed[i].state==='missing'&&observed[i].candidates===0&&Number.isSafeInteger(observed[i].missing_runs)&&
    observed[i].missing_runs>=2&&!['source_timeout','source_tls','source_unavailable'].includes(observed[i].fetch_error))
    .map(({id,name})=>({source_id:id,name}))
  if(input.source_id&&!candidates.some(r=>r.source_id===input.source_id))
    return ctx.block('source_changed','目标不再符合清理条件，未解绑。')
  if(!candidates.length)return ctx.done({skipped:true},'未找到满足清理条件的来源。单次失败、临时连接故障或仍有缓存的来源会保留。')
  if(sources.length<2||!observed.some(r=>r.state==='online'&&r.candidates>0))
    return ctx.block('last_source','没有可确认的其他在线来源，保留现有绑定。')
  if(!input.source_id&&candidates.length>1)
    return ctx.ask('source_id','多个来源上次拉取失败且没有可用缓存。请选择本次要解绑的一个来源。',candidates)
  const source_id=input.source_id??candidates[0].source_id
  const result=await ctx.manage({action:'source.detach',id:input.id,values:{source_id}})
  if(!result.apply)return result
  const p=result.data.preview
  if(p.source_id!==source_id||p.before?.id!==ctx.item.pid||digest(p.before?.sources??[])!==digest(sources)||
    digest(p.after?.sources??[])!==digest(sources.filter(s=>s!==source_id)))
    return ctx.block('context_changed','来源绑定已变化，请重新核对。')
  result.message='该来源连续至少两次拉取失败且无可用缓存，仍可能是临时故障。'+result.message
  // The configuration ticket checks bindings, but publication samples can
  // change independently while the operator is reviewing this preview.
  const apply=result.apply
  const sampleKey=entry=>digest([entry.pid,entry.paused,entry.updated_at,entry.summary?.sources])
  const original=sampleKey(ctx.item)
  result.apply=async(signal,notify)=>{
    const item=(await ctx.call('subscription list',signal)).find(r=>r.id===input.id)
    if(!item||sampleKey(item)!==original)
      return ctx.block('context_changed','发布记录已变化，未解绑。请重新核对来源状态。')
    return apply(signal,notify)
  }
  return result
}

// Only an observed, same-target negative can enter the recovery branch.
// An unavailable service, a malformed reply or a failed write stops the flow.
function confirmedFailure(result,id){
  return result.status==='blocked'&&result.reason==='download_unverified'&&
    result.data?.id===id&&result.data.invalid_content===true
}
async function conditionalRefresh(ctx,id){
  const plan=await ctx.manage({action:'subscription.refresh',id})
  if(!plan.apply)return plan
  const apply=plan.apply
  plan.message='订阅下载验证未通过，链接失效或内容无效。'+plan.message
  plan.apply=async(signal,notify)=>{
    const current=await ctx.query({action:'subscription.verify',id},signal)
    if(!confirmedFailure(current,id))
      return ctx.block('condition_changed','下载已恢复或结果无法核实，未触发刷新。')
    return apply(signal,notify)
  }
  return plan
}

export async function businessFlow(ctx,input){
  const {id,steps,source_id,ssh,forbid}=input
  const error=sequenceError(input)
  if(error)return ctx.block('invalid_sequence',error)
  const remaining=steps.slice(1),skipped=[]
  let step=stepName(steps[0]),condition=steps[0].when,result
  if(step==='server.upgrade'){
    result=await serverStep(ctx,step,{...(ssh&&{ssh}),...(condition&&{when:condition})})
    if(!result.apply&&result.status==='succeeded')result.data.skipped=true
  }else if(step==='subscription.verify'){
    result=await ctx.query({action:step,id})
    if(remaining[0]?.when==='failure'){
      if(result.status==='succeeded'&&result.data?.verified===true&&result.data.id===id){
        skipped.push(...remaining.splice(0).map(stepName))
        result.message+=' 验证通过，跳过仅失败时执行的分支。'
      }else if(confirmedFailure(result,id)){
        step=remaining.shift().step
        condition='failure'
        result=await conditionalRefresh(ctx,id)
      }
    }
  }else if(step==='subscription.autoname'){
    const current=await profileFor(ctx)
    if(!current.profile)return current
    const rows=await ctx.call('source list')
    const names=current.profile.sources.map(key=>rows.find(r=>r.id===key)?.name)
    const name=names.join('-')
    if(!names.length||names.some(n=>!n)||name.length>80||/[\x00-\x1f\x7f]/.test(name))
      return ctx.block('invalid_name','无法生成有效名称，请核对机场名称和长度。')
    if(name===ctx.item.name)result=ctx.done({skipped:true},'订阅名称已与机场一致。')
    else{
      result=await ctx.manage({action:'subscription.edit',id,values:{name}})
      if(result.apply){
        const apply=result.apply
        result.apply=async(signal,notify)=>{
          const list=await ctx.call('profile list',signal)
          const sources=await ctx.call('source list',signal)
          const ids=list.find(p=>p.id===ctx.item.pid)?.sources
          if(!ids||digest(ids)!==digest(current.profile.sources)||ids.some((key,i)=>sources.find(r=>r.id===key)?.name!==names[i]))
            return ctx.block('context_changed','机场列表已变化，请重新生成名称。')
          const done=await apply(signal,notify)
          if(done.status!=='succeeded')return done
          const target=(await ctx.call('subscription list',signal)).find(r=>r.id===id)
          if(target?.name!==name||target.pid!==ctx.item.pid||done.data.subscription&&done.data.subscription!==id)
            return ctx.block('unverified','未核实订阅新名称，已停止后续操作。')
          done.data.subscription=id
          return done
        }
      }
    }
  }else if(step==='source.add')result=await appendSource(ctx,input)
  else if(step==='subscription.refresh')result=await ctx.manage({action:step,id})
  else result=await cleanup(ctx,input)

  // Conditional successors never run on a skipped step. Unconditional
  // successors (e.g. checking a subscription after a no-op upgrade) may run.
  if(result.data?.skipped&&remaining[0]?.when==='success')
    skipped.push(...remaining.splice(0).map(stepName))
  const merged=step.startsWith('source.')&&!!result.apply&&result.data.preview.refresh===true&&stepName(remaining[0])==='subscription.refresh'
  if(merged)remaining.shift()
  const includedDownload=step==='source.add'&&!!result.apply&&remaining.length===1&&stepName(remaining[0])==='subscription.verify'
  if(includedDownload)remaining.shift()
  if(remaining[0]?.when==='success')remaining[0]=remaining[0].step
  result.data={...result.data,sequence:{step,remaining,merged,subscription:id,skipped,...(includedDownload&&{includedDownload}),
    ...(condition&&{condition}),...(forbid&&{forbid})}}
  if(!result.apply&&result.status!=='succeeded')return result
  if(remaining.length){
    const follow={intent:'workflow.run',input:{id,steps:remaining,...(forbid&&{forbid})}}
    if(result.apply)result.continuation=follow
    else result.next={tool:'viawisp_plan',arguments:follow}
  }
  if(merged)result.message+=' 来源变更会自动重发，已合并随后的刷新。'
  if(includedDownload)result.message+=' 已合并原链接下载验收。'
  if(result.apply)result.message+=' 本次仅执行当前步骤。'
  return result
}
