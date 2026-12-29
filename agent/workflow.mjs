// Protocol 2 is a small front door to the same typed managers as protocol 1.
// Resolve one intent at a time. Never execute arguments supplied at confirmation.
import {z} from 'zod'
import {requiresApproval,interactiveApproval,interactionStatus} from './workflow-approval.mjs'
import {changes,queries,recoveries,management} from './management.mjs'
import {taskManager,routerSchemas,routerQueries} from './tasks.mjs'
import {journal,nonce,key,digest} from './workflow-state.mjs'
import {acceptService} from './workflow-checks.mjs'
import {followStep,executionState,launchJob,reportProgress,running,serverBinding,outcome} from './workflow-jobs.mjs'
import {templates} from './templates.mjs'
import {emergencyStep,emergencyInput} from './workflow-emergency.mjs'
import {serverInputs,serverStep} from './workflow-server.mjs'
import {assessFailure} from './workflow-recovery.mjs'
import {recommend,summarize} from './workflow-guide.mjs'
import {previewRequest} from './workflow-intake.mjs'
import {maskLabels} from './workflow-targets.mjs'
import {createSubscription,setupInput,setupSubscription} from './workflow-subscription.mjs'
import {bindings,contextKind,withContext} from './workflow-context.mjs'
import {reportPlan,reportResult} from './workflow-diff.mjs'
import {helpView} from './workflow-help.mjs'
import {batchMode} from './workflow-batch.mjs'
import {retryAnswer,schemaCorrection,withCorrection} from './workflow-correction.mjs'
import {batchInput,businessFlow,compileInput,policyWizard,selectSubscription,subscriptionChoices,sequenceInput,wizardInput,
  scheduleInput,subscriptionSchedule} from './workflow-business.mjs'
import {limits,conflict,transition,stepName} from './workflow-rules.mjs'
import {expandAnswer,fillForm,hasForm,optionsFor} from './workflow-form.mjs'
import {responseViews} from './workflow-output.mjs'
import {startSteps,markSteps,completeSteps,presentProgress,progressFor} from './workflow-progress.mjs'
import {choicePage,chooseTarget,originalOperation,shortView} from './workflow-choice.mjs'
import {simpleWizard} from './workflow-simple.mjs'
import {conversation,dialogControl} from './workflow-dialog.mjs'
import {rememberDraft,restoreDraft,resumeStep,selectionKey,targetKey} from './workflow-drafts.mjs'
import {sourceDiagnosis,diagnosisInput} from './source-diagnosis.mjs'

const catalog=new Map()
function add(tool,intent,schema,handler) {
  if(tool==='plan'||tool==='recover')schema=schema.extend(limits)
  catalog.set(intent,{tool,schema:withContext(intent,schema),handler})
}
for(const [tool,union] of [['status',queries],['plan',changes],['recover',recoveries]]){
  for(const option of union.options){
    const action=option.shape.action.value
    if(action.startsWith('server.'))continue
    const schema=option.omit({action:true})
    if(action==='policy.compile'||action==='policy.apply')
      add(tool,action,action==='policy.compile'?compileInput:schema,(ctx,input)=>policyWizard(ctx,input,action))
    else if(action==='subscription.create')add(tool,action,schema.partial(),createSubscription)
    else add(tool,action,schema,(ctx,input)=>ctx.manage({action,...input}))
  }
}
add('plan','source.diagnose',diagnosisInput,sourceDiagnosis)
add('plan','workflow.run',sequenceInput,businessFlow)
add('plan','policy.wizard',wizardInput,policyWizard)
for(const [tool,intent] of [['status','policy.batch.compile'],['plan','policy.batch']])
  add(tool,intent,batchInput,(ctx,input)=>policyWizard(ctx,input,intent))
add('plan','subscription.setup',setupInput,setupSubscription)
add('status','interaction.check',z.strictObject({
  test:z.boolean().optional().describe('仅用户要求测试弹窗时传 true。测试不批准任何业务操作。')
}),(ctx,input)=>ctx.checkInteraction(input.test))
add('status','emergency.status',z.strictObject({}),emergencyStep)
add('plan','server.emergency',emergencyInput,emergencyStep)
for(const [intent,schema] of Object.entries(serverInputs))
  add(intent==='server.restore'?'recover':'plan',intent,schema,async(ctx,input)=>{
    const step=await serverStep(ctx,intent,input)
    if((input.emergency||input.onboard)&&!step.continuation&&(step.apply||step.status==='succeeded')){
      const domain=input.domain??new URL(ctx.auth.url).hostname
      const follow=input.emergency?{intent:'server.emergency',input:{domain,action:'enable',...(input.onboard&&{onboard:true})}}:
        {intent:'subscription.setup',input:{domain}}
      if(step.apply)step.continuation=follow
      else step.next=followStep(follow)
    }
    return step
  })
for(const [goal,schema] of Object.entries(routerSchemas)){
  if(goal==='connect'||goal==='observe')continue
  add(['pause','rollback','remove','restore_connectivity'].includes(goal)?'recover':'plan','router.'+goal,schema,
    (ctx,input)=>ctx.router(goal,input))
}
add('plan','router.setup',routerSchemas.link,async(ctx,input)=>{
  const result=await ctx.router('link',input)
  if(result.apply)result.follow=result=>({intent:'router.install',input:{connection_id:result.data.connection_id}})
  else if(result.status==='succeeded'&&result.data.connection_id)
    return ctx.router('install',{connection_id:result.data.connection_id})
  return result
})
for(const [name,schema] of Object.entries(routerQueries))
  add(name==='diagnose'?'diagnose':'status','router.'+name,schema,(ctx,input)=>ctx.readRouter(name,input))

const componentScope=z.enum(['server','router','all']).default('all')
add('status','versions',z.strictObject({scope:componentScope}),async(ctx,{scope})=>{
  const env=await ctx.environment()
  if(env.status!=='succeeded')return env
  const {service,server_check,components={},inventory_incomplete}=env.data
  const data={service,scope,server_check,incomplete:!!inventory_incomplete}
  if(scope!=='router')data.server=components.server
  if(scope!=='server'&&!inventory_incomplete&&['compatible','upgrade_required'].includes(server_check))
    data.collectors=components.collectors
  return ctx.done(data,'已检查可读取的组件信息。指纹不同不能推断新旧，未执行升级。')
})
add('status','workflow.latest',z.strictObject({scope:componentScope,upgrade:z.boolean().optional()}),
  (ctx,input)=>ctx.latest(input))
add('status','workflow.detail',z.strictObject({detail_id:key}), (ctx,input)=>ctx.detail(input.detail_id))
add('status','subscription.schedule',scheduleInput,subscriptionSchedule)
// Resume is expanded before dispatch. It never grants execution authority.
const resumeInput=z.strictObject({task_id:key})
catalog.set('workflow.resume',{tool:'plan',schema:resumeInput})

add('status','policy.templates',z.strictObject({}),async ctx=>ctx.done({templates},
  '本机内置模板。编译时核对服务端实际能力，不自动启动探测。'))
add('status','receipts',z.strictObject({}),async ctx=>{
  if(!ctx.auth.admin || ctx.auth.migration_pending)return ctx.block('admin_required','需要当前实例的管理员连接。')
  return ctx.done({receipts:await ctx.call('server receipts')},'当前实例最近 24 小时最多 50 条配置任务。请按 receipt 查询最终结果。')
})
add('plan','auth.migrate',z.strictObject({}),async ctx=>{
  if(!ctx.auth.migration_pending)return ctx.done({},'无需迁移本机凭证。')
  return ctx.stage('核实原服务并将旧凭证迁入本机凭证存储。',{service:ctx.auth.url},async signal=>{
    const after=await ctx.call('auth migrate',signal)
    if(after.migration_pending||after.url!==ctx.auth.url||!(after.admin||after.operator))
      return ctx.block('unverified','未确认凭证迁移结果。')
    return ctx.done({service:after.url},'原服务访问权限已核验。')
  })
})

