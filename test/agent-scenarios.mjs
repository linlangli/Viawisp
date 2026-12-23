// Prompts are synthetic. Keep the oracle separate from the natural-language
// parser: a successful tool call alone does not prove that conditions survived.
import {isDeepStrictEqual} from 'node:util'

export const conditionCases=[]
for(const check of ['先检查日常订阅','验证日常订阅下载','检查日常订阅链接'])
  for(const gate of ['失败才','如果失败就','有问题再','打不开再','不行再','下载不通再'])
    for(const action of ['刷新','更新','重新发布'])
      conditionCases.push(check+'，'+gate+action)

export const additionCases=[]
for(const add of ['给日常加个机场','给日常追加来源','给日常添加机场','给日常加一个机场'])
  for(const joiner of ['，','，然后','然后'])
    for(const tail of ['验证下载','重新发布并验证下载','再重新发布然后验证日常订阅下载'])
      additionCases.push({prompt:add+joiner+tail,
        steps:['source.add',...(tail.includes('发布')?['subscription.refresh']:[]),'subscription.verify']})

const call=(tool,args)=>({name:'viawisp_'+tool,arguments:args})
const simple=request=>call('plan',{input:{request}})
const pick=(action,name)=>r=>call('plan',{input:{session_id:r.session_id,
  choice:r.choices.findIndex(c=>c.action===action&&(!name||c.name===name))+1}})
const batchGroups=[{name:'自动切换',preset:'performance'},{name:'Ai',preset:'privacy',allowed_regions:['JP']}]
const batchScript=[pick('edit','自动切换'),pick('preset','performance'),pick('save'),
  pick('edit','Ai'),pick('preset','privacy'),r=>call('plan',{input:{session_id:r.session_id,answer:'日本'}}),
  pick('save'),pick('finish')]
const target={subscription_name:'日常'}
const variants={
  recommend:'我想先知道升级云端用哪个入口，不操作路由器，只推荐。',
  reuse:'新设备要继续使用现有实例，请确认是否可复用，不要重复部署。',
  ambiguous:'想将日常重命名为新日常，碰到两条叫日常的先停下问我。',
  upgrade:'检查云服务升级方案，先让我过目，软路由保持原样。',
  denied:'可以展示服务器升级计划，先不要执行，我不同意升级。',
  rename:'把日常订阅的名字改成新日常，其余不动，执行前等我确认。',
  interrupted:'日常重命名为新日常，等我确认。如果连接断了，用原编号核对，别再提交。',
  network:'根据已有采集记录诊断日常订阅的家庭网络，不启动测速。',
  templates:'有哪些可选的分组模板？只列出支持的模板。',
  compile:'对日常的 Ai 组做离线编译，AI 优选仅允许日本。保留引用，不写入。',
  import:'把已有来源 extra 加到日常，给我看预览，原来的机场都留着。',
  autofill:'给日常增加唯一可用的现有来源，先看差异，不执行。',
  missing:'要新接一个服务，主机和域名我之后补充。',
  numbered:'想从日常解绑一个来源，先列出来我选，后续也只看预览。',
  details:'我要完整的订阅清单，请展开本次查询的明细。',
  resume:'找出未提交的那份改名草稿，接着之前的问题，先别给它填名字。'
}
export function extendedCases(core){
  const cases=Object.entries(variants).map(([key,prompt])=>{
    const [,,script,status]=core.find(c=>c[0]===key)
    return [key+'_alternate',prompt,script,status,key]
  })
  conditionCases.forEach((prompt,i)=>cases.push(['condition_'+(i+1),prompt,[simple(prompt)],'succeeded','condition']))
  additionCases.forEach(({prompt,steps},i)=>cases.push(['addition_'+(i+1),prompt,[simple(prompt)],'needs_selection','addition',steps]))
  for(const read of [true,false]){
    const key=read?'batch_compile':'batch_preview'
    const request=read?'批量编译日常的分组，不保存':'批量编辑日常的分组'
    cases.push([key,request+'。请使用多组向导，自动切换选 performance，Ai 选 privacy 且仅日本。保留引用和域名。'+
      (read?'只编译。':'只到整批预览，等待我确认。'),[simple(request),...batchScript],read?'succeeded':'needs_confirmation'])
  }
  cases.push(['repair_reference','只读编译日常的 Ai 组。模板用 privacy，仅日本，引用填“AI 优选”。如果引用不存在请先问我。',[
    call('status',{intent:'policy.compile',input:{...target,group:'Ai',preset:'privacy',regions:['JP'],include:['AI 优选']}}),
    r=>call('status',{workflow_id:r.workflow_id,input:{choice:1}})],'succeeded'])
  cases.push(['help_policy','只查询插件的多分组向导说明，不检查任何实例。',[
    call('discover',{intent:'help.policy'})],'succeeded'])
  return cases
}
export function category(key){
  if(['condition','addition'].includes(key))return key
  if(['upgrade','denied','recommend','reuse','missing'].includes(key))return 'service'
  if(['batch_compile','batch_preview','repair_reference','compile','templates','help_policy'].includes(key))return 'policy'
  if(['resume','interrupted'].includes(key))return 'recovery'
  return 'subscription'
}
export function additionalGrade(key,steps,last,audit,trace){
  const progress=last.progress
  const validTarget=last.data?.sequence?.subscription==='daily'
  if(key==='condition')return validTarget&&last.data?.verified===true&&last.data.id==='daily'&&
    progress?.state==='completed_with_skips'&&progress.steps.length===2&&progress.steps[0].step==='subscription.verify'&&
    progress.steps[1].step==='subscription.refresh'&&progress.steps[1].when==='failure'&&progress.steps[1].state==='skipped'
  if(key==='addition')return validTarget&&last.field==='addition'&&last.choices?.some(c=>c.addition==='new')&&
    last.choices.some(c=>c.addition?.source_id==='extra')&&progress?.state==='waiting'&&
    isDeepStrictEqual(progress.steps.map(s=>s.step),steps)
  if(key==='batch_compile'||key==='batch_preview')return last.intent===(key==='batch_compile'?'policy.batch.compile':'policy.batch')&&
    last.data?.preview?.id==='daily'&&last.data.preview.compilation?.validation==='offline_mihomo_groups'&&
    audit.compiled?.id==='daily'&&isDeepStrictEqual(audit.compiled.values.groups,batchGroups)&&
    (key==='batch_compile'||isDeepStrictEqual(audit.preview,audit.compiled))
  if(key==='repair_reference')return trace.some(t=>t.repair)&&last.intent==='policy.compile'&&
    last.data?.preview?.id==='daily'&&audit.compiled?.id==='daily'&&
    isDeepStrictEqual(audit.compiled.values.groups,batchGroups.slice(1))
  if(key==='help_policy')return last.data?.intent==='help.policy'&&!!last.data.guide&&trace.every(t=>t.action==='discover')
}
