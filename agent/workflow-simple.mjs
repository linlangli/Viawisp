// Short form over the same dispatcher. It may open a question or preview,
// never grant approval, execute, poll a guessed ID, or choose between targets.
import {z} from 'zod'
import {key} from './workflow-state.mjs'
import {correction,retryAnswer} from './workflow-correction.mjs'
import {shortView} from './workflow-choice.mjs'
import {regionList} from './workflow-phrases.mjs'
import {maskLabels} from './workflow-targets.mjs'
import {adviceOnly,helpTopic,inquiry,wizardText} from './workflow-intake.mjs'

const text=wizardText
const start=z.strictObject({request:text})
const change=z.strictObject({session_id:key,action:z.literal('change_target')})
const answer=z.union([
  z.strictObject({session_id:key,choice:z.int().positive()}),
  z.strictObject({session_id:key,answer:z.union([text,z.boolean(),z.int()])})
])
const simpleFields=new Set(['regions','source_name','handle','group','domain','seconds','name','profile_id'])
function shortField(q){
  if(q.options)return 'choice'
  if(q.editor)return 'answer'
  if(q.intent==='subscription.edit'&&q.field==='values')return q.renameOnly?'new_name':'name_or_paused'
  if(simpleFields.has(q.field))return q.field
}
function expand(q,{choice,answer}){
  if(q.options)return choice&&choice<=q.options.length?{choice}:undefined
  if(choice)return
  switch(shortField(q)){
    case 'regions':{
      const regions=['keep','保留','保持不变'].includes(answer)?'keep':regionList(answer)
      return regions&&{regions}
    }
    case 'name_or_paused':
    case 'new_name':
      if(typeof answer==='boolean')return q.renameOnly?undefined:{paused:answer}
      if(typeof answer==='string'&&answer.length<=80&&!/^(?:暂停|停用|启用|恢复|取消|true|false)$/i.test(answer))
        return {name:answer}
      return
    case 'handle':return key.safeParse(answer).success?{handle:answer}:undefined
    case 'seconds':return Number.isInteger(answer)?{seconds:answer}:undefined
    case undefined:return
    default:return typeof answer==='string'?{[q.field]:answer}:undefined
  }
}

export function simpleWizard(questions,plans,handle,block,clock){
  return async(input,signal,notify,{control,thread,follow,previewOnly,askFirst})=>{
    const meta={short:true,control,thread,previewOnly,askFirst}
    const invoke=(tool,params)=>handle(tool,params,signal,notify,meta)
    let result
    if(follow){
      // Only a dispatcher-issued step can continue. Execution always goes
      // through the separately authorized tool, never through user text.
      if(!['viawisp_status','viawisp_diagnose','viawisp_plan'].includes(follow.tool))
        return block('invalid_request','请核对原任务的下一步。')
      result=await invoke(follow.tool.slice(8),follow.arguments)
    }else if(control){
      result=await invoke('plan',{})
    }else if(Object.hasOwn(input,'request')){
      const parsed=start.safeParse(input)
      if(!parsed.success)return block('invalid_request','只传简短 request，保留条件和限制，不含地址或凭证。')
      const phrase=maskLabels(parsed.data.request).text
      meta.readOnly=inquiry(phrase)
      const topic=helpTopic(phrase)
      if(topic)return invoke('discover',{intent:topic})
      if(adviceOnly(phrase)){
        // Recommendations must never issue a target question or an executable next step.
        meta.advice=true
        return invoke('discover',parsed.data)
      }
      const request=previewOnly?parsed.data.request.replace(/[，,]\s*(?:只|仅|先)(?:看|做)?预览[。！!]?$/u,''):parsed.data.request
      const guide=await invoke('discover',{request})
      if(guide.status==='succeeded'){
        const choices=guide.data.candidates
        if(choices.some(c=>c.needs_target))
          return {status:'needs_input',field:'request',data:{candidates:choices},
            correction:correction('target_required','request'),
            message:'未找到唯一匹配的目标。请重新选择并在完整请求中用「」标明准确名称，保留全部条件。'}
        if(choices.length!==1||!guide.next||
          !['viawisp_status','viawisp_plan','viawisp_diagnose','viawisp_recover'].includes(guide.next.tool))
          return {status:'needs_input',field:'request',data:{candidates:choices},
            message:'请核对目标并补充完整请求，不会只执行部分操作。'+guide.message}
        result=await invoke(guide.next.tool.slice(8),guide.next.arguments)
        if(result.more&&/展开原查询详情/.test(phrase))return invoke('status',result.more.arguments)
      }else result=guide
    }else if(change.safeParse(input).success){
      meta.change=input.session_id
      result=await invoke('plan',{})
    }else{
      const parsed=answer.safeParse(input)
      if(!parsed.success){
        const pending=questions.get(input.session_id)
        const invalid=block('invalid_request','仅传 session_id 和一个 choice 或 answer。')
        if(pending&&pending.expires>clock()&&shortField(pending))
          invalid.correction=retryAnswer(pending,input.session_id,true)
        return invalid
      }
      const id=input.session_id,q=questions.get(id)
      if(!q||q.expires<=clock())return block('expired','问题已过期或已回答，请核对原任务。')
      meta.seed=q.seed
      const value=expand(q,parsed.data)
      if(!value)return {...block('invalid_answer','答案不符合本次问题，请按原编号和指定格式回答。'),correction:retryAnswer(q,id,true)}
      result=await invoke(q.tool,{workflow_id:id,input:value})
    }
    const q=questions.get(result.workflow_id)
    const pending=q??plans.get(result.workflow_id)
    if(pending&&!pending.persistent&&meta.seed&&['needs_selection','needs_input','needs_confirmation'].includes(result.status)){
      pending.seed??=meta.seed
      if(result.field!=='id')result={...result,can_change_target:true}
    }
    if(!q||!shortField(q)||!['needs_selection','needs_input'].includes(result.status))return result
    // Pause/resume are fully specified by discovery. The only missing
    // value in a short edit is a new name, even after a duplicate choice.
    if(q.intent==='subscription.edit'&&q.field==='values')q.renameOnly=true
    return shortView(result,shortField(q))
  }
}
