// Text turns are scoped to one MCP connection (or an explicit host thread).
// Only the normal dispatcher may resolve targets, restore drafts or issue a
// preview. This adapter has no path to execute or to supply approval.
import {key} from './workflow-state.mjs'
import {targetKey,resumeStep} from './workflow-drafts.mjs'
import {maskLabels} from './workflow-targets.mjs'
import {adviceOnly,helpTopic,noAction,wizardText} from './workflow-intake.mjs'

const refusal=/^(?:先|这次|本次|请|我|暂时)*(?:取消(?:整批(?:编辑)?|当前(?:步骤|操作|计划|预览|任务)|计划|预览|操作|任务)?|停止|算了|放弃|拒绝(?:执行|计划|授权)?|不同意|不确认|不批准|不改了|先不做|不做了|不要执行|别执行|不用了)(?:[，,]别生成预览)?$/
const change=/^(?:我|请|帮我|这次)*(?:选错(?:了|订阅了?)?|换(?:一个|一条|个)?订阅|重选(?:订阅|目标)?|重新选择?(?:订阅|目标)|改选(?:另一条)?订阅)(?:[，,。]?(?:请|在原预览|改选另一条订阅|重新选择?订阅|保留原限制))*$/
const more=/^(?:继续|接着|继续上次(?:的)?(?:操作|任务|配置|向导)?|继续刚才的操作|下一步|查看当前步骤)$/
const goBack=/^(?:请)?(?:上一步|(?:返回|回到|退回|回退)(?:上一步|上步)?)$/
const approval=/^(?:同意|批准|确认|确定|好|执行|是|可以|已经?授权|授权|是的|ok|yes|继续执行)(?:了|执行|吧|此次操作|升级|计划)?$/i
const number=/^(?:我|请|确认|是|选|选择|用|本页|第|就|\s)*(\d{1,3}|[一二三四五六七八九十])\s*(?:项|个|条|号)?(?:[，,](?:保留(?:原)?(?:限制|条件)|只(?:看)?预览|用编号继续))*$/
const command=/[？?]|升级|预览|确认|执行|改名|重命名|改成|改为|改叫|换个名|暂停|恢复|取消|返回|改选|选错|继续|不要|先别|不想|不必|查询|检查|配置|部署|刷新|订阅|服务器|软路由|添加|删除|修改|重启|名字|名称|^选(?:择|第|\d)/
const draft=/草稿|未(?:完成|提交|保存)的?(?:向导|多组|多分组|改名问答)/
const resume=/恢复|找回|继续|接着|重新打开/
const strip=s=>s.trim().replace(/[。！!\s]+$/u,'')
const waitFor=['needs_input','needs_selection','needs_confirmation']

// The answer always belongs to the last unconsumed question. Never accept a
// prefix such as "2，顺便..." and silently drop the rest of a request.
function turn(text,view){
  const phrase=strip(maskLabels(text).text)
  if(adviceOnly(phrase)||helpTopic(phrase))return {request:text}
  if(refusal.test(phrase))return {action:'cancel'}
  if(change.test(phrase)||/^(?:刚才的)?订阅选错了[，,]重新让我选$/.test(phrase))return {action:'change_target'}
  if(goBack.test(phrase))return {action:'back'}
  if(more.test(phrase))return {action:'continue'}
  if(approval.test(phrase))return {action:'approval'}
  if(noAction(phrase)){
    // A scoped refusal cannot cancel a different pending operation.
    if(/升级/.test(phrase)&&(
      view?.intent==='server.upgrade'&&/服务端|服务器|云端/.test(phrase)&&!/路由|采集器/.test(phrase)||
      view?.intent==='router.upgrade'&&/路由|采集器/.test(phrase)&&!/服务端|服务器|云端/.test(phrase)))return {action:'cancel'}
    return {action:'decline'}
  }
  if(/^(?:展开|查看|显示)(?:原查询|当前|全部)?详情$/.test(phrase))return {action:'details'}
  if(draft.test(phrase)){
    if(!resume.test(phrase)||/不要恢复|别恢复|不恢复|仅查|只查|只看|仅看/.test(phrase))return {action:'list'}
    return {action:'restore',intent:/多组|多分组|批量/.test(phrase)?'policy.batch':/改名/.test(phrase)?'subscription.edit':undefined}
  }
  const page=/^(?:请|先)?(?:看|翻到|转到)?(上|下)一页(?:[，,]不要选这一页的订阅)?$/.exec(phrase)
  if(page){
    const wanted=view?.pagination?.number+(page[1]==='下'?1:-1)
    return {choice:(view?.choices?.findIndex(c=>c.action==='page'&&c.page===wanted)??-1)+1}
  }
  const n=number.exec(phrase)?.[1]
  if(n&&view?.form?.answer!=='answer')return {choice:Number(n)||'一二三四五六七八九十'.indexOf(n)+1}
  if(/^(?:我|请|确认|是|选|选择|用|本页|第|\s)*(?:\d+|[一二三四五六七八九十])(?:项|个|条|号)?(?:[，,]|并|然后|但是|再)/.test(phrase))return {action:'ambiguous'}
  if(view?.form?.answer==='answer'&&view.session_id){
    const answer=text.replace(/^回答[：: ]\s*/,'')
    if(command.test(answer)&&answer===text)return {action:'ambiguous'}
    return {answer:view.form.field==='seconds'&&/^\d+$/.test(answer)?Number(answer):answer}
  }
  return {request:text}
}

