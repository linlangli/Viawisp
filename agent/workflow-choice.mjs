// Only keep the typed request from discovery. Answers, previously selected
// sources, tickets and authorization must never follow a target change.
import {subscriptionChoices} from './workflow-business.mjs'
import {correction} from './workflow-correction.mjs'

const adjustable=new Set(['subscription.health','subscription.edit','subscription.refresh','subscription.verify',
  'workflow.run','policy.batch','policy.batch.compile','policy.wizard','policy.compile',
  'source.add','source.detach','network'])

export function originalOperation(candidate){
  const {intent,tool,input}=candidate
  if(!adjustable.has(intent)||!input||input.anchor||input.source_id||input.handle||
    input.steps?.some(s=>(s.step??s).startsWith('server.'))||
    input.values&&typeof input.values.paused!=='boolean')return
  const {subscription_name,id,context_id,...params}=input
  return {intent,tool:tool.slice(8),input:structuredClone(params)}
}

export function chooseTarget(rows,seed,ask,block,missing){
  if(!rows.length)return block('subscription_missing','未找到可选订阅，请先核对清单。')
  const result=subscriptionChoices(rows,ask,block)
  if(!result.field)return result
  result.message=missing?'原名称未匹配。请用户明确选择替代订阅，即使只有一项也不能代选。':
    '原问题或预览已取消。请选择新订阅，将重新核对目标相关的设置。'
  result.data={operation:seed.intent,...(seed.input.forbid&&{forbid:seed.input.forbid}),
    ...(seed.input.steps&&{steps:seed.input.steps}),...(seed.input.requested&&{groups:seed.input.requested})}
  result.correction=correction('target_required','id','choose')
  result.answers=result.choices.map(c=>c.id)
  return result
}

// Keep the exact answer mapping on the server. Page navigation consumes the
// old question just like a normal answer. A stale number cannot change pages.
const limit=8
export function choicePage(view,options,index){
  if(!options||options.length<=limit||!view.choices||view.choices.length!==options.length)return
  const start=index*limit,total=options.length
  const choices=view.choices.slice(start,start+limit)
  const visible=options.slice(start,start+limit)
  const links=new Map()
  function link(page,title){
    choices.push({action:'page',page:page+1,title})
    visible.push(null)
    links.set(choices.length,page)
  }
  if(start+limit<total)link(index+1,'下一页')
  if(index)link(index-1,'上一页')
  const page={number:index+1,pages:Math.ceil(total/limit),total}
  return {choices,visible,links,page}
}

export function shortView(result,field){
  const {data,summary,form,workflow_id}=result
  const answer=field==='choice'?'choice':'answer'
  const hint=result.correction?.expected??(field==='new_name'?'只填新名称。':
    field==='regions'?'填写地区名或保留。':answer==='choice'?'按当前列表编号选择。':'')
  const next={tool:'viawisp_plan',arguments:{input:{session_id:workflow_id}}}
  // Keep every warning, option, step, difference and approval. A typed
  // schema and duplicate candidate/group arrays add no information here.
  let body=data
  if(data){
    const {schema,candidates,...rest}=data
    if(Array.isArray(rest.groups)&&rest.groups.every(g=>typeof g==='string')&&
      (field==='choice'&&result.field==='group'||result.field==='preset'||field==='regions'))delete rest.groups
    body=rest
  }
  const prompt=field==='new_name'?{answer,field}:{...form,answer,field}
  return {...result,data:body,session_id:workflow_id,form:prompt,next,
    transition:{...result.transition,allowed_tool:'viawisp_plan'},
    summary:{...summary,next_step:hint+'在 next 的 input 补 '+answer+'。'}}
}
