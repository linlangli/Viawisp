// Resolve short answers only against the choices issued by this dispatcher.
// The full operation schema and the manager still validate the expanded task.
import {digest} from './workflow-state.mjs'
import {selectSubscription} from './workflow-business.mjs'

const formIntents=new Set(['source.add','source.detach','subscription.bind'])
export const hasForm=intent=>formIntents.has(intent)
const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(id)

export function optionsFor({field,choices}){
  if(!choices?.length)return
  const options=choices.map(c=>typeof c==='string'?c:c[field]??(field==='source_id'?c.id:undefined))
  if(options.every(o=>o!==undefined))return options
}

export function expandAnswer(prior,answer){
  const {field,options,intent}=prior
  if(Object.hasOwn(answer,'choice')){
    const n=answer.choice
    if(!options||Object.keys(answer).length!==1||!Number.isSafeInteger(n)||n<1||n>options.length)return
    return {[field]:options[n-1]}
  }
  if(prior.choiceOnly)return
  if(intent==='subscription.edit'&&field==='values'&&Object.keys(answer).length===1&&
    (typeof answer.name==='string'||typeof answer.paused==='boolean'))return {values:answer}
  if(options&&answer[field]!==undefined&&!options.some(o=>digest(o)===digest(answer[field])))return
  return answer
}

export async function fillForm({call,ask,block},intent,input,prior){
  const item=await selectSubscription(call,input,ask,block)
  if(item.field||item.status==='blocked')return item
  const profiles=await call('profile list')
  const binding=profiles.find(p=>p.id===item.pid)
  const bind=intent==='subscription.bind',add=intent==='source.add'
  if(!bind&&!Array.isArray(binding?.sources))
    return block('binding_required','未核实当前策略的来源，请先检查绑定。')
  const sources=bind?[]:binding.sources
  if(!bind&&!add&&sources.length<2)return block('last_source','不能解绑唯一来源。')
  const rows=bind?profiles:await call('source list')
  if(!rows.every(r=>validId(r.id))||new Set(rows.map(r=>r.id)).size!==rows.length||
    sources.some(id=>!rows.some(r=>r.id===id)))return block('unverified','无法核实候选清单，请检查当前配置。')
  const field=bind?'profile':'source_id'
  const choices=rows.filter(r=>bind?r.id!==item.pid:sources.includes(r.id)!==add)
    .map(({id,name})=>({name,values:{[field]:id}}))
  const guard=digest([intent,item.id,item.name,item.pid,binding,choices,bind?profiles:undefined])
  if(prior&&guard!==prior)return block('context_changed','绑定或候选清单已变化，请重新选择。')
  if(!choices.length)return block('no_candidate',add?'没有可追加的已有来源。新增机场请先私密导入。':'没有符合条件的候选。')
  input.id=item.id
  delete input.subscription_name
  if(!input.values&&add&&choices.length===1)input.values=choices[0].values
  if(!input.values){
    const target=bind?'要绑定的策略':add?'要追加的已有来源':'要解绑的来源'
    return {item,question:{...ask('values','请选择'+target+'。',choices,{id:item.id}),questionGuard:guard}}
  }
  const selected=choices.find(c=>digest(c.values)===digest(input.values))
  if(!selected)return block('context_changed','所选对象不在当前候选内。')
  const completion={id:item.id,...selected.values,name:selected.name,method:prior?'choice':'unique'}
  const verify=preview=>{
    if(preview?.id!==item.id)return false
    if(bind)return preview.before?.pid===item.pid&&preview.after?.profile===completion.profile
    const expected=add?[...sources,completion.source_id]:sources.filter(s=>s!==completion.source_id)
    return preview.source_id===completion.source_id&&preview.source_name===completion.name&&
      preview.before?.id===item.pid&&digest(preview.before.sources)===digest(sources)&&
      Array.isArray(preview.after?.sources)&&digest(preview.after.sources)===digest(expected)
  }
  return {guard,item,completion,verify}
}