export async function dialogControl(meta,{origin,questions,plans,active,store,clock,call,ask,block,issueQuestion,pendingView}){
  const {action,id,intent,previous,view}=meta.control
  if(action==='restore'){
    store.list()
    const rows=store.drafts(origin).filter(r=>!intent||r.intent===intent)
    if(!rows.length)return block('draft_missing','本机当前实例没有匹配的有效草稿。未重放已执行的任务。')
    if(rows.length===1)return resumeStep(rows[0].task_id).arguments
    const choices=rows.map(({task_id,intent,phase,batch,input,expires})=>({
      task_id,intent,phase,id:input.id,page:batch?.page,group_count:batch?.patches.length,
      forbid:input.forbid,expires:Math.floor(expires/1000)}))
    const question=ask('task_id','找到多份草稿，请按编号选择，恢复后重新核对。',choices)
    question.answers=rows.map(r=>r.task_id)
    return issueQuestion('plan','workflow.resume',{},origin,question,undefined,0)
  }
  const pending=()=>questions.get(id)??plans.get(id)
  const current=pending()
  const valid=()=>current&&pending()===current&&current.origin===origin&&current.expires>clock()&&!active.has(id)&&
    (!current.draft||store.draft(id))&&(!current.persistent||store.plan(id)?.binding===current.binding)&&
    (!current.terminal||store.request(id))
  const expired=()=>block('expired','原问题或预览已处理、失效或实例已变化。请核对任务，不会重放。')
  if(!valid())return expired()
  meta.seed=current.seed
  if(action==='continue')return current.public?pendingView(current):view
  if(action==='back'){
    if(!previous||previous.expires<=clock()||previous.origin!==origin)
      return block('no_previous_step','没有可返回的有效步骤，当前步骤未变。')
    if(previous.item){
      const items=(await call('subscription list')).filter(r=>r.id===previous.item.id)
      if(items.length!==1||targetKey(items[0])!==targetKey(previous.item))
        return block('context_changed','原订阅或绑定已变化，不能返回旧步骤。')
    }
  }else if(action!=='cancel')return block('invalid_request','未知的向导操作。')
  if(!valid()||current.draft&&!store.takeDraft(id)||current.persistent&&!store.take(id))return expired()
  questions.delete(id)
  plans.delete(id)
  store.cancel(id)
  if(action==='cancel')return block('cancelled','当前问题或预览已取消，原编号和授权已失效。未执行变更。')
  const {tool,input,result,item,pageIndex}=previous
  meta.seed=previous.seed
  return issueQuestion(tool,previous.intent,input,origin,result,item,pageIndex)
}