const list=tool=>[...catalog].filter(([,entry])=>entry.tool===tool).map(([intent])=>intent)
const diagnosticAlias=(intent,entry)=>entry.tool==='status'&&!intent.startsWith('router.')
const intent=z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/)
const input=z.record(z.string(),z.unknown()).optional().describe('只传此意图所需字段。discover 传 intent 获取单项格式。')
const operation={intent:intent.optional(),input,workflow_id:key.optional()}
const tools={
  discover:[{intent:intent.optional(),local_only:z.boolean().optional(),request:z.string().trim().min(1).max(300).optional()},
    'request 只推荐入口，保留条件，去除链接或凭证。空参数发现环境。intent 查单项格式，help 查说明目录，help.policy 查分组向导。'],
  status:[operation,'只读查询。subscription.health 综合检查订阅、机场缓存和软路由同步，subscription.quota 查询各机场余量和到期时间，subscription.verify 验证下载，policy.compile 编译单组，policy.batch.compile 编译多组。按 workflow_id 查任务，空参数列任务与草稿。详情按 more。'],
  diagnose:[operation,'只读诊断。network 按 input.subscription_name 查询已有采集，不启动探测。同名按 workflow_id 和编号继续。'],
  plan:[{...operation,input:z.union([z.string(),z.record(z.string(),z.unknown())]).optional()
    .describe('一句话向导用字符串。兼容对象 {request}、{session_id,choice}、{session_id,answer} 和 action=change_target。高级模式按 intent 填对象，保留 next 中的 preview_only。')},
    '简易向导首选 {"input":"用户原话"}。逐轮只传一句话、编号或回答，保留条件，不传链接或凭证。支持继续、返回上一步、选错了、取消、恢复草稿。只查或预览，不能执行。'],
  recover:[operation,'预览恢复。undo 用回执，subscription.rollback 用版本，server.restore 用快照。'],
  execute:[{workflow_id:key,confirm:z.literal(true)},'按原预览执行。standard 可直接调用，high 将请求交互确认。服务维护提交到后台，running 时按 next 查询原任务。超时用 status 查原编号，禁止重发。']
}
const outputSchema=z.object({result:z.object({
  protocol:z.literal(2),status:z.enum(['needs_input','needs_selection','needs_confirmation','running',
    'succeeded','failed','blocked','recoverable']),message:z.string(),workflow_id:key.optional(),
  summary:z.object({title:z.string(),outcome:z.string(),impact:z.string(),next_step:z.string()}),
  level:z.enum(['summary','detail']).optional(),
  more:z.strictObject({tool:z.literal('viawisp_status'),arguments:z.strictObject({
    intent:z.literal('workflow.detail'),input:z.strictObject({detail_id:key})})}).optional(),
  resumable:z.literal(true).optional(),
  transition:z.object({state:z.string(),terminal:z.boolean(),allowed_tool:z.string().optional(),field:z.string().optional()}),
  next:z.object({tool:z.enum(Object.keys(tools).map(k=>'viawisp_'+k)),arguments:z.record(z.string(),z.unknown())}).optional()
}).passthrough()})
const schemas=Object.fromEntries(Object.entries(tools).map(([k,[fields]])=>[k,z.strictObject(fields)]))
const next=(tool,args)=>({tool:'viawisp_'+tool,arguments:args})
const done=(data,message)=>({status:'succeeded',message,data})
const block=(reason,message,data={})=>({status:'blocked',reason,message,data})
const ask=(field,message,choices,data={})=>({status:choices?.length?'needs_selection':'needs_input',field,message,choices,data})
const stage=(message,data,apply,continuation)=>({message,data,apply,continuation})
const describe=intent=>{
  if(intent==='help'||intent.startsWith('help.')){
    const data=helpView(intent)
    return data?done(data,'仅返回本机说明，不查询实例或执行操作。'):block('unknown_intent','请用 help 查看可用主题。')
  }
  const entry=catalog.get(intent)
  if(!entry)return block('unknown_intent','请使用 discover 列出的意图。')
  const schema=hasForm(intent)||intent==='subscription.edit'?entry.schema.partial({values:true}):entry.schema
  return done({intent,tool:'viawisp_'+entry.tool,input:z.toJSONSchema(schema,{io:'input',unrepresentable:'any'})},
    '仅提供所列字段。写操作需要预览和授权。')
}
// Documentation and compatibility tests consume the same registry as MCP.
export function workflowReference(){
  return [...catalog.keys()].sort().flatMap(name=>{
    const data=describe(name).data
    return diagnosticAlias(name,catalog.get(name))?[data,{...data,tool:'viawisp_diagnose'}]:[data]
  })
}

export function workflowTools(){
  return Object.entries(tools).map(([name,[,description]])=>({
    name:'viawisp_'+name,description,inputSchema:z.toJSONSchema(schemas[name],{io:'input'})
  }))
}
function normalized(value){
  const {status,outcome,reason,data,next:step}=value
  if(outcome==='pending')return {status:'running',message:step.message,data}
  if(status==='done')return done(data,step.message)
  if(status==='input')return ask(step.field,step.message,step.choices,data)
  if(status==='ready')throw Error('unexpected_plan')
  if(reason==='publication_unverified')return {status:data.can_undo?'recoverable':'failed',reason,message:step.message,data}
  if(reason==='unverified'||data?.receipt)return {status:'recoverable',reason,message:step.message,data}
  return block(reason??outcome,step.message,data)
}
function summary(intent,input,result){
  input={...input,...result.data?.resolved}
  const p=result.data?.preview??result.data??{}
  const target=p.target??input
  const ssh=target.ssh??target.service_ssh??p.service_ssh
  const details=[result.data?.action,result.data?.service,target.domain,ssh&&[ssh.user,ssh.host,ssh.port,ssh.sudo?'sudo':''].filter(Boolean).join(' '),
    p.id,p.client,input.id,input.subscription_name,input.subscription_id,input.connection_id,input.router_id,input.kind,input.mode,input.layout,input.method,input.values?.profile,input.values?.version,
    p.backup,p.role,p.days,p.version,p.target_digest?.slice(0,12),p.inspect?.active_version,p.inspect?.active_digest?.slice(0,12),
    input.values?.source_id,p.source_name,p.source_id,p.changed?.join(','),p.affected_names?.join(',')].filter(Boolean)
  const after=p.after
  const name=typeof after==='string'?after:after?.name??input.values?.name??input.source_name
  if(name)details.push('名称 '+name)
  if(Array.isArray(after?.sources))details.push('来源 '+after.sources.join(','))
  for(const k of ['paused','ai_monitor','auto_monitor','auto_monitor_ms','interval_hours']){
    const value=after?.[k]??input.values?.[k]
    if(value!==undefined)details.push(k+'='+String(value))
  }
  for(const g of input.groups??[]){
    details.push((g.create?'新增 ':'')+g.name+' → '+g.preset+(g.allowed_regions?' '+g.allowed_regions.join(','):''))
    if(g.include)details.push('引用 '+(g.include.join(',')||'清空'))
    if(g.domains)details.push('域名 '+(g.domains.join(',')||'清空'))
  }
  if(input.seconds)details.push(input.seconds+' 秒')
  for(const k of ['report_choices','download_probe','video_probe','verified'])
    if(input[k]!==undefined)details.push(k+'='+input[k])
  return [intent,...details,result.message].join(' · ').replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/https?:\/\/[^\s/]+\/\S+/gi,'[地址已隐藏]')
    .replace(/\b[a-f0-9]{32,}\b/gi,'[长编号已隐藏]')
}
const errors={
  approval_unavailable:'无法显示确认对话框，已停止执行。请在支持交互确认的客户端或桌面环境中重新预览。',
  host_key_changed:'主机密钥已变化，请先核对身份。禁止自动配对。',
  instance_mismatch:'无法核实 SSH 与 HTTPS 是同一实例，未确认变更。',
  binding_mismatch:'本机部署关联已变化，请先核对目标。',
  authentication_failed:'请核实目标权限，未自动配对。',
  unknown_host_key:'需要本人核对主机指纹，先预览 server.pair。'
}
const errorResult=e=>Object.hasOwn(errors,e?.message)?block(e.message,errors[e.message]):
  block('unavailable','无法核实环境、权限或操作结果。请查询当前状态，不要重复执行。')

