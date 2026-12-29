// Closed vocabulary shared by the recommender, dispatcher and journal.
// Conditions are evaluated here, never supplied as expressions or booleans.
import {z} from 'zod'

export const operation=z.enum(['server.upgrade','subscription.verify','source.cleanup','source.add','subscription.autoname','subscription.refresh'])
export const stepName=s=>typeof s==='string'?s:s?.step
export const sequenceSteps=z.array(z.union([operation,z.strictObject({
  step:operation,when:z.enum(['success','failure','needed'])
})])).min(1).max(5)
export const limits={forbid:z.array(z.enum(['restart','publish','router','server','write','other_subscriptions'])).max(6)
  .optional().describe('禁止的副作用。保留用户限制，流程中不可更改。')}
export function sequenceError({steps,ssh,source_id,addition,source_name,handle}){
  const names=steps.map(stepName)
  if(names.lastIndexOf('source.add')>0||names.filter(s=>s==='subscription.autoname').length>1||
    (addition||source_name||handle)&&names[0]!=='source.add'||(source_name||handle)&&addition!=='new')
    return '追加机场只可放在首步，自动命名限一次。只有新机场需要简称和一次性导入编号。'
  if(names.lastIndexOf('server.upgrade')>0||ssh&&names[0]!=='server.upgrade'||source_id&&names[0]!=='source.cleanup'||
    names.filter(s=>s==='source.cleanup').length>1||names.filter(s=>s==='subscription.refresh').length>1)
    return '升级仅可在首步。清理和刷新各限一次，目标参数仅用于当前步骤。'
  for(const [i,s] of steps.entries()){
    if(!s.when)continue
    if(s.when==='success'&&i>0)continue
    if(s.when==='needed'&&i===0&&s.step==='server.upgrade')continue
    if(s.when==='failure'&&s.step==='subscription.refresh'&&names[i-1]==='subscription.verify')continue
    return '条件与前置步骤不匹配。仅支持首步按需升级、上一步成功后继续、下载验证明确失败后刷新。'
  }
}

const publishes=new Set(['source.cleanup','source.add','source.detach','subscription.create','subscription.setup',
  'subscription.refresh','subscription.rollback','policy.apply','policy.wizard','policy.batch','profile.patch','monitor.patch',
  'router.prioritize','router.unprioritize'])
const restarts=new Set(['server.upgrade','server.restore','server.repair','server.setup','server.migrate','server.deploy','server.emergency_gateway',
  'router.install','router.upgrade','router.uninstall','router.connectivity','router.restore_connectivity'])
const conflicts={
  restart:'此操作可能重启组件或短暂中断服务，与禁止重启或中断的要求冲突。',
  publish:'此操作会发布或替换订阅内容，与禁止发布的要求冲突。',
  router:'此操作会改变软路由配置、登记或家庭排序，与保留软路由的要求冲突。',
  other_subscriptions:'变更可能影响其他订阅，请先核对预览范围。',
  server:'此操作会变更服务端部署，与保留服务端的要求冲突。',
  write:'当前仅允许只读检查，不能提交变更。'
}
export function conflict(intent,input,preview){
  if(!input?.forbid?.length)return
  const actions=intent==='workflow.run'?(input.steps??[]).map(stepName):[intent]
  const effects=new Set()
  for(const op of actions){
    if(op==='subscription.verify')continue
    if(op==='source.diagnose'){
      if(input.connection_id)effects.add('router')
      continue
    }
    effects.add('write')
    if(op.startsWith('router.'))effects.add('router')
    if(op.startsWith('server.')&&op!=='server.connect')effects.add('server')
    if(op==='server.emergency'){
      effects.add('publish')
      effects.add('other_subscriptions')
      if(input.action!=='enable')effects.add('restart')
    }
    if(restarts.has(op))effects.add('restart')
    if(publishes.has(op))effects.add('publish')
  }
  if(preview?.refresh)effects.add('publish')
  if(preview?.affected?.some(id=>id!==input.id))effects.add('other_subscriptions')
  if(preview?.router_enrollments_removed?.length||preview?.clears_home_priority)effects.add('router')
  const effect=input.forbid.find(k=>effects.has(k))
  if(effect)return {reason:'constraint_conflict',message:conflicts[effect],effect}
}

// State is derived from authoritative results. No status, conditional
// outcome or allowed transition is accepted from the agent as input.
const transitions={
  needs_input:['awaiting_input','discover','status','plan','diagnose','recover'],
  needs_selection:['awaiting_input','discover','status','plan','diagnose','recover'],
  needs_confirmation:['awaiting_approval','execute'],
  running:['polling','status'],
  succeeded:['continuing','status','diagnose','discover','plan','recover'],
  blocked:['review','status','diagnose','recover','plan'],
  failed:['review','status','diagnose','recover'],
  recoverable:['review','status','diagnose','recover']
}
export function transition(result){
  const {status,next,field,workflow_id}=result
  const [state,...allowed]=transitions[status]??['stopped']
  // An invalid answer blocks this submission, not the outstanding question.
  const retry=result.correction?.retry
  if(status==='blocked'&&!next&&result.correction?.code==='invalid_answer'&&retry&&
    ['viawisp_plan','viawisp_status','viawisp_diagnose','viawisp_recover'].includes(retry.tool)){
    result.next=retry
    return {state:'awaiting_input',terminal:false,field:result.correction.field,allowed_tool:retry.tool}
  }
  const args=next?.arguments
  if(next){
    const valid=allowed.includes(next.tool.slice(8))&&
      (status!=='needs_confirmation'||workflow_id&&args.workflow_id===workflow_id&&args.confirm===true)&&
      (status!=='running'||(workflow_id?args.workflow_id===workflow_id:['job','receipt'].includes(args.intent)))&&
      (status!=='blocked'||next.tool!=='viawisp_plan'||['server.connect','router.link'].includes(args.intent))&&
      (args.intent!=='workflow.run'||next.tool!=='viawisp_plan'||status==='succeeded')
    if(valid&&status==='needs_confirmation'&&result.risk==='standard')
      return {state:'ready_to_execute',terminal:false,allowed_tool:next.tool}
    if(valid)return {state,terminal:false,allowed_tool:next.tool,...(field&&{field})}
    delete result.next
    return {state:'stopped',terminal:true}
  }
  if(state==='awaiting_input')return {state,terminal:false,...(field&&{field})}
  if(status==='succeeded'&&result.data?.candidates)
    return {state:result.data.candidates.length?'awaiting_selection':'awaiting_input',terminal:false}
  return {state:status==='succeeded'?'completed':'stopped',terminal:true}
}