export function conversation({questions,plans,wizard,handle,clock,block}){
  const slots=new Map(),busy=new Set()
  const remember=(thread,view,history=[])=>{
    const id=view.workflow_id
    const pending=questions.get(id)??plans.get(id)
    if(!pending&&!view.more&&!view.next&&view.status!=='running')return slots.delete(thread)
    if(!slots.has(thread)&&slots.size>=80)slots.delete(slots.keys().next().value)
    slots.set(thread,{id,view,history,expires:pending?.expires??clock()+300000})
  }
  async function send(input,signal,notify,thread='default'){
    if(thread!=='default'&&!key.safeParse(thread).success)return block('invalid_request','无效的会话标识。')
    if(busy.has(thread))return block('turn_in_progress','上一轮仍在处理，请等待原结果。')
    busy.add(thread)
    try{
      for(const [k,s] of slots)if(s.expires<=clock())slots.delete(k)
      const slot=slots.get(thread),view=slot?.view,id=slot?.id
      const plain=typeof input==='string'
      const start=plain||Object.keys(input).length===1&&Object.hasOwn(input,'request')
      const message=start?wizardText.safeParse(plain?input:input.request):undefined
      if(start&&!message.success)return block('invalid_request','只传一句话，不含链接、凭证或私钥。')
      let value=start?turn(message.data,plain?view:undefined):input
      const invoke=(tool,args)=>handle(tool,args,signal,notify,{thread})
      const noStep=()=>block('no_active_step','当前会话没有匹配的步骤，请核对原任务或明确说“恢复草稿”。')
      const action=value.action
      let control,follow
      if(start&&action){
        if(action==='decline')return block('declined','已保留不操作的要求，未生成新计划。取消已有预览请明确说“取消”。')
        if(action==='approval')return block('approval_required','文字不能批准或执行。请核对原预览，按原授权流程继续。')
        if(action==='ambiguous')return block('invalid_answer','请只回答当前问题。更换任务请先取消，文本答案可用“回答：内容”。')
        if(action==='list')return invoke('status',{})
        if(action==='restore')control={action,intent:value.intent}
        else if(action==='details'){
          if(!view?.more)return noStep()
          return invoke('status',view.more.arguments)
        }else if(action==='continue'&&(!view||!waitFor.includes(view.status))){
          if(!view){
            const tasks=await invoke('status',{})
            const data=tasks.data
            if(tasks.status!=='succeeded'||!data.resumable?.length||data.pending?.length||data.workflows?.length)return tasks
            control={action:'restore'}
          }else if(view.status==='running'&&id)follow={tool:'viawisp_status',arguments:{workflow_id:id}}
          else if(view.status==='succeeded'&&view.next)follow=view.next
          else return noStep()
        }else{
          if(!id||!waitFor.includes(view.status))return noStep()
          if(action==='change_target'||action==='back'&&!slot.history.length&&view.can_change_target)
            value={session_id:id,action:'change_target'}
          else control={action,id,view,previous:slot.history.at(-1)}
        }
      }else if(!value.session_id&&Object.keys(value).length===1&&
        (Object.hasOwn(value,'choice')||Object.hasOwn(value,'answer'))){
        if(!view?.session_id)return noStep()
        value={...value,session_id:view.session_id}
      }
      const prior=questions.get(value.session_id)
      const previous=prior?.snapshot&&structuredClone({...prior.snapshot,origin:prior.origin,seed:prior.seed,expires:prior.expires})
      const previewOnly=!!(start&&/(?:只|仅|先)(?:看|做)?预览|(?:不要|暂不|先不|禁止)执行/.test(maskLabels(message.data).text))||
        !!(slot?.previewOnly&&(value.session_id===id||control))
      const askFirst=!!(start&&/等我确认|先问我|经我同意/.test(maskLabels(message.data).text))||
        !!(slot?.askFirst&&(value.session_id===id||control))
      const result=await wizard(value,signal,notify,{control,thread,follow,previewOnly,askFirst})
      if(result.preview_only){slots.delete(thread);return result}
      if(action==='cancel'&&result.reason==='cancelled')slots.delete(thread)
      if(waitFor.includes(result.status)&&result.workflow_id||result.status==='running'||result.status==='succeeded'&&(result.more||result.next)){
        let history=[]
        if(control?.action==='back')history=slot.history.slice(0,-1)
        else if(control?.action==='continue')history=slot.history
        else if(previous&&!value.action&&previous.intent!=='workflow.resume')
          history=[...(value.session_id===id?slot.history:[]),previous].slice(-8)
        remember(thread,result,history)
        if(askFirst&&slots.has(thread))slots.get(thread).askFirst=true
        if(previewOnly&&slots.has(thread))slots.get(thread).previewOnly=true
      }else if(slot&&id&&!questions.has(id)&&!plans.has(id)&&view.status!=='running')slots.delete(thread)
      if(plain&&result.session_id)return {...result,next:{tool:'viawisp_plan',arguments:{}},
        summary:{...result.summary,next_step:result.form.answer==='choice'?'请用户按本页编号选择，下一轮 input 只传用户答复。':
          '请用户回答当前问题，下一轮 input 只传用户答复。'}}
      return result
    }finally{busy.delete(thread)}
  }
  send.observe=(id,result)=>{
    if(!id)return
    for(const [thread,s] of slots)if(s.id===id&&!questions.has(id)&&!plans.has(id))remember(thread,result)
  }
  return send
}