export function workflows({run,services,clock=Date.now,store=journal(undefined,clock),client,privateWindow=client&&interactionStatus(client).private_input,
  manager=management({run,services,mode:'workflow',clock}),router=taskManager({run}),authorize,launch,
  scheduleCheck=fn=>setTimeout(fn,5000).unref()}){
  const plans=new Map(), questions=new Map(), active=new Set(), reports=new Map()
  const watching=new Set(), checks=new Map()
  // Only poll the original read-only receipt. A process restart resumes on
  // status, without saving an approval, source ID or any downloaded content.
  function watch(id){
    if(watching.has(id))return
    watching.add(id)
    scheduleCheck(async()=>{
      watching.delete(id)
      try{
        const row=store.get(id)
        if(row?.status!=='running'||row.step!=='source.add'||clock()-row.at>960000)return
        await dispatch('status',{workflow_id:id},undefined,undefined,undefined,{thread:'admission-'+id})
      }catch{} // The journal remains readable after a transport interruption.
    })
  }
  const contexts=new Map()
  function context(thread='default'){
    if(!contexts.has(thread)){
      if(contexts.size>=80)contexts.delete(contexts.keys().next().value)
      contexts.set(thread,bindings(clock))
    }
    return contexts.get(thread)
  }
  const views=responseViews(clock)
  function bindFollow(follow,origin,parent,item,ledger){
    if(follow.intent!=='workflow.run')return follow
    const {id,steps,forbid}=follow.input
    const key=parent??nonce()
    const anchor=key+digest([origin,id,steps,forbid,key]).slice(0,32)
    const input={...follow.input,anchor}
    if(!parent&&!rememberDraft(store,key,origin,follow.intent,input,'continuation',item,undefined,undefined,ledger))throw Error('invalid_transition')
    return {...follow,input}
  }
  function checkFollow(origin,{id,steps,forbid,anchor}){
    const parent=anchor.slice(0,32)
    if(anchor!==parent+digest([origin,id,steps,forbid,parent]).slice(0,32))
      return block('context_changed','后续步骤与原服务、订阅或约束不一致。')
    const child=store.advanced(anchor)
    if(child){
      const used=block('transition_used','此步骤已处理，请查询原任务，勿再次提交。')
      if(store.get(child)?.origin===origin)used.next=next('status',{workflow_id:child})
      return used
    }
    const draft=store.draft(parent)
    if(draft?.phase==='continuation'&&draft.origin===origin&&draft.input.anchor===anchor)return
    const row=store.get(parent)
    if(row?.origin!==origin||row.status!=='succeeded'||row.follow?.input?.anchor!==anchor)
      return block('context_changed','未找到已核实的前置步骤，请重新查询原任务。')
  }
  function pendingView(plan){
    if(!plan.terminal||!store.approved(plan.public.workflow_id,plan.binding))return plan.public
    const {approval,...view}=plan.public
    return {...view,authorized:true,message:'本人已完成此计划的单次授权。按 next 执行原计划，无需再次授权。'}
  }
  function existing(scope){
    for(const plan of plans.values()){
      if(plan.scope===scope&&plan.expires>clock()&&(!plan.draft||store.draft(plan.public.workflow_id))&&
        (!plan.persistent||store.plan(plan.public.workflow_id))&&
        (!plan.terminal||store.request(plan.public.workflow_id)))
        return pendingView(plan)
    }
  }
  function save(map,id,value){
    for(const [k,v] of map)if(v.expires<=clock())map.delete(k)
    if(map.size>=80)map.delete(map.keys().next().value)
    map.set(id,value)
  }
  function issueQuestion(tool,intent,input,origin,result,item,pageIndex){
    const workflow_id=nonce()
    const {questionGuard:guard,answers,editor,...view}=result
    let options=answers??optionsFor(view)
    const page=pageIndex===undefined?undefined:choicePage(view,options,pageIndex)
    if(page){
      view.choices=page.choices
      view.pagination=page.page
      options=page.visible
    }
    const choices=result.field==='id'&&catalog.get(intent).schema.shape.subscription_name?result.choices:undefined
    const selection=choices?.length&&(!input.subscription_name||choices.every(c=>c.name===input.subscription_name))?
      selectionKey(choices):undefined
    const draft=tool==='plan'&&result.correction?.code!=='target_required'&&
      rememberDraft(store,workflow_id,origin,intent,input,'question',item,guard,choices,undefined,editor)
    if(editor&&intent==='policy.batch'&&(editor.current||editor.patches.length))
      view.data={...view.data,draft:draft?'resumable':'session_only'}
    save(questions,workflow_id,{intent,input,tool,origin,expires:clock()+300000,field:result.field,guard,
      snapshot:pageIndex===undefined||input.handle||input.ssh?undefined:{tool,intent,input,result,item,pageIndex},
      options:structuredClone(options),editor,draft,selection,choiceOnly:!!answers||!!page,
      page:page&&{links:page.links,result,item}})
    if(options)view.form={field:result.field,answer:'choice',min:1,max:options.length}
    else if(editor)view.form={field:result.field,answer:'answer'}
    else if(intent==='subscription.edit'&&view.field==='values')view.form={fields:['name','paused'],choose_one:true}
    return {...view,intent,workflow_id,...(draft&&{resumable:true}),next:next(tool,{workflow_id,input:{}})}
  }
  async function rebuild(id,saved,signal){
    const tool=['server.restore','router.restore_connectivity'].includes(saved.intent)?'recover':'plan'
    const plan=await dispatch(tool,{intent:saved.intent,input:saved.input},signal,undefined,{...saved,id})
    if(!plan?.persistent||plan.binding!==saved.binding)throw Error('plan_changed')
    return plan
  }
  async function dispatch(tool,args,signal,notify,resume,meta){
    if(meta?.readOnly&&['plan','recover','execute'].includes(tool))
      return block('read_only','当前请求仅允许查询。需要变更时请明确说明操作。')
    const targets=context(meta?.thread)
    const call=async (command,requestSignal=signal)=>{
      const result=await run(command.split(' '),{},requestSignal)
      if(result.isError||!result.structuredContent?.result)throw Error('unavailable')
      return result.structuredContent.result
    }
    const service=async(name,input,requestSignal=signal)=>{
      const reply=await services.get(name)(input,requestSignal,notify)
      if(name==='identity')return key.parse(reply)
      if(reply.isError||!reply.structuredContent?.result)throw Error('unverified')
      return reply.structuredContent.result
    }
    if(tool==='discover'){
      if(args.intent&&args.request)return block('invalid_request','request 和 intent 每次只传一项。')
      if(args.intent)return describe(args.intent)
      const env=normalized(await manager('discover',{environment:true,local_only:args.local_only},signal))
      if(env.status!=='succeeded')return env
      if(args.request){
        const {service,permission,server_check,restart_required}=env.data
        const lookup=name=>catalog.get(name)?.tool
        const policy=meta?.short?{}:undefined
        const guidance=recommend(args.request,env.data,lookup,policy)
        if(guidance.reason)return block(guidance.reason,guidance.message,guidance)
        const result=done({service,permission,server_check,restart_required,...guidance},guidance.message)
        if(meta?.advice)return done({candidates:guidance.candidates.map(({intent,title,tool})=>({intent,title,tool}))},
          '仅推荐操作入口，未生成预览。')
        if(guidance.candidates.length===1){
          const [candidate]=guidance.candidates
          const {intent,tool:targetTool}=candidate
          const entry=catalog.get(intent)
          const kind=contextKind(intent,entry.schema,candidate.input)
          if(kind&&!args.local_only){
            const current=await call('auth status')
            if(current.url!==service)return block('context_changed','实例已变化，请重新发现目标。')
            const origin=digestAuth(current)
            targets.sync(origin)
            if(meta?.short&&kind==='subscription'&&current.admin&&!current.v1&&!current.migration_pending&&
              !env.data.inventory_incomplete){
              // Re-parse an unresolved name only to build a locked choice.
              // The repair pass never supplies an implicit target to dispatch.
              const repair={allowMissing:true}
              const alternate=candidate.needs_target?recommend(args.request,env.data,lookup,repair):guidance
              const single=alternate.candidates?.length===1&&alternate.candidates[0]
              const seed=single&&single.intent===intent&&!policy.excluded&&originalOperation(single)
              if(seed&&candidate.needs_target&&repair.unmatched){
                const menu=chooseTarget(await call('subscription list'),seed,ask,block,true)
                if(menu.field){
                  meta.seed=seed
                  return issueQuestion(seed.tool,intent,seed.input,origin,menu,undefined,0)
                }
              }
              if(seed&&!candidate.needs_target)meta.seed=seed
            }
            targets.suggest(args.request,candidate,kind)
            if(kind==='subscription'&&candidate.input?.subscription_name){
              if(!current.admin||current.v1||current.migration_pending)return block('context_changed','权限已变化，请重新核对。')
              const matches=env.data.subscriptions.filter(r=>r.name===candidate.input.subscription_name)
              const selection=subscriptionChoices(matches,ask,block)
              if(!selection.field)return selection
              selection.data=result.data
              return issueQuestion(targetTool.slice(8),intent,candidate.input,origin,selection,undefined,meta?.short?0:undefined)
            }
          }
          const {input,needs_target}=candidate
          // No writes or hand-built host arguments from free text. The normal
          // dispatcher validates this again and issues a scoped question if incomplete.
          if(needs_target)result.next=next('status',{intent:kind==='service'?'versions':intent.startsWith('router.')?'router.discover':'subscription',input:{}})
          else if(entry.schema.partial().safeParse(input).success)
            result.next={tool:targetTool,arguments:{intent,input}}
          else result.next=next('discover',{intent})
        }
        return result
      }
      env.data.protocol=2
      env.data.intents=Object.fromEntries(['status','diagnose','plan','recover'].map(k=>[k,list(k)]))
      env.data.confirmation='interactive'
      env.data.interaction=interactionStatus(client)
      env.data.approval_scope='high_risk'
      const current=await call('auth status')
      if(current.url!==env.data.service)return block('context_changed','当前实例已变化，请重新查询。')
      return views.present(env,'discover',digestAuth(current))
    }
    const auth=await call('auth status')
    const origin=digestAuth(auth)
    targets.sync(origin)
    if(meta?.control){
      const outcome=await dialogControl(meta,{origin,questions,plans,store,active,clock,call,ask,block,issueQuestion,pendingView})
      if(outcome.status)return outcome
      args=outcome
    }
    if(meta?.change){
      const key=meta.change
      const prior=questions.get(key)??plans.get(key)
      if(!prior?.seed||prior.origin!==origin||prior.expires<=clock()||active.has(key)||
        !auth.admin||auth.v1||auth.migration_pending||prior.intent!==prior.seed.intent)
        return block('expired','仅可更正当前实例尚未执行的向导问题或预览。')
      const seed=prior.seed
      const menu=chooseTarget(await call('subscription list'),seed,ask,block,false)
      if(!menu.field)return menu
      if((questions.get(key)??plans.get(key))!==prior||active.has(key)||prior.expires<=clock()||
        prior.terminal&&!store.request(key)||prior.draft&&!store.takeDraft(key))return block('expired','原问题已处理，请核对任务。')
      questions.delete(key)
      plans.delete(key)
      if(prior.terminal)store.cancel(key)
      meta.seed=seed
      return issueQuestion(seed.tool,seed.intent,seed.input,origin,menu,undefined,0)
    }
    const id=args.workflow_id
    const poll=id=>next('status',{workflow_id:id})
    function withReport(row,result){
      const saved=reports.get(row.workflow_id)
      const full=saved?.origin===origin&&saved.expires>clock()
      if(row.report)result.diff=reportResult(full?saved:{manifest:row.report},result)
      // Polling an earlier receipt cannot unlock its successor a second time.
      if(result.status==='succeeded'&&result.next?.arguments.intent==='workflow.run'){
        const child=store.advanced(result.next.arguments.input.anchor)
        if(child){
          result.message+=' 后续步骤已处理，勿重复操作。'
          if(store.get(child)?.origin===origin)result.next=poll(child)
          else delete result.next
        }
      }
      return row.ledger?{...result,ledger:row.ledger}:result
    }
    function finish(row,result){
      if(row.step&&result.status==='succeeded'){
        const r=result.data
        if(r?.action!==row.step||r.receipt!==row.receipt||r.state!=='done'||row.subject&&r.subscription!==row.subject||
          row.step==='source.add'&&(!r.job||!r.source_id||digest(r.source_id)!==row.admitted||r.download_verified!==true)||
          row.step==='subscription.create'&&!(typeof r.subscription==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(r.subscription)))
          result={status:'recoverable',reason:'unverified',message:'未核实本步骤的回执和目标，按原编号复查。'}
      }
      const backup=result.data?.result?.backup
      const updated={...row,status:result.status,reason:result.reason,verification:result.data?.verification??row.verification,...(/^[a-f0-9]{24}$/.test(backup)?{backup}:{})}
      if(!['succeeded','running','blocked','failed','recoverable'].includes(updated.status))updated.status='recoverable'
      if(result.status==='recoverable'&&result.data?.can_undo&&row.receipt)
        result.next=next('recover',{intent:'undo',input:{id:row.receipt}})
      if(result.status==='succeeded'){
        const r=result.data
        if(row.step==='source.add'){
          const {passed,isolated=0,source,download,refreshed_after_admission}=r
          updated.acceptance={passed,isolated,refreshed_after_admission,
            source:{passed:source.passed,isolated:source.isolated,tested:source.tested},
            download:{nodes:download.nodes,groups:download.groups,rules:download.rules}}
        }
        if(row.step==='subscription.create')
          updated.follow={intent:'subscription.verify',input:{id:r.subscription}}
        if(updated.follow)result.next=followStep(updated.follow)
      }
      store.finish(updated)
      if(row.step==='source.add'&&updated.status==='running')watch(row.workflow_id)
      const saved=reports.get(row.workflow_id)
      const completed=withReport(updated,{...result,workflow_id:row.workflow_id,intent:row.intent,
        ...(updated.backup&&{backup:updated.backup}),...(row.receipt&&{receipt:row.receipt}),
        ...(result.status==='running'&&{next:poll(row.workflow_id)})})
      if(updated.status==='succeeded'&&row.step==='subscription.create')
        return targets.record(completed,origin,auth,'subscription',{id:result.data.subscription})
      return targets.record(completed,origin,auth,saved?.kind,saved?.target)
    }
    if(tool==='status'&&Object.keys(args).length===0){
      const rows=store.list().filter(r=>r.origin===origin).slice(0,30).map(({origin,job,check,follow,ledger,admitted,...r})=>{
        if(r.status==='running'&&r.stage&&clock()-r.heartbeat>60000)r.status='recoverable'
        if(ledger){
          const {state,finished,total,skipped}=progressFor(ledger,r.status)
          r.progress={state,finished,total,skipped}
        }
        return r
      })
      const pending=store.pending().filter(p=>p.origin===origin).slice(0,30).map(({workflow_id,intent,expires})=>
        ({workflow_id,intent,expires:Math.floor(expires/1000),status:'needs_confirmation'}))
      const resumable=store.drafts(origin).map(({task_id,intent,phase,expires,input,batch})=>({
        task_id,intent,phase,expires:Math.floor(expires/1000),id:input.id,steps:input.steps,forbid:input.forbid,
        ...(batch&&{page:batch.page,group_count:batch.patches.length}),resume:resumeStep(task_id)}))
      return views.present(done({workflows:rows,pending,resumable},
        '本机最近 24 小时的执行记录、有效升级计划及草稿。草稿按 resume 重新核对，不沿用授权。'),'tasks',origin)
    }
    if(id&&['execute','status'].includes(tool)&&!(tool==='status'&&questions.get(id)?.tool==='status')){
      if(args.input||args.intent)return block('invalid_request','按编号查询时不要传意图或参数。')
      if(active.has(id))return {status:'running',workflow_id:id,message:'正在处理原任务。',next:poll(id)}
      const row=store.get(id)
      if(row){
        if(row.origin!==origin)return block('context_changed','请切回原实例并核对权限。')
        const failedPublication=row.status==='failed'&&row.reason==='publication_unverified'
        if(row.receipt&&(failedPublication||['running','recoverable'].includes(row.status))){
          const check=()=>manager('status',{task:{action:'receipt',id:row.receipt}},signal)
          if(row.step==='source.add'&&!checks.has(id))checks.set(id,check().finally(()=>checks.delete(id)))
          const value=await (checks.get(id)??check())
          // Re-read the sanitized reason after restart without persisting
          // remote text or letting an already failed step advance.
          if(failedPublication){
            if(value.reason==='publication_unverified'&&value.data?.state==='failed')return finish(row,normalized(value))
          }else if(value.status!=='blocked'||value.reason==='publication_unverified'||row.step==='source.add'&&value.data?.receipt===row.receipt)
            return finish(row,normalized(value))
        }
        if(row.stage&&row.status==='running'&&clock()-row.heartbeat<=60000)return withReport(row,running(row))
        if(tool==='status'&&row.check&&['running','recoverable'].includes(row.status)&&
          (row.applied||['server.upgrade','workflow.run'].includes(row.intent)&&row.backup)){
          const result=await acceptService({call,service,run,auth},row.check,row.backup,signal)
          // Never overwrite a live worker or promote an unverified restore.
          if(result.status==='succeeded'&&store.get(id)?.heartbeat===row.heartbeat){
            const {job,check,...metadata}=row
            return finish(metadata,result)
          }
          return withReport(row,{...result,workflow_id:id,intent:row.intent,backup:row.backup})
        }
        return withReport(row,outcome(row))
      }
      let plan=plans.get(id)
      if(tool==='status'&&(!plan||plan.expires<=clock())&&store.draft(id)?.origin===origin)
        return {...done({task_id:id},'可恢复此草稿。请按 next 重新核对并预览。'),next:resumeStep(id)}
      const saved=store.plan(id)
      if(!plan&&saved&&saved.origin===origin&&saved.expires>clock()){
        try{plan=await rebuild(id,saved,signal)}
        catch{return block('plan_changed','无法复核原计划、实例或构建。未执行，请核对目标状态。')}
      }
      if(!plan||plan.expires<=clock()||plan.origin!==origin||plan.draft&&!store.draft(id)||plan.persistent&&saved?.binding!==plan.binding||
        plan.terminal&&!store.request(id)){
        plans.delete(id)
        return block('expired','预览已失效或实例已变化，请重新预览。')
      }
      if(tool==='status')return pendingView(plan)
      // Recheck the original typed scope, including sequence exclusions and
      // effects resolved by the server. Nothing is supplied by execute.
      const withinScope=()=>!plan.public.preview_only&&plan.public.intent===plan.intent&&
        plan.guardDigest===digest([plan.data,plan.public.risk,plan.continuation])&&
        !conflict(plan.intent,plan.limits)&&!conflict(plan.data.action??plan.intent,plan.limits,plan.data.preview)
      if(!withinScope())return block('constraint_conflict','计划与原请求范围不一致，未执行。')
      if(active.has(id))return running({workflow_id:id,intent:plan.intent})
      active.add(id)
      try{
        // An unapproved legacy plan must also offer interactive confirmation.
        const approved=plan.terminal&&store.consume(id,plan.binding)
        const ask=plan.public.risk==='high'&&!approved
        if(ask&&!authorize)return block('client_required','请使用支持本人确认的客户端继续原计划。')
        let accepted=true
        if(ask){
          try{accepted=await authorize(plan.prompt,signal)===true}
          catch(error){
            if(error.message!=='approval_unavailable')throw error
            return {...block('approval_unavailable','无法显示确认框，已保留原计划。恢复交互后在有效期内查询原编号继续。'),workflow_id:id}
          }
        }
        plans.delete(id)
        if(plan.draft&&!store.takeDraft(id))return block('expired','草稿已被处理，请查询原任务。')
        if(plan.persistent&&!store.take(id))return block('expired','该计划已被处理。')
        if(!accepted)
          return {...block('declined','未获批准，计划已取消。'),ledger:plan.ledger}
        const current=await manager('discover',{environment:true,local_only:true},signal)
        if(current.status!=='done'||current.data.restart_required||plan.expires<=clock()||signal?.aborted||
          digestAuth(await call('auth status'))!==origin)return block('expired','授权、实例或插件已变化，请重新预览。')
        if(!withinScope())return block('constraint_conflict','确认期间操作范围变化，未执行。')
        if(plan.anchor&&!store.advance(plan.anchor,id))
          return block('transition_used','此步骤已提交，请查询原任务。')
        const row={workflow_id:id,intent:plan.intent,origin,at:clock(),status:'running',receipt:plan.receipt,report:plan.report.manifest,ledger:plan.ledger}
        save(reports,id,{...plan.report,expires:clock()+900000,origin,kind:plan.kind,target:plan.target})
        if(plan.intent==='subscription.setup')row.step=plan.data.action
        if(['workflow.run','policy.wizard','policy.batch','source.add'].includes(plan.intent)&&plan.receipt){
          row.step=plan.data.action
          row.subject=plan.data.preview.id
          if(row.step==='source.add')row.admitted=digest(plan.data.preview.source_id)
        }
        if(['subscription.setup','workflow.run','subscription.verify','server.emergency'].includes(plan.continuation?.intent))
          row.follow=bindFollow(plan.continuation,origin,id)
        if(plan.background&&launch){
          Object.assign(row,{job:saved,check:plan.check,stage:'queued',heartbeat:clock()})
          store.start(row)
          try{await launch(id)}catch{
            return finish(row,{status:'failed',reason:'worker_unavailable',message:'未能启动后台任务，未执行服务变更。'})
          }
          return withReport(row,running(row))
        }
        store.start(row)
        try{
          const value=await plan.apply(signal,notify)
          if(value.status==='succeeded'){
            // A verified connection changes the very scope used to look up its receipt.
            if(['auth.migrate','server.connect','server.setup'].includes(plan.intent))
              row.origin=digestAuth(await call('auth status'))
            const follow=plan.follow?.(value)??row.follow??plan.continuation
            if(follow)value.next=followStep(follow)
          }
          return finish(row,value)
        }catch{
          return finish(row,{status:'recoverable',reason:'interrupted',message:'执行结果未确认。请按编号查回执或核对实例，勿重复发起。'})
        }
      }finally{active.delete(id)}
    }
    let {intent,input={}}=args,questionGuard,restored,form,item,editing
    if(id){
      const prior=questions.get(id)
      if(!prior||prior.origin!==origin||prior.tool!==tool||prior.expires<=clock()||intent)
        return block('expired','补充信息请求已失效，请重新预览。')
      intent=prior.intent
      questionGuard=prior.guard
      const retry=()=>({...block('context_changed','只回答本次问题。原问题仍有效。'),correction:retryAnswer(prior,id)})
      if(prior.page?.links.has(input.choice)){
        if(Object.keys(input).length!==1)return retry()
        if(prior.draft&&!store.takeDraft(id))return block('expired','草稿已被处理。')
        questions.delete(id)
        return issueQuestion(tool,intent,prior.input,origin,prior.page.result,prior.page.item,prior.page.links.get(input.choice))
      }
      if(prior.renameOnly){
        const value=input.values??input
        if(Object.keys(value).length!==1||typeof value.name!=='string')return retry()
      }
      if(prior.editor){
        const reply=prior.options?expandAnswer(prior,input)?.choice:
          Object.keys(input).length===1&&typeof input.answer==='string'&&input.answer.trim()&&input.answer.length<=300?
            {text:input.answer.trim()}:undefined
        if(!reply)return retry()
        editing={state:prior.editor,reply}
        input={}
      }else input=expandAnswer(prior,input)
      if(!input)return retry()
      if(prior.selection){
        if(!input.id||Object.keys(input).length!==1)return block('context_changed','请只提交本次选择的订阅编号。')
        const rows=(await call('subscription list')).filter(r=>!prior.input.subscription_name||r.name===prior.input.subscription_name)
        if(selectionKey(rows)!==prior.selection)return block('context_changed','订阅候选或绑定已变化，请重新查询。')
      }
      if(((intent==='workflow.run'||intent.startsWith('policy.')&&intent!=='policy.templates')||hasForm(intent))&&Object.keys(input).some(
        k=>k!==prior.field&&!Object.hasOwn(prior.input,k)))
        return block('context_changed','只补充上一步要求的字段，切换步骤或条件请重新预览。')
      const changed=Object.keys(input).filter(k=>k!==prior.field && Object.hasOwn(prior.input,k) &&
        digest(prior.input[k])!==digest(input[k]))
      if(changed.length)return block('context_changed','补充信息不得覆盖其他参数，请重新预览。')
      input={...prior.input,...input}
      if(['id','subscription_id'].includes(prior.field)&&input[prior.field])delete input.subscription_name
      if(prior.draft&&!store.takeDraft(id))return block('expired','草稿已被处理。')
      questions.delete(id)
    }
    if(intent==='workflow.resume'){
      if(tool!=='plan'||!resumeInput.safeParse(input).success)
        return block('invalid_request','恢复草稿只传原 task_id。')
      const task=input.task_id
      restored=await restoreDraft(store,task,origin,call,block)
      if(restored.status)return restored
      if(restored.phase!=='continuation'&&!store.takeDraft(task))
        return block('expired','草稿已被处理。')
      questions.delete(task)
      plans.delete(task)
      intent=restored.intent
      input=restored.input
      questionGuard=restored.guard
      editing=restored.editing
    }
    if(tool==='plan'&&intent==='policy.apply'&&input.groups===undefined)intent='policy.wizard'
    const entry=catalog.get(intent)
    if(!entry||!(entry.tool===tool||tool==='diagnose'&&diagnosticAlias(intent,entry)))
      return block('wrong_intent','请按 discover 列表选择对应工具和意图。')
    let ledger
    const question=result=>issueQuestion(tool,intent,input,origin,ledger?{...result,ledger}:result,item,meta?.short||restored?.intent==='policy.batch'?0:undefined)
    if(hasForm(intent)&&(input.values===undefined||questionGuard)&&auth.admin&&!auth.v1&&!auth.migration_pending&&
      entry.schema.partial().safeParse(input).success){
      if(input.context_id){
        input=targets.resolve('subscription',input,block,entry.schema)
        if(input.status)return input
      }
      const denied=conflict(intent,input)
      if(denied)return block(denied.reason,denied.message,{effect:denied.effect})
      const filled=await fillForm({call,ask,block},intent,input,questionGuard)
      item=filled.item
      if(filled.question)return question(filled.question)
      if(filled.field)return question(filled)
      if(filled.status)return filled
      questionGuard=filled.guard
      form=filled
    }
    if(['subscription.refresh','subscription.edit'].includes(intent)&&auth.admin&&!auth.v1&&!auth.migration_pending&&
      entry.schema.partial().safeParse(input).success){
      if(input.context_id){
        input=targets.resolve('subscription',input,block,entry.schema)
        if(input.status)return input
      }
      const target=await selectSubscription(call,input,ask,block,{includePaused:true})
      if(target.field)return question(target)
      if(target.status)return target
      item=target
      input={...input,id:item.id}
      delete input.subscription_name
    }
    let parsed=entry.schema.safeParse(input)
    // An unknown preset may be repaired by number only after resolving its
    // original subscription and group. Never store the rejected string.
    let repairPreset=false
    if(!parsed.success&&['policy.wizard','policy.compile'].includes(intent)&&input.group&&!input.groups&&
      !input.region_only&&typeof input.preset==='string'&&parsed.error.issues.every(i=>i.path.join('.')==='preset')){
      const {preset,...remaining}=input
      parsed=entry.schema.safeParse(remaining)
      repairPreset=parsed.success
    }
    if(!parsed.success){
      const properties=describe(intent).data.input.properties
      const fields=parsed.error.issues.map(issue=>schemaCorrection(issue,properties).field)
      if(tool!=='diagnose'&&entry.schema.partial().safeParse(input).success){
        const field=fields[0]
        const schema=properties[field]
        return question({status:'needs_input',field,fields,data:{schema},
          message:'请补充 '+field+'，已有目标和参数将保留。勿传密钥或原始地址。'})
      }
      const correction=schemaCorrection(parsed.error.issues[0],properties)
      return {status:'needs_input',correction,message:'请按意图格式补充或更正字段，不要传入密钥或原始地址。',fields,
        data:describe(intent).data,next:next('discover',{intent})}
    }
    input=parsed.data
    if(input.context_id){
      const bound=targets.resolve(contextKind(intent,entry.schema,input),input,block,entry.schema)
      if(bound.status==='blocked')return bound
      input=entry.schema.parse(bound)
    }
    if(auth.migration_pending && !['auth.migrate','server.pair'].includes(intent))
      return block('migration_required','请单独预览 auth.migrate，先核实原服务。')
    const denied=conflict(intent,input)
    if(denied)return block(denied.reason,denied.message,{effect:denied.effect})
    if(intent==='source.diagnose'||intent==='workflow.run'||intent.startsWith('policy.')&&intent!=='policy.templates'){
      if(!auth.admin||auth.v1)return block('admin_required','请先核对当前管理员连接。')
      if(input.anchor){
        const invalid=checkFollow(origin,input)
        if(invalid)return invalid
      }
      if(intent==='workflow.run'){
        const parent=input.anchor?.slice(0,32)
        const previous=parent&&(store.draft(parent)?.ledger??completeSteps(store.get(parent)?.ledger))
        ledger=startSteps(input.steps,previous)
      }
      const target=await selectSubscription(call,input,ask,block)
      if(target.field)return question(target)
      if(target.status==='blocked')return {...target,ledger}
      item=target
      if(input.anchor){
        const expected=store.draft(input.anchor.slice(0,32))?.target
        if(expected&&expected!==targetKey(item))return block('context_changed','订阅或绑定已变化，请重新核实。')
      }
      delete input.subscription_name
      input=entry.schema.parse({...input,id:item.id})
    }
    const write=tool==='plan'||tool==='recover'
    const review=meta?.previewOnly||meta?.askFirst&&!intent.startsWith('server.')&&!intent.startsWith('router.')&&
      !(intent==='workflow.run'&&stepName(input.steps[0])==='server.upgrade')
    const baseScope=editing?digest([origin,intent,input,questionGuard,editing]):questionGuard?digest([origin,intent,input,questionGuard]):digest([origin,intent,input])
    const scope=review?digest([baseScope,meta.previewOnly?'preview':'ask']):baseScope
    let installed
    if(write){
      if(!resume&&(intent.startsWith('server.')||intent==='workflow.run')){
        const previous=store.list().find(row=>row.origin===origin&&row.status==='running'&&
          row.job?.intent===intent&&digest([origin,intent,row.job.input])===scope)
        if(previous&&clock()-previous.heartbeat<=60000)return withReport(previous,running(previous))
      }
      // Re-evaluate a download failure before reusing a cached refresh preview.
      const conditional=intent==='workflow.run'&&input.steps[1]?.when==='failure'
      const cached=!resume&&!restored&&!conditional&&!input.region_only&&!questionGuard&&existing(scope)
      if(cached)return cached
      const local=await manager('discover',{environment:true,local_only:true},signal)
      installed=local.data?.installed
      if(local.status!=='done'||local.data.restart_required)return block('restart_required','请检查本机插件并重启 Agent。')
    }
    const ctx={auth,call,service,run,block,ask,done,stage,origin,item,signal,questionGuard,editing,
      checkInteraction:async test=>{
        const info=interactionStatus(client)
        if(!test)return done(info,'已检查客户端声明和桌面工具，未测试弹窗。')
        if(!authorize)return block('client_required','缺少交互客户端。')
        const accepted=await authorize('Viawisp 弹窗自检。选择同意仅验证本次窗口，不会执行任何变更或授权其他计划。',signal)
        return accepted?done({...info,display_verified:true},'已收到弹窗测试回复，未授权业务操作。'):
          block('declined','测试已取消或超时，未验证弹窗。')
      },
      privateInput:meta?.previewOnly?async()=>block('preview_only','仅预览时不会收集或暂存链接。新机场需在正式追加时私密输入。'):privateWindow?async()=>{
        const reply=await run(['source','window'],{data:{origin:auth.url}},signal)
        const data=reply.structuredContent?.result
        if(data?.cancelled)return block('cancelled','已取消私密输入，未追加机场。')
        if(reply.isError||!key.safeParse(data?.handle).success)
          return block('private_input_unavailable','未取得导入编号，请核对桌面窗口、链接及服务连接。')
        return data.handle
      }:undefined,
      detail:id=>views.read({done,block,origin},id),
      query:async (task,requestSignal=signal)=>normalized(await manager('status',{task},requestSignal)),
      environment:async()=>normalized(await manager('discover',{environment:true},signal)),
      latest:({scope,upgrade})=>{
        const row=store.list().filter(r=>r.origin===origin&&
          (scope==='all'||r.intent.startsWith(scope+'.')||scope==='server'&&r.intent==='workflow.run'&&r.stage)&&
          (!upgrade||r.intent.endsWith('.upgrade')||r.intent==='workflow.run'&&r.stage))
          .sort((a,b)=>b.at-a.at)[0]
        if(!row)return done({found:false},'本机最近 24 小时没有该范围的执行记录。')
        return {...done({found:true,task:row.intent,at:row.at},'已找到最近一次执行，请按原编号核实结果。'),
          next:poll(row.workflow_id)}
      },
      readRouter:async(name,data)=>{
        if(name==='diagnose'&&(data.check_service||data.trace_service||data.verify_subscription)&&!data.connection_id&&!data.ssh&&!data.router_id){
          const index=normalized(await router('discover',{local_only:true},signal,notify))
          if(index.status!=='succeeded')return index
          if(index.data.service!==auth.url)return block('context_changed','本机关联不属于当前服务。')
          const rows=index.data.connections
          if(!rows?.length)return block('link_required','本机没有可用管理关联，请在可连接软路由的设备复查。')
          if(rows.length!==1)return ask('connection_id','请选择要检查的本机关联。',rows)
          data={...data,connection_id:rows[0].connection_id}
        }
        return normalized(await router(name,data,signal,notify))
      },
      manage:async task=>{
        const value=await manager(tool,{task},signal,notify)
        if(value.status!=='ready')return normalized(value)
        const {revision}=value.next.arguments
        return {...stage(value.next.message,value.data,async(s,n)=>normalized(
          await manager('execute',{revision,confirm:true},s,n))),receipt:manager.receipt(revision)}
      },
      router:async(goal,params)=>{
        // Resolve only typed choices returned for this operation. A cloud
        // registration never grants local administration of an SSH target.
        let desired
        if(goal==='collection'&&(!params.mode||!params.seconds)){
          const state=await router('status',{view:'collection',router_id:params.router_id},signal,notify)
          if(state.status!=='done')return normalized(state)
          desired=state.data.collection?.desired
          if(!desired||!state.data.router_id)return block('unverified','未能核对现有采集设置。')
          params={...params,router_id:state.data.router_id,mode:params.mode??desired.mode,seconds:params.seconds??desired.seconds}
        }
        let value=await router(tool,{goal,...params},signal,notify)
        if(value.status==='input'&&['choose_connection','choose_router'].includes(value.reason)){
          const {field,choices}=value.next
          const rows=choices.filter(r=>r.state!=='revoked')
          if(rows.length===1&&['connection_id','router_id'].includes(field)&&!params[field]&&rows[0][field])
            value=await router(tool,{goal,...params,[field]:rows[0][field]},signal,notify)
        }
        if(value.status!=='ready')return normalized(value)
        if(desired&&digest(value.data.collection?.desired??null)!==digest(desired))
          return block('context_changed','采集设置已改变，请重新预览。')
        const args=value.next.arguments
        if(args.goal!==goal||!args.revision)throw Error('unverified')
        const resolved=Object.fromEntries(['connection_id','router_id','mode','seconds','video_probe','download_probe','report_choices']
          .filter(k=>args[k]!==undefined).map(k=>[k,args[k]]))
        const step=stage(value.next.message,{...value.data,resolved},async(s,n)=>normalized(
          await router('execute',{...args,confirm:true},s,n)))
        // The router revision covers the prior binary, target artifact, owner and marker.
        if(['upgrade','connectivity','restore_connectivity','refresh'].includes(goal))step.guard=digest([args.revision,installed?.router])
        return step
      }}
    const {forbid,...params}=input
    const result=await entry.handler(ctx,intent==='workflow.run'?input:params)
    if(repairPreset&&result.field==='preset'){
      result.reason='unknown_preset'
      result.answers=result.choices.map(option=>option.preset)
    }
    if(ledger){
      if(result.data?.sequence)markSteps(ledger,result.data.sequence,result.data.skipped)
      result.ledger=ledger
    }
    if(!result.apply){
      result.intent=intent
      if(result.field==='domain'&&intent.startsWith('router.')){
        result.next=next('plan',{intent:'server.connect',input:{}})
        return result
      }
      if(result.status==='recoverable'&&result.data?.can_undo&&result.data.receipt)
        result.next=next('recover',{intent:'undo',input:{id:result.data.receipt}})
      if(result.status==='running'&&['receipt','job'].includes(intent))result.next=next('status',{intent,input})
      if(result.reason==='link_required'&&tool!=='diagnose'||result.field==='ssh'&&intent.startsWith('router.')&&
        !['router.setup','router.link','router.diagnose'].includes(intent)){
        result.next=next('plan',{intent:'router.link',input:{}})
        return result
      }
      if(result.field && tool==='diagnose')result.next=next('diagnose',{intent,input})
      if(result.field&&(tool!=='diagnose'||intent==='policy.compile'||intent==='policy.batch.compile'))return question(result)
      if(intent==='workflow.run'&&result.status==='succeeded'){
        if(meta?.previewOnly){
          delete result.next
          result.preview_only=true
          result.message+=' 仅预览，不继续后续变更。'
          return result
        }
        const child=input.anchor&&nonce()
        if(child&&!store.advance(input.anchor,child))
          return block('transition_used','此步骤已处理，请查询原任务。')
        if(result.next?.arguments.intent==='workflow.run')
          result.next.arguments=bindFollow(result.next.arguments,origin,undefined,item,completeSteps(ledger))
        // Retain the checked outcome, not the response or any downloaded data.
        // Polling the parent after a restart can now find a read-only final step.
        if(child){
          store.start({workflow_id:child,intent,origin,at:clock(),status:'succeeded',subject:item.id,
            ledger,follow:result.next?.arguments})
          result.workflow_id=child
        }
      }
      const recorded=targets.record(result,origin,auth,contextKind(intent,entry.schema,input),input)
      return tool==='status'||tool==='diagnose'?views.present(recorded,intent,origin):recorded
    }
    if(!write)throw Error('unverified')
    if(form&&!form.verify(result.data.preview))
      return block('context_changed','服务预览与补全的目标或原绑定不一致，请重新核对。')
    const indirect=conflict(result.data.action??intent,input,result.data.preview)
    if(indirect)return block(indirect.reason,indirect.message,{effect:indirect.effect})
    if(forbid)result.data.forbid=forbid
    if(digestAuth(await call('auth status'))!==origin)return block('context_changed','当前实例已变化，请重新预览。')
    const persistent=Boolean(result.background||['server.site','server.pair','router.upgrade','router.connectivity','router.restore_connectivity'].includes(intent)||intent==='router.refresh'&&result.data.alignment===true)
    const cached=!resume&&!restored&&existing(scope)
    if(cached)return cached
    if(persistent&&!resume){
      const saved=store.pending().find(p=>p.origin===origin&&p.intent===intent&&
        p.binding===serverBinding(p.workflow_id,scope,result,p.expires,p.terminal,installed))
      if(saved)resume={...saved,id:saved.workflow_id,reuse:true}
    }
    const workflow_id=resume?.id??nonce()
    const report=reportPlan(intent,result.data)
    const terminal=resume?.terminal??false
    const risk=terminal||meta?.askFirst||requiresApproval(report.manifest.action,result.data.preview,input)?'high':'standard'
    const expires=resume?.expires??Math.min(clock()+300000,(result.data.expires??Infinity)*1000)
    let prompt=(risk==='high'?'高风险操作':'常规变更')+' · '+summary(intent,result.confirmInput??input,result)
    const binding=persistent?serverBinding(workflow_id,scope,result,expires,terminal,installed):
      digest([workflow_id,scope,result.data,expires])
    if(persistent&&result.data.expires)result.data.expires=Math.floor(expires/1000)
    const view={status:'needs_confirmation',intent,workflow_id,expires:Math.floor(expires/1000),
      message:result.message,data:result.data,next:next('execute',{workflow_id,confirm:true})}
    if(ledger)view.ledger=ledger
    view.risk=risk
    if(form)view.completion=form.completion
    view.diff=reportResult(report,view)
    const details=view.diff.description
    if(batchMode(intent)&&prompt.length>1596)
      return block('approval_too_long','变更内容超出授权界面的显示限制。请减少分组或域名后重新预览，未执行。')
    if(details&&prompt.length+details.length<1596)prompt+=' · '+details
    if(meta?.previewOnly){
      delete view.next
      view.preview_only=true
      view.message='仅预览，未执行。需要执行时请重新发起操作。'
      return view
    }
    if(risk==='high'){
      view.approval={message:'执行时通过客户端或系统对话框确认本次变更。'}
    }else{
      view.message=result.message+' 用户已明确要求执行时，按 next 继续。'
    }
    const kind=contextKind(intent,entry.schema,input)
    const target={id:result.data.preview?.id??input.id,router_id:result.data.resolved?.router_id??input.router_id,
      connection_id:result.data.resolved?.connection_id??input.connection_id}
    const plan={...result,persistent,scope,origin,intent,terminal,prompt,binding,expires,public:view,report,kind,target,anchor:input.anchor}
    plan.limits=structuredClone({id:target.id,forbid:input.forbid,steps:input.steps})
    plan.guardDigest=digest([plan.data,risk,plan.continuation])
    if(resume&&!resume.reuse)return plan
    if(persistent&&!resume)store.savePlan(workflow_id,{origin,intent,input,expires,terminal,binding})
    const draftInput=intent==='workflow.run'&&result.data.action==='source.detach'?
      {...input,source_id:result.data.preview.source_id}:input
    if(!persistent&&!meta?.askFirst&&rememberDraft(store,workflow_id,origin,intent,draftInput,'preview',item,result.questionGuard??questionGuard,
      undefined,undefined,editing?.state)){
      plan.draft=true
      view.resumable=true
    }
    save(plans,workflow_id,plan)
    return pendingView(plan)
  }
  const handle=async (tool,args,signal,notify,meta)=>{
    const parsed=schemas[tool].safeParse(args)
    const pendingQuestion=questions.get(args?.workflow_id)
    if(pendingQuestion?.review)meta={...meta,...pendingQuestion.review}
    if(parsed.success&&tool==='discover'&&parsed.data.request&&!meta?.short&&previewRequest(maskLabels(parsed.data.request).text))
      meta={...meta,previewOnly:true}
    // A one-way constraint on a typed step, stripped before manager validation.
    if(parsed.success&&['plan','recover'].includes(tool)&&(parsed.data.intent||parsed.data.workflow_id)&&
      parsed.data.input?.preview_only===true){
      meta={...meta,previewOnly:true}
      delete parsed.data.input.preview_only
    }
    let result
    try{
      if(parsed.success&&tool==='plan'&&parsed.data.input!==undefined&&!parsed.data.intent&&!parsed.data.workflow_id){
        result=await dialog(parsed.data.input,signal,notify,meta?.thread)
        if(result.protocol===2)return result
      }else result=parsed.success&&typeof parsed.data.input!=='string'?await dispatch(tool,parsed.data,signal,notify,undefined,meta):block('invalid_request','参数不符合此工具的输入格式。')
    }catch(error){result=errorResult(error)}
    const name=parsed.success&&catalog.has(parsed.data.intent)?parsed.data.intent:undefined
    if(tool!=='discover')result=await assessFailure(result,{manager,tool,signal})
    if(meta?.previewOnly&&!meta.short&&['viawisp_plan','viawisp_recover'].includes(result.next?.tool)&&
      result.next.arguments.intent)
      result.next.arguments.input={...result.next.arguments.input,preview_only:true}
    if(questions.has(result.workflow_id)&&(meta?.previewOnly||meta?.askFirst)){
      const question=questions.get(result.workflow_id)
      question.review={previewOnly:meta.previewOnly,askFirst:meta.askFirst}
      // The portable draft schema does not encode review-only authority.
      if(question.draft){
        store.takeDraft(result.workflow_id)
        question.draft=false
        delete result.resumable
        if(result.data?.draft)result.data.draft='session_only'
      }
    }
    const state=result.preview_only?{state:'review',terminal:true}:transition(result)
    const response=withCorrection(presentProgress({protocol:2,...result,transition:state,summary:summarize(result,tool,name),
      ...(result.workflow_id&&{execution_state:executionState(result)})}))
    if(result.preview_only)Object.assign(response.summary,{outcome:'仅预览',next_step:result.message})
    if(name==='workflow.resume'&&result.intent==='policy.batch'&&questions.has(result.workflow_id))
      return shortView(response,result.form.answer)
    if((tool==='execute'||tool==='status')&&args?.workflow_id)dialog.observe(args.workflow_id,response)
    return response
  }
  const wizard=simpleWizard(questions,plans,handle,block,clock)
  const dialog=conversation({questions,plans,wizard,handle,block,clock})

  handle.runJob=async id=>{
    const row=store.get(id)
    if(!row?.job||row.status!=='running'||row.stage!=='queued'||row.intent!==row.job.intent||row.origin!==row.job.origin)return
    store.claim(id)
    const progress=reportProgress(row,store,clock)
    const beat=setInterval(()=>progress(),10000)
    let started=false
    try{
      progress('viawisp:checking')
      const signal=AbortSignal.timeout(3600000)
      if(clock()-row.at>60000||row.at>=row.job.expires)throw Error('expired')
      const plan=await rebuild(id,row.job,signal)
      if(!plan.background||plan.origin!==row.origin||digest(plan.check??null)!==digest(row.check??null))throw Error('plan_changed')
      started=true
      const result=await plan.apply(signal,progress)
      if(result.status==='succeeded'&&plan.continuation)row.follow=bindFollow(plan.continuation,row.origin,id)
      if(result.data?.result?.backup)row.backup=result.data.result.backup
      row.verification=result.data?.verification
      row.status=result.status
      row.reason=result.reason
      if(result.status==='blocked'&&!['checking','queued'].includes(row.stage))row.status='recoverable'
    }catch{
      row.status=started?'recoverable':'blocked'
      row.reason=started?'interrupted':'plan_changed'
    }finally{
      clearInterval(beat)
      delete row.job
      if(row.status==='succeeded'||row.status==='blocked')delete row.check
      store.finish(row)
    }
  }
  return handle
}
function digestAuth(auth){return digest([auth.url,auth.admin,auth.v1,auth.migration_pending])}

export function registerWorkflows(server,run,services){
  let dispatch
  for(const [name,[,description]] of Object.entries(tools)){
    server.registerTool('viawisp_'+name,{description,inputSchema:schemas[name],outputSchema,
      annotations:{readOnlyHint:name!=='execute',destructiveHint:name==='execute'}},
    async(args,{signal,_meta,sendNotification})=>{
      if(!dispatch){
        const authorize=interactiveApproval(server.server)
        dispatch=workflows({run,services,client:server.server,authorize,launch:launchJob})
      }
      let progress=0
      const notify=message=>_meta?.progressToken===undefined?undefined:sendNotification({
        method:'notifications/progress',params:{progressToken:_meta.progressToken,progress:++progress,message}}).catch(()=>{})
      const result=await dispatch(name,args,signal,notify,{thread:_meta?.['viawisp/thread']})
      return {structuredContent:{result},content:[{type:'text',text:JSON.stringify(result)}],isError:['blocked','failed'].includes(result.status)}
    })
  }
}
