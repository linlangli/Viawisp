import {encodeBatch,decodeBatch} from './workflow-batch-draft.mjs'
import {digest} from './workflow-state.mjs'

export const targetKey=item=>item&&digest([item.id,item.name,item.pid,!!item.paused])
export const selectionKey=rows=>digest(rows.map(r=>[r.id,r.name,r.pid,!!r.paused,r.updated_at]))
export const resumeStep=task_id=>({tool:'viawisp_plan',arguments:{intent:'workflow.resume',input:{task_id}}})

export function rememberDraft(store,id,origin,intent,input,phase,item,guard,choices,ledger,editor){
  // The strict journal schema rejects free text, SSH, import handles, custom
  // domains and unrecognized fields. Re-identify existing groups by hash.
  if(intent==='policy.batch'){
    if(!item||!guard||item.id!==input.id)return false
    const batch=encodeBatch(editor,input.requested,digest)
    if(!batch)return false
    return store.saveDraft(id,{origin,intent,input:{id:input.id,forbid:input.forbid},
      phase,guard,target:targetKey(item),batch})
  }
  const {group,subscription_name,...safe}=input
  if(subscription_name&&!choices?.length)return false
  if(group&&!guard||input.id&&!item||item&&input.id!==item.id)return false
  if(!item&&(input.source_id||input.values||input.anchor))return false
  return store.saveDraft(id,{origin,intent,input:safe,phase,guard,ledger,target:targetKey(item),
    ...(group&&{group:digest(group)}),...(choices?.length&&{selection:selectionKey(choices)}),
    ...(subscription_name&&{label:digest(subscription_name)})})
}

export async function restoreDraft(store,id,origin,call,block){
  const row=store.draft(id)
  if(!row||row.origin!==origin)return block('expired','未找到当前实例的有效草稿，请重新预览。')
  const {intent,input,target,guard,group}=row
  if((intent==='policy.batch')!==Boolean(row.batch)||row.batch&&(!input.id||!guard||row.selection))
    return block('context_changed','无法核实多分组草稿，请重新核对。')
  if(row.selection){
    const rows=(await call('subscription list')).filter(r=>!row.label||digest(r.name)===row.label)
    if(!rows.length||selectionKey(rows)!==row.selection)
      return block('context_changed','原订阅候选已变化，请重新查询目标。')
    if(row.label)input.subscription_name=rows[0].name
  }
  if(input.id){
    const matches=(await call('subscription list')).filter(r=>r.id===input.id)
    if(matches.length!==1||!target||target!==targetKey(matches[0]))
      return block('context_changed','订阅、名称或绑定已变化，请重新选择。')
    if(row.batch){
      const profiles=(await call('profile list')).filter(p=>p.id===matches[0].pid)
      const [profile]=profiles
      if(profiles.length!==1||!profile.groups?.length||guard!==digest([input.id,matches[0].name,matches[0].pid,digest(profile)]))
        return block('context_changed','原策略或绑定已变化，未恢复整批草稿。')
      const batch=decodeBatch(row.batch,profile,digest)
      if(!batch)return block('context_changed','原分组、引用或编辑步骤无法复核，未恢复整批草稿。')
      if(batch.requested)input.requested=batch.requested
      return {intent,input,guard,phase:row.phase,editing:batch.editing}
    }
    if(group){
      const profile=(await call('profile list')).find(p=>p.id===matches[0].pid)
      const groups=profile?.groups?.filter(g=>digest(g.name)===group)
      if(groups?.length!==1||guard!==digest([input.id,digest(profile)]))
        return block('context_changed','原策略已变化，请重新选择分组。')
      input.group=groups[0].name
    }
  }
  return {intent,input,guard,phase:row.phase}
}
