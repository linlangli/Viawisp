// Only fixed vocabulary may cross a restart. History comes from the parent
// receipt/draft, never from a client-supplied "already completed" flag.
import {z} from 'zod'
import {operation,stepName} from './workflow-rules.mjs'

export const ledger=z.array(z.strictObject({
  step:operation,when:z.enum(['needed','success','failure']).optional(),
  state:z.enum(['pending','current','included','completed','invalid_content','skipped','merged'])
})).min(1).max(5)

export function startSteps(steps,previous){
  const prior=previous?.filter(item=>item.state!=='pending')??[]
  const pending=previous?.slice(prior.length)
  if(pending&&(pending.length!==steps.length||pending.some((p,i)=>p.step!==stepName(steps[i]))))
    throw Error('invalid_transition')
  return ledger.parse([...prior,...steps.map((s,i)=>{
    const when=pending?.[i].when??s.when
    return {step:stepName(s),...(when&&{when}),state:i?'pending':'current'}
  })])
}

export function markSteps(items,sequence,skipped){
  const index=items.findIndex(item=>item.state==='current')
  let i=index
  if(sequence.condition==='failure'){
    items[i++].state='invalid_content'
    items[i].state='current'
  }
  if(skipped)items[i].state='skipped'
  if(sequence.merged)items[i+1].state='included'
  if(sequence.includedDownload)items[i+(sequence.merged?2:1)].state='included'
  for(let j=0;j<sequence.skipped.length;j++)items[i+j+1].state='skipped'
  return items
}
export function completeSteps(items){
  return items?.map(item=>({...item,state:item.state==='current'?'completed':item.state==='included'?'merged':item.state}))
}

const titles={'server.upgrade':'升级服务端','subscription.verify':'验证订阅下载',
  'source.add':'追加机场','source.cleanup':'清理失效来源','subscription.autoname':'按机场命名','subscription.refresh':'刷新订阅'}
const stateNames={completed:'全部完成',completed_with_skips:'已结束，含条件跳过',partial:'部分完成，仍有未完成步骤',
  stopped:'已停止',waiting:'等待用户操作',running:'处理中',continuing:'仍需继续',unverified:'结果待核实'}
export function progressFor(items,status){
  const steps=(status==='succeeded'?completeSteps(items):items).map(item=>({
    ...item,title:titles[item.step],state:item.state==='current'?status:item.state
  }))
  const finished=steps.filter(s=>['completed','merged','invalid_content'].includes(s.state)).length
  const skipped=steps.filter(s=>s.state==='skipped').length
  const total=steps.length
  const state=status==='succeeded'?
    finished+skipped<total?'continuing':skipped?'completed_with_skips':'completed':
    status.startsWith('needs_')?'waiting':status==='running'?'running':status==='recoverable'?'unverified':
    finished?'partial':'stopped'
  return {state,finished,skipped,total,steps}
}
export function presentProgress(result){
  if(!result.ledger)return result
  const {ledger:items,summary,...view}=result
  const progress=progressFor(items,result.status)
  const {finished,total,state}=progress
  return {...view,progress,
    summary:{...summary,outcome:summary.outcome+'。整体进度 '+finished+'/'+total+'，'+stateNames[state]}}
}
