import test from 'node:test'
import {issued} from './admission-fixture.mjs'
import {conditionCases,additionCases} from './agent-scenarios.mjs'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {workflows} from '../agent/workflow.mjs'
import {journal} from '../agent/workflow-state.mjs'
import {management} from '../agent/management.mjs'
import {reportPlan,reportResult} from '../agent/workflow-diff.mjs'

function setup(t){
  const home=mkdtempSync(join(tmpdir(),'viawisp-business-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const sources=[{id:'ok',name:'保留'},{id:'offline',name:'失效'},{id:'cache',name:'可用缓存'}]
  const profile={id:'p',name:'私有策略',sources:sources.map(s=>s.id),groups:[{name:'自动切换',type:'url-test',source:'all'}]}
  const samples=sources.map(({name},i)=>({name,state:['online','missing','cache'][i],missing_runs:i===1?2:0,candidates:i===1?0:2,passed:i===0?2:0}))
  const item={updated_at:new Date().toISOString(),id:'daily',name:'日常',pid:'p',summary:{sources:samples}}
  const s={home,sources,profile,profiles:[profile],samples,item,now:Date.now(),subscriptions:[item,{id:'spare',name:'备用',pid:'q'}],
    auth:{url:'https://example.test',admin:true},writes:[],approvals:[],receipts:new Map(),routerCalls:[],compiled:[],previews:[]}
  const reply=result=>({structuredContent:{result}})
  let index=0
  const run=async(cmd,{data})=>{
    const op=cmd.join(' ')
    switch(op){
      case 'source window':return reply({handle:'b'.repeat(32)})
      case 'auth status':return reply(s.auth)
      case 'capability catalog':return reply({capabilities:[],scenes:[]})
      case 'doctor':return reply({api:2,task_protocol:1,source_workflows:1,source_preflight:s.legacy?0:1,policy_templates:1})
      case 'subscription list':return reply(s.subscriptions)
      case 'source list':return reply(sources)
      case 'profile list':return reply(s.profiles)
      case 'subscription verify daily':
      case 'subscription verify spare':
        if(s.unknown)throw Error('offline')
        if(s.bad)return reply({verified:false,id:cmd[2],reason:'invalid_content'})
        if(data.expected_edition)s.downloads=(s.downloads??0)+1
        return reply({verified:true,id:cmd[2],nodes:8,groups:2,rules:4,
          edition_match:!s.staleDownload&&data.expected_edition==='9'.repeat(64)})
      case 'server policy_compile':
      case 'server task_plan':{
        const requests=op==='server policy_compile'?s.compiled:s.previews
        requests.push(structuredClone(data.body))
        const {action,id,values}=data.body
        const preview={action,id,affected:[id],before:structuredClone(profile),after:structuredClone(profile),refresh:true,reversible:true}
        if(action==='subscription.bind'){
          preview.before={pid:item.pid}
          preview.after=values
        }
        if(action==='source.detach'||action==='source.add'){
          preview.preflight=true
          preview.source_id=values.source_id
          preview.importing=!!values.handle
          preview.source_name=s.drift?'已更名':values.name??sources.find(r=>r.id===values.source_id).name
          preview.after.sources=action==='source.add'?[...profile.sources,values.source_id]:profile.sources.filter(k=>k!==values.source_id)
        }
        if(action==='policy.apply'){
          if(s.removesRouter)preview.router_enrollments_removed=['router']
          const [{name}]=values.groups
          preview.compilation={validation:'offline_mihomo_groups',live_nodes_checked:false,
            bindings:values.groups.map(({name,preset})=>({name,preset})),changes:profile.groups.some(g=>g.name===name&&g.source==='ai'&&g.type==='fallback'&&values.groups[0].preset==='privacy')?[]:[{name,before:profile.groups[0],after:{type:'fallback',source:'ai'}}]}
          preview.changed=['groups']
          if(op==='server policy_compile')return reply({preview})
          if(s.drift)preview.clone='new'
        }
        if(action==='subscription.edit')Object.assign(preview,{before:{name:'日常'},after:values,refresh:false})
        return reply({preview,ticket:'9999999999.'+String(++index).padStart(32,'0')+'.'+'c'.repeat(64),expires:9999999999})
      }
      case 'server task_execute':{
        const {ticket,change}=data.body
        const receipt=ticket.split('.')[1]
        s.writes.push(change)
        if(s.simulate){
          if(change.action==='source.add'){
            const {source_id:id,name}=change.values
            sources.push({id,name})
            profile.sources.push(id)
            samples.push({name,state:'online',passed:2,candidates:2})
          }
          if(change.action==='source.detach')profile.sources=profile.sources.filter(k=>k!==change.values.source_id)
          if(change.action==='subscription.edit')item.name=change.values.name
        }
        s.receipts.set(receipt,{receipt,action:change.action,state:'done',job:'test',can_undo:true,
          ...(change.action==='source.add'&&{...issued(change.values.source_id),...s.admission}),
          passed:8,subscription:s.wrong?'spare':change.id})
        if(s.lost)throw Error('lost')
        return reply({receipt})
      }
      default:
        if(cmd[1]==='receipt')return reply(s.receipts.get(cmd[2]))
        throw Error(op)
    }
  }
  const clock=()=>s.now
  s.start=()=>{
    const manager=management({run,services:new Map(),mode:'workflow',clock,
      versions:()=>({server:'test',router:{}}),dependencies:()=>({})})
    const router=async (op,data)=>{
      s.routerCalls.push(data)
      return {status:'done',data:{service:s.auth.url,...data},next:{message:'已核验'}}
    }
    s.flow=workflows({run,clock,manager,router,privateWindow:s.simulate,services:new Map(),store:journal(home,clock),scheduleCheck:fn=>{s.scheduled=fn},
      authorize:s.terminal?undefined:async prompt=>{if(s.unavailable)throw Error("approval_unavailable");s.approvals.push(prompt);return !s.deny}})
  }
  s.start()
  s.next=(r,input)=>s.flow(r.next.tool.slice(8),{...r.next.arguments,...(input&&{input})})
  s.plan=(intent,input)=>s.flow('plan',{intent,input})
  s.read=(intent,input)=>s.flow('status',{intent,input})
  s.guide=request=>s.flow('discover',{request})
  return s
}

test('recommend a bounded sequence in request order, keep exclusions and check each write',async t=>{
  const s=setup(t)
  const r=await s.guide('升级服务端，然后验证日常订阅下载，软路由暂时不要升级')
  assert.deepEqual(r.next.arguments,{intent:'workflow.run',input:{id:'daily',steps:['server.upgrade','subscription.verify']}})
  assert.equal((await s.guide('只检查日常订阅下载，不要清理失效机场')).next.arguments.intent,'subscription.verify')
  assert.equal((await s.guide('验证日常订阅下载，别清理失效机场，不重新发布')).next.arguments.intent,'subscription.verify')
  assert.equal((await s.guide('请用向导配置日常订阅的分组')).next.arguments.intent,'policy.wizard')
  const guide=await s.guide('清理日常订阅里失效的机场，然后重新发布并验证下载')
  assert.deepEqual(guide.next.arguments.input.steps,['source.cleanup','subscription.refresh','subscription.verify'])
  const p=await s.next(guide)
  assert.equal(p.status,'needs_confirmation',p.message)
  assert.equal(p.data.sequence.merged,true)
  assert.deepEqual(p.data.preview.after.sources,['ok','cache'])
  assert.deepEqual(p.diff.changes,[{field:'sources',before:3,after:2}])
  assert.equal(p.diff.impact.republish,true)
  assert.equal(s.writes.length,0)
  const done=await s.next(p)
  assert.equal(done.diff.phase,'verified')
  assert.equal(done.diff.verification.passed,8)
  assert.equal(done.diff.recovery.intent,'undo')
  assert.match(p.message,/可能是临时故障/)
  assert.equal(done.next.arguments.input.id,'daily')
  assert.deepEqual(done.next.arguments.input.steps,['subscription.verify'])
  s.start()
  const polled=await s.flow('status',{workflow_id:p.workflow_id})
  assert.deepEqual(polled.next,done.next)
  assert.equal(polled.diff.abbreviated,true)
  assert.equal((await s.next(polled)).data.verified,true)
  assert.deepEqual(s.writes.map(x=>x.action),['source.detach'])
  assert.equal(s.approvals.length,0)
})

test('cleanup only chooses an unambiguous missing source and protects the last online source',async t=>{
  const s=setup(t)
  const go=extra=>s.plan('workflow.run',{id:'daily',steps:['source.cleanup'],...extra})
  assert.equal((await go({source_id:'cache'})).reason,'source_changed')
  s.samples[1].state='cache'
  assert.equal((await go()).data.skipped,true)
  s.samples[1].state='missing'
  s.samples[0].state='cache'
  assert.equal((await go()).reason,'last_source')
  s.samples[0].state='online'
  s.samples.push(s.samples[1])
  assert.equal((await go()).reason,'sources_unknown')
  s.samples.pop()
  Object.assign(s.samples[2],{state:'missing',candidates:0,missing_runs:2})
  const pick=await go()
  assert.equal(pick.field,'source_id')
  assert.equal(pick.choices.length,2)
  s.samples[2].state='cache'
  assert.equal((await s.next(pick,{source_id:'cache'})).reason,'source_changed')
  const preview=await go()
  assert.equal(preview.status,'needs_confirmation')
  Object.assign(s.samples[1],{state:'online',candidates:3})
  const changed=await s.next(preview)
  assert.equal(changed.reason,'context_changed')
  assert.equal(changed.diff.phase,'unverified')
  assert.equal(s.writes.length,0)
})

test('failed verification, ambiguous selection, altered anchor and mismatched receipts stop a sequence',async t=>{
  const s=setup(t)
  const a=await s.plan('workflow.run',{steps:['subscription.verify','subscription.refresh','subscription.verify']})
  assert.equal(a.field,'id')
  const b=await s.next(a,{id:'daily'})
  assert.equal(b.data.verified,true)
  const input=b.next.arguments.input
  assert.equal((await s.plan('workflow.run',{...input,id:'spare'})).reason,'context_changed')
  s.auth.url='https://other.test'
  assert.equal((await s.next(b)).reason,'context_changed')
  s.auth.url='https://example.test'
  s.bad=true
  const failure=await s.plan('workflow.run',{id:'daily',steps:['subscription.verify','source.cleanup']})
  assert.equal(failure.reason,'download_unverified')
  assert.notEqual(failure.next?.tool,'viawisp_plan')
  s.wrong=true
  const preview=await s.next(b)
  assert.equal(s.writes.length,0)
  const invalid=await s.next(preview)
  assert.equal(invalid.status,'recoverable')
  assert.equal(invalid.diff.phase,'unverified')
  assert.notEqual(invalid.next?.tool,'viawisp_plan')
  assert.equal(s.writes.length,1)
})

test('wizard compiles current groups, scopes choices and resumes a lost publication by receipt',async t=>{
  const s=setup(t)
  const a=await s.plan('policy.wizard',{subscription_name:'日常'})
  assert.deepEqual(a.choices,['自动切换'])
  const b=await s.next(a,{group:'自动切换'})
  assert.deepEqual(b.choices.map(c=>c.preset),['basic','performance','privacy'])
  const c=await s.next(b,{preset:'privacy'})
  assert.equal(c.field,'regions')
  const p=await s.next(c,{regions:['JP']})
  assert.equal(p.status,'needs_confirmation',p.message)
  assert.equal(p.risk,'high')
  assert.equal(p.diff.changes[0].group,'自动切换')
  assert.equal(p.diff.phase,'planned')
  assert.equal(s.writes.length,0)
  s.lost=true
  assert.equal((await s.next(p)).status,'recoverable')
  assert.deepEqual(s.writes[0],{action:'policy.apply',id:'daily',values:{groups:[{name:'自动切换',preset:'privacy',allowed_regions:['JP']}]}})
  s.start()
  const verified=await s.flow('status',{workflow_id:p.workflow_id})
  assert.equal(verified.diff.phase,'verified')
  assert.equal(verified.next.arguments.intent,'subscription.verify')
  assert.equal((await s.next(verified)).data.verified,true)
  assert.equal(s.writes.length,1)
  const dir=join(s.home,'.config/viawisp/workflows')
  for(const f of readdirSync(dir))assert.doesNotMatch(readFileSync(join(dir,f),'utf8'),/日常|私有策略|自动切换|JP/)
})

test('wizard cannot replace implicit groups, override choices or apply after drift',async t=>{
  const s=setup(t)
  const go=params=>s.plan('policy.wizard',{id:'daily',...params})
  assert.equal((await go({group:'新组'})).reason,'unknown_group')
  assert.equal((await go({group:'自动切换',create:true})).reason,'group_exists')
  const a=await go({group:'新组',create:true})
  assert.equal((await s.next(a,{id:'spare',preset:'basic'})).reason,'context_changed')
  const b=await go()
  s.profile.groups[0].type='fallback'
  assert.equal((await s.next(b,{group:'自动切换'})).reason,'context_changed')
  s.drift=true
  assert.equal((await go({group:'自动切换',preset:'performance'})).reason,'context_changed')
  s.profile.groups=[]
  assert.equal((await go()).reason,'explicit_groups_required')
  assert.equal(s.writes.length,0)
})

test('an explicit new group preserves the existing region set and denial stops publication',async t=>{
  const s=setup(t)
  const input={id:'daily',create:true,group:'办公',preset:'privacy',regions:'keep'}
  const preview=await s.plan('policy.wizard',input)
  assert.equal(preview.status,'needs_confirmation',preview.message)
  assert.doesNotMatch(JSON.stringify(preview),/allowed_regions/)
  s.deny=true
  assert.equal((await s.next(preview)).reason,'declined')
  assert.equal((await s.next(preview)).reason,'expired')
  assert.equal(s.writes.length,0)
  assert.equal(s.approvals.length,1)
})

test('skipping cleanup does not swallow a requested refresh, and invalid sequences never reach approval',async t=>{
  const s=setup(t)
  const run=steps=>s.plan('workflow.run',{id:'daily',steps})
  for(const steps of [['subscription.verify','server.upgrade'],['source.cleanup','source.cleanup'],
    ['subscription.refresh','subscription.refresh']])assert.equal((await run(steps)).reason,'invalid_sequence')
  assert.equal((await run(['router.upgrade'])).status,'needs_input')
  s.samples[1].state='cache'
  const skip=await run(['source.cleanup','subscription.refresh','subscription.verify'])
  assert.equal(skip.data.skipped,true)
  assert.equal(skip.data.sequence.merged,false)
  const refresh=await s.next(skip)
  assert.equal(refresh.status,'needs_confirmation')
  assert.equal(refresh.diff.action,'subscription.refresh')
  assert.equal(s.approvals.length,0)
  const done=await s.next(refresh)
  assert.equal((await s.next(done)).data.verified,true)
  assert.deepEqual(s.writes.map(x=>x.action),['subscription.refresh'])
})

test('context follows verified targets only, expires and cannot cross instances or router scopes',async t=>{
  const s=setup(t)
  const a=await s.read('subscription.verify',{id:'daily'})
  const ctx={context_id:a.context.context_id}
  const suggest=await s.guide('重新发布刚才那条订阅')
  assert.deepEqual(suggest.next.arguments.input,ctx)
  assert.equal((await s.next(suggest)).data.preview.id,'daily')
  assert.equal((await s.read('subscription.verify',{...ctx,id:'spare'})).reason,'context_changed')
  const b=await s.read('subscription.verify',{id:'spare'})
  assert.equal((await s.read('subscription.verify',ctx)).reason,'context_expired')
  s.now+=901000
  assert.equal((await s.read('subscription.verify',{context_id:b.context.context_id})).reason,'context_expired')
  const service=await s.read('versions',{scope:'server'})
  assert.equal((await s.guide('升级这台服务器')).next.arguments.input.context_id,service.context.context_id)
  assert.equal((await s.read('versions',{context_id:service.context.context_id})).context.domain,'example.test')
  const cloud=await s.read('router.status',{router_id:'a'.repeat(32),view:'collection'})
  assert.equal((await s.guide('查看这台软路由心跳')).next.arguments.input.context_id,cloud.context.context_id)
  const local=await s.read('router.status',{connection_id:'b'.repeat(24)})
  assert.equal(cloud.context.kind,'cloud')
  assert.equal(local.context.kind,'local')
  assert.equal((await s.read('router.status',{context_id:local.context.context_id})).context.kind,'local')
  assert.equal((await s.guide('查看这台软路由心跳')).next.arguments.intent,'router.discover')
  assert.equal((await s.guide('升级这台软路由')).next.arguments.input.context_id,local.context.context_id)
  assert.equal((await s.plan('router.upgrade',{context_id:cloud.context.context_id})).reason,'context_expired')
  s.auth.url='https://new.test'
  assert.equal((await s.read('versions',{context_id:service.context.context_id})).reason,'context_expired')
  assert.equal((await s.guide('刷新刚才那条订阅')).data.candidates[0].needs_target,true)
  assert.equal(s.writes.length,0)
})

test('diff projects safe fields, distinguishes intention and receipt, and never stores private names',async t=>{
  const s=setup(t)
  const preview=await s.plan('subscription.edit',{id:'daily',values:{name:'新名字'}})
  assert.match(preview.summary.impact,/日常 → 新名字/)
  const done=await s.next(preview)
  assert.deepEqual(done.diff.changes,preview.diff.changes)
  assert.equal(done.context.id,'daily')
  assert.equal(done.diff.verification.receipt_state,'done')
  assert.equal(done.diff.recovery.input.id,done.receipt)
  const sensitive=reportPlan('profile.patch',{preview:{before:{name:'https://private.invalid/key'},
    after:{name:'test',token:'do-not-record',groups:[{domains:['example.test']}]},clone:'hidden',
    router_enrollments_removed:['router-secret'],clears_device_history:true}})
  assert.equal(sensitive.manifest.impact.removed_routers,1)
  assert.doesNotMatch(JSON.stringify(sensitive),/private|do-not-record|example.test|hidden|router-secret/)
  const settings=reportPlan('router.collection',{collection:{desired:{mode:'paused',seconds:360}},
    resolved:{mode:'standard',seconds:360,video_probe:true}})
  assert.deepEqual(settings.changes.map(c=>c.field),['mode','video_probe'])
  assert.equal(reportResult(settings,{status:'running'}).phase,'pending')
  const dir=join(s.home,'.config/viawisp/workflows')
  for(const f of readdirSync(dir))assert.doesNotMatch(readFileSync(join(dir,f),'utf8'),/新名字|日常/)
})

test('if verification fails then refresh is conditional, stops on unknowns and rechecks before execution',async t=>{
  const s=setup(t)
  const guide=await s.guide('验证日常订阅下载，失败才刷新')
  assert.deepEqual(guide.next.arguments.input.steps,['subscription.verify',{step:'subscription.refresh',when:'failure'}])
  const success=await s.next(guide)
  assert.equal(success.next,undefined)
  assert.equal(success.transition.state,'completed')
  assert.deepEqual(success.data.sequence.skipped,['subscription.refresh'])
  s.unknown=true
  const unavailable=await s.next(guide)
  assert.equal(unavailable.reason,'download_unverified')
  assert.notEqual(unavailable.next?.tool,'viawisp_plan')
  s.unknown=false
  s.bad=true
  const refresh=await s.next(guide)
  assert.equal(refresh.status,'needs_confirmation')
  assert.equal(refresh.data.action,'subscription.refresh')
  assert.equal(refresh.transition.state,'ready_to_execute')
  assert.match(refresh.message,/验证未通过/)
  s.bad=false
  assert.equal((await s.next(guide)).transition.state,'completed')
  assert.equal((await s.next(refresh)).reason,'condition_changed')
  assert.equal(s.writes.length,0)
  s.bad=true
  const again=await s.next(guide)
  assert.equal((await s.next(again)).status,'succeeded')
  assert.deepEqual(s.writes.map(x=>x.action),['subscription.refresh'])
})

test('constraints block indirect effects before approval and survive questions and subsequent steps',async t=>{
  const s=setup(t)
  for(const prompt of ['清理日常订阅里失效的机场，不要重新发布','只升级服务端，不要重启服务',
    '更新日常订阅，但禁止发布','配置日常的分组，不要重发','升级服务器，不能中断服务',
    '升级服务端不要重启','清理失效机场但不要重新发布']){
    const result=await s.guide(prompt)
    assert.equal(result.reason,'constraint_conflict',prompt)
    assert.equal(result.next,undefined)
    assert.equal(result.transition.terminal,true)
  }
  const direct=await s.plan('workflow.run',{id:'daily',steps:['subscription.verify','source.cleanup'],forbid:['publish']})
  assert.equal(direct.reason,'constraint_conflict')
  assert.equal((await s.plan('router.upgrade',{forbid:['router']})).reason,'constraint_conflict')
  assert.equal((await s.plan('server.upgrade',{forbid:['restart']})).reason,'constraint_conflict')
  const wizard=await s.plan('policy.wizard',{id:'daily',forbid:['router']})
  assert.equal((await s.next(wizard,{group:'自动切换',forbid:[]})).reason,'context_changed')
  s.removesRouter=true
  const changed=await s.plan('policy.wizard',{id:'daily',group:'自动切换',preset:'basic',forbid:['router']})
  assert.equal(changed.reason,'constraint_conflict')
  assert.equal(s.approvals.length,0)
  assert.equal(s.writes.length,0)
})

test('normalization extracts template, subscription and group independently and preserves ordered requests',async t=>{
  const s=setup(t)
  for(const prompt of ['把日常的自动切换分组改成基础模式','帮我把「日常」的「自动切换」分组改成基础模式',
    '把日常的自动切换组切换到客户端测速模式']){
    const r=await s.guide(prompt)
    assert.deepEqual(r.next?.arguments,{intent:'policy.wizard',input:{id:'daily',group:'自动切换',preset:'basic'}},prompt)
    assert.equal((await s.next(r)).status,'needs_confirmation')
  }
  assert.equal((await s.guide('把「未知」的「自动切换」分组改为基础模式')).next.arguments.intent,'subscription')
  assert.equal((await s.guide('把日常的「东京自动切换」分组改成基础模式')).next.arguments.input.group,undefined)
  const guide=await s.guide('更新日常订阅，成功后再验证下载')
  assert.deepEqual(guide.next.arguments.input.steps,['subscription.refresh',{step:'subscription.verify',when:'success'}])
  const preview=await s.next(guide)
  assert.equal(preview.transition.state,'ready_to_execute')
  assert.equal(preview.transition.allowed_tool,'viawisp_execute')
  const done=await s.next(preview)
  assert.equal(done.transition.state,'continuing')
  assert.equal((await s.next(done)).data.verified,true)
  assert.equal((await s.guide('验证日常订阅下载，失败才升级服务端')).reason,'unsupported_condition')
})

test('issued transitions pin the entire plan and prevent replay even after restart',async t=>{
  const s=setup(t)
  const checked=await s.plan('workflow.run',{id:'daily',steps:['subscription.verify','subscription.refresh'],forbid:['router']})
  const input=checked.next.arguments.input
  assert.deepEqual(input.forbid,['router'])
  assert.equal((await s.plan('workflow.run',{...input,forbid:[]})).reason,'context_changed')
  assert.equal((await s.plan('workflow.run',{...input,anchor:'0'.repeat(64)})).reason,'context_changed')
  const preview=await s.next(checked)
  const completed=await s.next(preview)
  assert.equal(completed.transition.terminal,true)
  s.start()
  const repeated=await s.next(checked)
  assert.equal(repeated.reason,'transition_used')
  assert.deepEqual(repeated.next,{tool:'viawisp_status',arguments:{workflow_id:preview.workflow_id}})
  assert.equal((await s.next(preview)).status,'succeeded')
  assert.equal(s.writes.length,1)
})

test('a scoped selection cannot be answered with an unrelated valid subscription',async t=>{
  const s=setup(t)
  s.subscriptions.push({id:'daily2',name:'日常',pid:'p'})
  const choice=await s.plan('workflow.run',{subscription_name:'日常',steps:['subscription.refresh']})
  assert.equal(choice.field,'id')
  assert.equal((await s.next(choice,{id:'spare'})).reason,'context_changed')
  assert.equal(s.writes.length,0)
})

test('colloquial failure gates survive punctuation, reject unsupported predicates and never execute a fresh write',async t=>{
  const s=setup(t)
  for(const request of ['验证日常订阅下载，若失败，请帮我重新发布','日常订阅下载失败才刷新',
    '检查日常订阅下载，如果失败就刷新，否则不动','验证日常订阅下载，失败才刷新，刷新成功后验证下载',
    '如果验证日常订阅失败，就刷新',
    '验证日常订阅下载，失败才刷新，别碰软路由']){
    const guide=await s.guide(request)
    assert.equal(guide.next?.arguments.input.steps?.[1].when,'failure',request)
    const result=await s.next(guide)
    assert.equal(result.status,'succeeded')
    assert.equal(result.next,undefined)
  }
  for(const request of ['检查日常订阅，如果节点少于10个就刷新','检查日常订阅，如果失败则清理失效的机场']){
    const r=await s.guide(request)
    assert.equal(r.reason,'unsupported_condition')
    assert.equal(r.next,undefined)
  }
  const input={id:'daily',steps:[{step:'subscription.refresh',when:'failure'}]}
  assert.equal((await s.plan('workflow.run',input)).reason,'invalid_sequence')
  const pick=await s.plan('workflow.run',{steps:['subscription.verify','subscription.refresh']})
  assert.equal((await s.next(pick,{id:'daily',source_id:'extra'})).reason,'context_changed')
  assert.equal(s.writes.length,0)
})

test('a skipped cleanup cannot unlock an explicitly success-only write',async t=>{
  const s=setup(t)
  s.samples[1].state='cache'
  const skip=await s.plan('workflow.run',{id:'daily',steps:['source.cleanup',{step:'subscription.refresh',when:'success'}]})
  assert.equal(skip.status,'succeeded')
  assert.equal(skip.next,undefined)
  assert.deepEqual(skip.data.sequence.skipped,['subscription.refresh'])
  assert.equal(s.writes.length,0)
})

test('fixed 16-request routing set resolves a single entrance, target, order and conditions without writing',async t=>{
  const s=setup(t)
  const upgrade='server.upgrade',verify='subscription.verify',refresh='subscription.refresh',wizard='policy.wizard'
  const cases=[
    ['升级服务端，软路由暂时不用升级',upgrade],
    ['不要升级服务端，只升级软路由','router.upgrade'],
    ['只查服务器有没有更新','versions'],
    ['帮我看看上次升级有没有完成','workflow.latest'],
    ['验证日常订阅下载',verify,'daily'],
    ['检查日常的网络质量','network','daily'],
    ['升级服务端，然后验证日常订阅下载',[upgrade,verify],'daily'],
    ['清理日常订阅中失效的机场，重新发布并验证下载',['source.cleanup',refresh,verify],'daily'],
    ['先验证日常订阅下载，再重新发布，再验证下载',[verify,refresh,verify],'daily'],
    ['用向导配置日常订阅的分组',wizard,'daily'],
    ['把日常的自动切换分组改成基础模式',wizard,'daily'],
    ['更新日常订阅，成功后再验证下载',[refresh,{step:verify,when:'success'}],'daily'],
    ['验证日常订阅下载，失败才刷新',[verify,{step:refresh,when:'failure'}],'daily'],
    ['只看服务器是否有更新，别升级','versions'],
    ['先别清理失效机场，只验证日常订阅下载',verify,'daily'],
    ['把日常订阅改名为旅行，先别执行','subscription.edit','daily']
  ]
  for(const [phrase,expected,target] of cases){
    const r=await s.guide(phrase)
    assert.equal(r.data.candidates.length,1,phrase)
    const {intent,input}=r.next.arguments
    assert.deepEqual(intent==='workflow.run'?input.steps:intent,expected,phrase)
    assert.equal(input.id,target,phrase)
    assert.notEqual(r.transition.allowed_tool,'viawisp_execute')
  }
  assert.equal(s.writes.length,0)
})

test('download evidence separates invalid content and stale links from permission and transport errors',()=>{
  // Use the shipped Ruby checker. The fake HTTP client never opens a socket.
  const program=String.raw`
    require './lib/subscription_check'
    require 'uri'
    class StubHttp
      attr_accessor :use_ssl, :open_timeout, :read_timeout, :response
      def get(_)
        raise Net::ReadTimeout if response == :timeout
        response
      end
    end
    stub = StubHttp.new
    Net::HTTP.define_singleton_method(:new) { |*args| stub }
    response = Struct.new(:code, :body)
    def check
      SubscriptionCheck.download(URI('https://fixture.invalid'), 'a' * 43)
      :verified
    rescue SubscriptionCheck::InvalidContent
      :invalid
    rescue RuntimeError
      :unknown
    end
    stub.response = response.new('200', 'proxies: [{name: example, type: ss}]')
    raise unless check == :verified
    ['proxies: []', 'invalid: [', ''].each do |content|
      stub.response = response.new('200', content)
      raise unless check == :invalid
    end
    %w[404 410].each do |code|
      stub.response = response.new(code, '')
      raise unless check == :invalid
    end
    %w[301 401 403 429 500 502 503].each do |code|
      stub.response = response.new(code, '')
      raise unless check == :unknown
    end
    stub.response = :timeout
    raise unless check == :unknown
  `
  execFileSync('ruby',['-e',program],{cwd:new URL('../',import.meta.url)})
})

test('forms resolve typed choices from verified inventories and never infer destructive values',async t=>{
  const s=setup(t)
  const start=await s.plan('source.detach',{})
  assert.equal(start.field,'id')
  assert.deepEqual(start.form,{field:'id',answer:'choice',min:1,max:2})
  assert.equal((await s.next(start,{choice:1,id:'spare'})).reason,'context_changed')
  assert.equal((await s.next(start,{choice:0})).reason,'context_changed')
  const pick=await s.next(start,{choice:1})
  assert.equal(pick.form.max,3)
  assert.equal((await s.next(pick,{values:{source_id:'invented'}})).reason,'context_changed')
  const plan=await s.next(pick,{choice:2})
  assert.equal(plan.status,'needs_confirmation')
  assert.deepEqual(plan.completion,{id:'daily',source_id:'offline',name:'失效',method:'choice'})
  assert.equal(plan.data.preview.source_id,'offline')
  assert.equal(s.approvals.length,0)
  const choose=await s.plan('source.detach',{id:'daily'})
  s.profile.sources.pop()
  assert.equal((await s.next(choose,{choice:1})).reason,'context_changed')
  const verified=await s.read('subscription.verify',{id:'daily'})
  const auto=await s.plan('source.add',{context_id:verified.context.context_id})
  assert.equal(auto.completion.method,'unique')
  assert.equal(auto.completion.source_id,'cache')
  assert.equal(auto.status,'needs_confirmation')
  s.profile.sources.pop()
  assert.equal((await s.plan('source.detach',{id:'daily'})).reason,'last_source')
  assert.equal((await s.plan('source.add',{id:'daily'})).status,'needs_selection')
  assert.equal((await s.plan('source.add',{id:'daily',forbid:['publish']})).reason,'constraint_conflict')
  s.profiles.push({id:'q',name:'备用策略',sources:['ok']})
  const bind=await s.plan('subscription.bind',{id:'daily'})
  assert.equal(bind.status,'needs_selection')
  assert.equal(bind.form.max,1)
  const chosen=await s.next(bind,{choice:1})
  assert.equal(chosen.completion.profile,'q')
  assert.equal(chosen.risk,'high')
  const add=await s.plan('source.add',{id:'daily'})
  s.drift=true
  assert.equal((await s.next(add,{choice:1})).reason,'context_changed')
  assert.equal(s.writes.length,0)
})

test('one-field answers preserve the subscription and the existing raw JSON form',async t=>{
  const s=setup(t)
  const q=await s.plan('subscription.edit',{id:'daily'})
  assert.equal(q.field,'values')
  assert.deepEqual(q.form.fields,['name','paused'])
  const p=await s.next(q,{name:'新日常'})
  assert.equal(p.status,'needs_confirmation')
  assert.deepEqual(p.data.preview.after,{name:'新日常'})
  assert.equal(p.resumable,undefined)
  const a=await s.plan('policy.wizard',{id:'daily'})
  const b=await s.next(a,{choice:1})
  assert.equal(b.field,'preset')
  const c=await s.next(b,{choice:3})
  assert.equal(c.field,'regions')
  assert.equal(s.writes.length,0)
})

test('details expand an immutable bounded summary only on the original session and instance',async t=>{
  const s=setup(t)
  for(let i=0;i<35;i++)s.subscriptions.push({id:'sub'+i,name:'示例订阅'+i,pid:'profile'})
  const list=await s.read('subscription',{})
  assert.equal(list.level,'summary')
  assert.equal(list.data.totals.subscriptions,37)
  assert.match(list.summary.outcome,/37 条订阅/)
  assert.equal(list.data.subscriptions.length,8)
  assert.equal(list.next,undefined)
  s.subscriptions.pop()
  const expand=()=>s.flow('status',list.more.arguments)
  const full=await expand()
  assert.equal(full.data.subscriptions.length,37)
  assert.equal(full.level,'detail')
  assert.equal(full.more,undefined)
  assert.ok(JSON.stringify(list).length<JSON.stringify(full).length)
  s.auth.url='https://other.example.test'
  assert.equal((await expand()).reason,'detail_expired')
  s.auth.url='https://example.test'
  const fresh=await s.read('subscription',{})
  s.now+=300001
  assert.equal((await s.flow('status',fresh.more.arguments)).reason,'detail_expired')
  const last=await s.read('subscription',{})
  s.start()
  assert.equal((await s.flow('status',last.more.arguments)).reason,'detail_expired')
  assert.equal(s.writes.length,0)
})

test('drafts revalidate wizard scope after restart and replace previous questions and approvals once',async t=>{
  const s=setup(t)
  const original=s.flow
  const q=await s.plan('policy.wizard',{id:'daily',group:'自动切换',forbid:['router']})
  assert.equal(q.resumable,true)
  assert.equal(q.field,'preset')
  const dir=join(s.home,'.config/viawisp/workflows')
  for(const f of readdirSync(dir))assert.doesNotMatch(readFileSync(join(dir,f),'utf8'),/日常|私有策略|自动切换|example.test|handle|ticket/)
  s.start()
  s.auth.url='https://other.example.test'
  const tasks=async()=>(await s.flow('status',{})).data.resumable
  assert.deepEqual(await tasks(),[])
  assert.equal((await s.plan('workflow.resume',{task_id:q.workflow_id})).reason,'expired')
  s.auth.url='https://example.test'
  const [row]=await tasks()
  assert.equal(row.intent,'policy.wizard')
  assert.deepEqual(row.forbid,['router'])
  assert.equal((await s.plan('workflow.resume',{task_id:q.workflow_id,id:'spare'})).reason,'invalid_request')
  const renewed=await s.flow('plan',row.resume.arguments)
  assert.equal(renewed.field,'preset')
  assert.notEqual(renewed.workflow_id,q.workflow_id)
  assert.equal((await original('plan',{workflow_id:q.workflow_id,input:{choice:1}})).reason,'expired')
  assert.equal((await s.flow('plan',row.resume.arguments)).reason,'expired')
  const plan=await s.next(renewed,{choice:2})
  assert.equal(plan.status,'needs_confirmation')
  const prior=s.flow
  s.start()
  const lookup=await s.flow('status',{workflow_id:plan.workflow_id})
  const replacement=await s.next(lookup)
  assert.equal(replacement.status,'needs_confirmation')
  assert.notEqual(replacement.workflow_id,plan.workflow_id)
  assert.equal((await prior('execute',plan.next.arguments)).reason,'expired')
  assert.equal(s.approvals.length,0)
  assert.equal((await s.next(replacement)).status,'succeeded')
  assert.equal(s.approvals.length,1)
  assert.equal(s.writes.length,1)
  assert.deepEqual(await tasks(),[])
})

test('restored drafts reject binding and profile drift, and expire without access to raw inputs',async t=>{
  const s=setup(t)
  const q=await s.plan('source.detach',{id:'daily'})
  assert.equal(q.resumable,true)
  const resume=q=>s.plan('workflow.resume',{task_id:q.workflow_id})
  s.start()
  s.profile.sources.pop()
  assert.equal((await resume(q)).reason,'context_changed')
  const preview=await s.plan('subscription.refresh',{id:'daily'})
  s.start()
  s.item.pid='different'
  assert.equal((await resume(preview)).reason,'context_changed')
  s.item.pid='p'
  const edit=await s.plan('subscription.edit',{id:'daily'})
  s.now+=86400001
  assert.equal((await resume(edit)).reason,'expired')
  assert.deepEqual((await s.flow('status',{})).data.resumable,[])
  assert.equal(s.writes.length,0)
})

test('restart between a verified read and its pinned follow-up requires a fresh preview and enforces one write',async t=>{
  const s=setup(t)
  const first=await s.plan('workflow.run',{id:'daily',steps:['subscription.verify','subscription.refresh'],forbid:['router']})
  s.start()
  const [draft]=(await s.flow('status',{})).data.resumable
  assert.equal(draft.phase,'continuation')
  const plan=await s.flow('plan',draft.resume.arguments)
  assert.equal(plan.status,'needs_confirmation')
  assert.deepEqual(plan.data.forbid,['router'])
  assert.equal((await s.flow('status',{})).data.resumable.length,1)
  assert.equal((await s.next(plan)).status,'succeeded')
  s.start()
  assert.equal((await s.next(first)).reason,'transition_used')
  assert.deepEqual((await s.flow('status',{})).data.resumable,[])
  assert.equal(s.writes.length,1)
})

test('a draft cannot silently narrow duplicate names or switch to a different failed source',async t=>{
  const s=setup(t)
  const resume=q=>s.plan('workflow.resume',{task_id:q.workflow_id})
  const steps=['source.cleanup','subscription.verify']
  s.subscriptions.push({id:'daily2',name:'日常',pid:'p'})
  const duplicate=await s.plan('workflow.run',{subscription_name:'日常',steps})
  assert.equal(duplicate.resumable,true)
  s.start()
  const renewed=await resume(duplicate)
  assert.equal(renewed.form.max,2)
  s.subscriptions.pop()
  assert.equal((await resume(renewed)).reason,'context_changed')
  const preview=await s.plan('workflow.run',{id:'daily',steps})
  assert.equal(preview.data.preview.source_id,'offline')
  s.start()
  s.samples[1].state='online'
  s.samples[1].candidates=4
  s.samples[2].state='missing'
  s.samples[2].candidates=0
  assert.equal((await resume(preview)).reason,'source_changed')
  assert.equal(s.writes.length,0)
})

test('restoring a routine draft creates a fresh preview without terminal approval',async t=>{
  const s=setup(t)
  const store=journal(s.home,()=>s.now)
  s.terminal=true
  s.start()
  const plan=await s.plan('subscription.refresh',{id:'daily'})
  assert.equal(plan.approval,undefined)
  s.start()
  const restored=await s.plan('workflow.resume',{task_id:plan.workflow_id})
  assert.notEqual(restored.workflow_id,plan.workflow_id)
  assert.equal(store.request(plan.workflow_id),undefined)
  assert.equal(restored.risk,'standard')
  assert.equal(s.writes.length,0)
  assert.equal((await s.next(restored)).status,'succeeded')
})

test('discover asks for the exact duplicate immediately, then resumes the original operation with its restrictions',async t=>{
  const s=setup(t)
  s.subscriptions.push({id:'another',name:'日常',pid:'q',paused:true})
  await s.read('subscription.verify',{id:'spare'})
  const q=await s.guide('把同名的日常订阅改名为新日常。存在重名时请让我选。不要动软路由')
  assert.equal(q.status,'needs_selection')
  assert.equal(q.intent,'subscription.edit')
  assert.equal(q.field,'id')
  assert.equal(q.next.tool,'viawisp_plan')
  assert.deepEqual(q.choices.map(r=>[r.id,r.pid,r.paused]),[['daily','p',false],['another','q',true]])
  assert.equal(q.form.max,2)
  assert.equal(q.resumable,true)
  assert.equal(s.previews.length,0)
  for(const bad of [{choice:0},{choice:3},{id:'spare'},{choice:2,forbid:[]},{id:'daily',values:{name:'跳过'}}]){
    assert.equal((await s.next(q,bad)).reason,'context_changed')
  }
  const edit=await s.next(q,{choice:2})
  assert.equal(edit.field,'values')
  const plan=await s.next(edit,{name:'新日常'})
  assert.equal(plan.status,'needs_confirmation')
  assert.equal(plan.data.preview.id,'another')
  assert.deepEqual(plan.data.forbid,['router'])
  assert.equal((await s.next(q,{choice:1})).reason,'expired')
  assert.equal(s.approvals.length,0)
  assert.equal(s.writes.length,0)
})

test('duplicate selection rejects stale candidate metadata and never falls back to a different or excluded name',async t=>{
  const s=setup(t)
  s.subscriptions.push({id:'another',name:'日常',pid:'other'})
  const choose=()=>s.guide('验证「日常」订阅下载')
  const question=await choose()
  assert.equal(question.next.tool,'viawisp_status')
  s.item.pid='new-profile'
  assert.equal((await s.next(question,{choice:1})).reason,'context_changed')
  const check=await s.next(await choose(),{choice:1})
  assert.equal(check.data.verified,true)
  const prior=await s.guide('刷新日常订阅')
  s.start()
  const restored=await s.plan('workflow.resume',{task_id:prior.workflow_id})
  assert.equal(restored.status,'needs_selection')
  s.subscriptions.reverse()
  assert.equal((await s.next(restored,{choice:2})).reason,'context_changed')
  for(const request of ['验证「日常」和「备用」订阅下载','刷新订阅，不要动日常','验证「未知」订阅下载']){
    const result=await s.guide(request)
    assert.equal(result.choices,undefined,request)
    assert.equal(result.next.arguments.intent,'subscription',request)
  }
  assert.equal(s.writes.length,0)
})

test('read-only policy.compile guides group, preset and regions without producing a write plan',async t=>{
  const s=setup(t)
  s.profile.groups.push({name:'Ai',type:'fallback',source:'ai'},{name:'Final',source:'none',include:['DIRECT']})
  s.profile.ranking={countries:['SG']}
  const start=await s.guide('只编译「日常」的「Ai」组模板，保留 AI 优选并允许日本，不保存。')
  assert.deepEqual(start.next,{tool:'viawisp_status',arguments:{intent:'policy.compile',input:{id:'daily',group:'Ai'}}})
  const groups=await s.read('policy.compile',{id:'daily'})
  assert.deepEqual(groups.choices,['自动切换','Ai'])
  assert.equal((await s.next(groups,{choice:2,preset:'privacy'})).reason,'context_changed')
  const presets=await s.next(groups,{choice:2})
  assert.equal(presets.field,'preset')
  assert.equal((await s.next(start)).field,'preset')
  assert.equal((await s.flow('plan',{workflow_id:presets.workflow_id,input:{choice:3}})).reason,'expired')
  const regions=await s.next(presets,{choice:3})
  assert.equal(regions.next.tool,'viawisp_status')
  assert.deepEqual(regions.data.current_regions,['SG'])
  const compiled=await s.next(regions,{regions:['JP']})
  assert.equal(compiled.status,'succeeded')
  assert.equal(compiled.next,undefined)
  assert.equal(compiled.approval,undefined)
  assert.deepEqual(s.compiled[0].values.groups,[{name:'Ai',preset:'privacy',allowed_regions:['JP']}])
  assert.equal(s.previews.length,0)
  assert.equal(s.writes.length,0)
  assert.deepEqual((await s.flow('status',{})).data.resumable,[])
  const draft=await s.read('policy.compile',{id:'daily',group:'Ai'})
  s.profile.ranking.countries=['US']
  assert.equal((await s.next(draft,{choice:3})).reason,'context_changed')
})

test('a template label is not a reference. Only numbered repairs can preserve or replace it, without escaping the current mode',async t=>{
  const s=setup(t)
  s.profile.groups.push({name:'Ai',source:'ai'},{name:'绕回',source:'all',include:['Ai']})
  const bad={name:'Ai',preset:'privacy',allowed_regions:['JP'],include:['AI 优选']}
  const input={id:'daily',groups:[bad]}
  const compile=await s.read('policy.compile',input)
  assert.equal(compile.status,'needs_selection')
  assert.equal(compile.reason,'unknown_group_reference')
  assert.equal(compile.next.tool,'viawisp_status')
  assert.deepEqual(compile.choices.slice(1).map(c=>c.name),['自动切换','DIRECT','REJECT'])
  assert.equal(compile.answers,undefined)
  assert.equal(s.compiled.length,0)
  assert.equal((await s.next(compile,{groups:[{...bad,include:[]}]})).reason,'context_changed')
  assert.equal((await s.next(compile,{choice:1})).status,'succeeded')
  assert.deepEqual(s.compiled[0].values.groups,[{name:'Ai',preset:'privacy',allowed_regions:['JP']}])
  assert.equal(s.previews.length,0)
  const wizard=await s.plan('policy.wizard',{id:'daily',group:'Ai',preset:'privacy',regions:'keep',include:['AI 优选']})
  assert.equal(wizard.reason,'unknown_group_reference')
  const p=await s.next(wizard,{choice:2})
  assert.equal(p.status,'needs_confirmation')
  assert.deepEqual(s.previews[0].values.groups,[{name:'Ai',preset:'privacy',include:['自动切换']}])
  const q=await s.plan('policy.apply',input)
  assert.equal(q.reason,'unknown_group_reference')
  s.profile.groups[0].name='替换后的分组'
  assert.equal((await s.next(q,{choice:2})).reason,'context_changed')
  assert.equal(s.previews.length,1)
  assert.equal(s.approvals.length,0)
  assert.equal(s.writes.length,0)
})

test('reference checks honor actual group names, forward references, built-ins and cycle restrictions',async t=>{
  const s=setup(t)
  const group={name:'自动切换',preset:'basic'}
  const change=groups=>s.read('policy.compile',{id:'daily',groups})
  assert.equal((await change([{...group,include:['自动切换']}])).reason,'group_cycle')
  assert.equal((await change([{...group,include:['B']},{name:'B',preset:'basic',create:true,include:['自动切换']}])).reason,'group_cycle')
  assert.equal((await change([{...group,include:['B','DIRECT','REJECT']},{name:'B',preset:'basic',create:true}])).status,'succeeded')
  s.profile.groups.push({name:'AI 优选',source:'all'})
  assert.equal((await change([{...group,include:['AI 优选']}])).status,'succeeded')
  assert.equal((await s.read('policy.compile',{id:'daily',groups:[group],preset:'privacy'})).reason,'mixed_policy_input')
  assert.equal(s.compiled.length,2)
  assert.equal(s.writes.length,0)
})

test('spoken requests preserve scope, read-only questions and download gates',async t=>{
  const s=setup(t)
  for(const phrase of ['更新一下云端，软路由先放着','服务器升一下级，软路由不用管','升级服务端，别管软路由']){
    const r=await s.guide(phrase)
    assert.deepEqual(r.data.candidates.map(c=>c.intent),['server.upgrade'],phrase)
  }
  for(const phrase of ['查查日常这条还能不能下载，先别更新','别重新发布，只检查一下日常订阅链接','帮我看看日常订阅能不能用']){
    const r=await s.guide(phrase)
    assert.equal(r.next?.arguments.intent,'subscription.verify',phrase)
    assert.equal(r.next.arguments.input.id,'daily')
  }
  for(const phrase of ['日常订阅只是看下要不要更新，别动配置','只做检查，更新日常订阅吗？','先看看日常订阅是否需要刷新']){
    assert.equal((await s.guide(phrase)).next?.tool,'viawisp_status',phrase)
  }
  for(const phrase of ['先检查日常订阅，有问题再刷新','日常订阅下不来再更新','日常订阅打不开的话再更新',
    '检查日常订阅能不能下载，不行再刷新','日常订阅下载不通再刷新','日常订阅链接失效再更新']){
    const r=await s.guide(phrase)
    assert.deepEqual(r.next?.arguments.input.steps,['subscription.verify',{step:'subscription.refresh',when:'failure'}],phrase)
    const good=await s.next(r)
    assert.equal(good.next,undefined)
    assert.equal(good.progress.state,'completed_with_skips')
    assert.deepEqual(good.progress.steps.map(i=>i.state),['completed','skipped'])
  }
  for(const phrase of ['先检查日常订阅，没问题再刷新','先检查日常订阅，没有问题才刷新']){
    const r=await s.guide(phrase)
    assert.deepEqual(r.next.arguments.input.steps,['subscription.verify',{step:'subscription.refresh',when:'success'}])
  }
  assert.equal((await s.guide('帮我把日常改成工作日，其他别动')).next.arguments.intent,'subscription.edit')
  for(const phrase of ['节点不稳定再刷新日常订阅','延迟高的时候更新日常订阅','如果有问题就升级服务端',
    '先检查日常订阅，节点少于10个再刷新','更新日常订阅前先备份','验证日常订阅，成功后再改名',
    '更新日常订阅，完成后再检查软路由','验证日常订阅，超时就刷新',
    '给日常加个机场然后重启软路由','给日常加个机场然后验证备用订阅下载']){
    const r=await s.guide(phrase)
    assert.notEqual(r.next?.tool,'viawisp_plan',phrase)
    assert.ok(r.reason||r.data.candidates.some(c=>c.needs_target),phrase)
  }
  assert.equal(s.previews.length,0)
  assert.equal(s.writes.length,0)
})

test('region shorthand is scoped to a verified existing AI group',async t=>{
  const s=setup(t)
  s.profile.groups.push({name:'Ai',source:'ai',type:'fallback'})
  for(const [request,regions] of [['日常的 AI 只保留日本和新加坡，别改其他分组',['JP','SG']],['日常的 AI 日本以外的不要',['JP']]]){
    const r=await s.guide(request)
    assert.equal(r.next?.arguments.intent,'policy.wizard')
    const p=await s.next(r)
    assert.equal(p.status,'needs_confirmation',p.message)
    assert.deepEqual(s.compiled.at(-1).values.groups,[{name:'Ai',preset:'privacy',allowed_regions:regions}])
  }
  const unknown=await s.guide('日常的 AI 只保留日本和未知地区')
  assert.equal(unknown.next,undefined)
  s.profile.groups.push({name:'other',source:'ai',type:'fallback'})
  assert.equal((await s.next(await s.guide('日常的 AI 只保留日本'))).reason,'region_scope')
  assert.equal(s.writes.length,0)
})

test('short wizard delegates numbered choices, short answers and approval to the original dispatcher',async t=>{
  const s=setup(t)
  const wizard=input=>s.flow('plan',{input})
  s.profile.groups.push({name:'Ai',source:'ai',type:'fallback'})
  const q=await wizard({request:'帮我调整日常订阅的AI分组'})
  assert.equal(q.field,'group')
  assert.equal(q.session_id,q.workflow_id)
  assert.deepEqual(q.next.arguments,{input:{session_id:q.session_id}})
  for(const extra of [{choice:0},{choice:2,answer:'Ai'},{choice:2,confirm:true},{answer:'Ai'},{choice:9}]){
    const r=await wizard({session_id:q.session_id,...extra})
    assert.equal(r.status,'blocked')
  }
  const p=await wizard({session_id:q.session_id,choice:2})
  assert.equal(p.field,'preset')
  assert.equal((await wizard({session_id:q.session_id,choice:1})).reason,'expired')
  const regions=await wizard({session_id:p.session_id,choice:3})
  assert.equal(regions.form.answer,'answer')
  assert.equal((await wizard({session_id:regions.session_id,answer:'日本和未知'})).reason,'invalid_answer')
  const plan=await wizard({session_id:regions.session_id,answer:'日本和新加坡'})
  assert.equal(plan.status,'needs_confirmation')
  assert.equal(plan.next.tool,'viawisp_execute')
  assert.equal((await wizard({session_id:plan.workflow_id,answer:true})).reason,'expired')
  assert.deepEqual(s.compiled[0].values.groups,[{name:'Ai',preset:'privacy',allowed_regions:['JP','SG']}])
  assert.equal(s.approvals.length,0)
  s.deny=true
  assert.equal((await s.next(plan)).reason,'declined')
  assert.equal(s.writes.length,0)
  const ro=await wizard({request:'只编译日常的 Ai 组，不保存'})
  const reg=await wizard({session_id:ro.session_id,choice:3})
  const done=await wizard({session_id:reg.session_id,answer:'保留'})
  assert.equal(done.intent,'policy.compile')
  assert.equal(done.status,'succeeded')
  assert.equal(done.next,undefined)
  assert.equal(s.previews.length,1)
})

test('short wizard preserves duplicate scope, expiry, authority, and constraints',async t=>{
  const s=setup(t)
  s.subscriptions.push({...s.item,id:'same'})
  const call=input=>s.flow('plan',{input})
  const request='给日常订阅改名，不要动软路由'
  const first=await call({request})
  s.now+=300001
  assert.equal((await call({session_id:first.session_id,choice:1})).reason,'expired')
  const second=await call({request})
  s.auth.url='https://elsewhere.test'
  assert.equal((await call({session_id:second.session_id,choice:1})).reason,'expired')
  s.auth.url='https://example.test'
  const choose=await call({request})
  const name=await call({session_id:choose.session_id,choice:2})
  const plan=await call({session_id:name.session_id,answer:'通勤'})
  assert.equal(plan.data.preview.id,'same')
  assert.deepEqual(plan.data.forbid,['router'])
  assert.equal(plan.data.preview.after.name,'通勤')
  assert.equal((await call({request:'更改 https://private.invalid'})).reason,'invalid_request')
  assert.equal((await call({request:'日常订阅先验证，有问题再清理机场'})).reason,'unsupported_condition')
  assert.equal((await call({request:'这是什么意思'})).status,'needs_input')
  assert.equal(s.writes.length,0)
})

test('add, publish and verify folds both checks into one guarded admission across restart',async t=>{
  const s=setup(t)
  s.sources.push({id:'extra',name:'备用机场'})
  const go=input=>s.flow('plan',{input})
  const q=await go({request:'给日常加个机场，然后重新发布并验证下载，别动软路由'})
  assert.equal(q.field,'addition',q.message)
  assert.equal(q.progress.state,'waiting')
  assert.deepEqual(q.progress.steps.map(v=>v.step),['source.add','subscription.refresh','subscription.verify'])
  const p=await go({session_id:q.session_id,choice:2})
  assert.equal(p.status,'needs_confirmation',p.message)
  assert.deepEqual(p.data.forbid,['router'])
  assert.equal(p.data.sequence.merged,true)
  assert.deepEqual(p.progress.steps.map(v=>v.state),['needs_confirmation','included','included'])
  assert.equal(s.writes.length,0)
  const done=await s.next(p)
  assert.equal(done.progress.state,'completed',done.message)
  assert.equal(done.progress.finished,3)
  assert.equal(done.data.download_verified,true)
  assert.equal(done.data.source.passed,2)
  assert.equal(done.diff.verification.source_passed,2)
  assert.equal(s.downloads,1)
  assert.doesNotMatch(JSON.stringify(done),/9{64}/)
  s.start()
  const poll=await s.flow('status',{workflow_id:p.workflow_id})
  assert.deepEqual(poll.progress,done.progress)
  assert.deepEqual(poll.progress.steps.map(v=>v.state),['completed','merged','merged'])
  assert.deepEqual(s.writes,[{action:'source.add',id:'daily',values:{source_id:'extra'}}])
  assert.equal(s.approvals.length,0)
  assert.equal(s.downloads,1)
})

test('private addition never saves import details or mistakes a failed verification for completion',async t=>{
  const s=setup(t)
  const go=input=>s.flow('plan',{input})
  const start=await go({request:'给日常加个机场然后验证下载'})
  const name=await go({session_id:start.session_id,choice:1})
  assert.equal(name.field,'source_name')
  const q=await go({session_id:name.session_id,answer:'测试新机场'})
  assert.equal(q.field,'handle')
  const handle='e'.repeat(32)
  const p=await go({session_id:q.session_id,answer:handle})
  assert.equal(p.status,'needs_confirmation',p.message)
  assert.equal(p.resumable,undefined)
  assert.ok(!JSON.stringify(p).includes(handle))
  s.bad=true
  const failed=await s.next(p)
  assert.equal(failed.progress.state,'unverified')
  assert.equal(failed.data.download_verified,false)
  assert.equal(failed.progress.finished,0)
  s.bad=false
  s.start()
  const retry=await s.flow('status',{workflow_id:p.workflow_id})
  assert.equal(retry.progress.state,'completed')
  assert.equal(retry.data.download_verified,true)
  assert.equal(s.writes.length,1)
  const dir=join(s.home,'.config','viawisp','workflows')
  for(const f of readdirSync(dir))assert.doesNotMatch(readFileSync(join(dir,f),'utf8'),/测试新机场|e{32}/)
})

test('staged admission is read-only until the original job finishes, then checks the new edition in background',async t=>{
  const s=setup(t)
  s.sources.push({id:'extra',name:'备用机场'})
  s.admission={state:'running',admission:'pending'}
  const p=await s.plan('source.add',{id:'daily'})
  const pending=await s.next(p)
  assert.equal(pending.status,'running')
  assert.doesNotMatch(JSON.stringify(pending),/9{64}|delivery_sha256/)
  assert.equal(s.downloads,undefined)
  const receipt=s.receipts.get(pending.receipt)
  Object.assign(receipt,issued('extra'),{state:'done',publication_job:'scheduled'})
  await s.scheduled()
  s.start()
  const done=await s.flow('status',{workflow_id:p.workflow_id})
  assert.equal(done.status,'succeeded',done.message)
  assert.equal(done.data.refreshed_after_admission,true)
  assert.equal(done.data.source.passed,2)
  assert.equal(done.data.download_verified,true)
  assert.equal(s.downloads,1)
  assert.equal(s.writes.length,1)
  const dir=join(s.home,'.config','viawisp','workflows')
  for(const f of readdirSync(dir))assert.doesNotMatch(readFileSync(join(dir,f),'utf8'),/备用机场|extra|9{64}/)
})

test('admission refuses legacy endpoints and incomplete, wrong or stale publication evidence',async t=>{
  const old=setup(t)
  old.legacy=true
  old.sources.push({id:'extra',name:'备用机场'})
  assert.equal((await old.plan('source.add',{id:'daily'})).reason,'upgrade_required')
  assert.equal(old.previews.length,0)
  assert.equal(old.writes.length,0)
  for(const override of [{source:{passed:0}}, {source_id:'different'}, {delivery_sha256:null}, {stale:true}]){
    const s=setup(t)
    s.sources.push({id:'extra',name:'备用机场'})
    s.admission=override
    s.staleDownload=!!override.stale
    const plan=await s.plan('source.add',{id:'daily'})
    const response=await s.next(plan)
    assert.equal(response.status,'recoverable',response.message)
    if(override.stale){
      assert.equal(s.downloads,1)
      assert.equal(response.recovery.evidence.download_verified,false)
      assert.equal(response.next.arguments.workflow_id,plan.workflow_id)
    }
    assert.doesNotMatch(JSON.stringify(response),/9{64}/)
    assert.equal(s.writes.length,1)
    assert.equal(s.approvals.length,0)
  }
})

test('an unactivated source is not presented as a failed refresh or sent through undo',async t=>{
  const s=setup(t)
  s.sources.push({id:'extra',name:'备用机场'})
  s.admission={state:'failed',admission:'not_activated',can_undo:false,error:'build_failed',
    diagnostic:{code:'source_filtered',source_index:2,log:'raw-private'},
    source_report:[{}, {tested:4,filtered:4,passed:0,log:'raw-private',isolation_reasons:{unknown:'raw-private'}}]}
  const result=await s.next(await s.plan('source.add',{id:'daily'}))
  assert.equal(result.status,'failed')
  assert.match(result.summary.outcome,/未激活/)
  assert.equal(result.data.diagnostic.source_index,2)
  assert.equal(result.data.source_report[1].filtered,4)
  assert.doesNotMatch(JSON.stringify(result),/raw-private|9{64}|viawisp_recover/)
  assert.equal(s.writes.length,1)
})

test('task history follows checked anchors and cannot be supplied or edited by the model',async t=>{
  const s=setup(t)
  const q=await s.plan('workflow.run',{id:'daily',steps:['subscription.verify','subscription.refresh','subscription.verify']})
  const next=q.next.arguments.input
  assert.equal((await s.plan('workflow.run',{...next,ledger:[]})).status,'needs_input')
  s.start()
  const p=await s.next(q)
  assert.deepEqual(p.progress.steps.map(i=>i.state),['completed','needs_confirmation','pending'])
  const refreshed=await s.next(p)
  assert.equal(refreshed.progress.state,'continuing')
  assert.equal((await s.next(refreshed)).progress.state,'completed')
  assert.equal(s.writes.length,1)
  assert.equal(s.approvals.length,0)
})

test('54 combinations of a download check, failure condition and refresh skip a healthy link',async t=>{
  const s=setup(t)
  assert.equal(conditionCases.length,54)
  for(const request of conditionCases){
    const r=await s.flow('plan',{input:{request}})
    assert.equal(r.progress?.state,'completed_with_skips',request)
    assert.equal(r.data.verified,true)
    assert.equal(r.next,undefined)
  }
  assert.equal(s.previews.length,0)
  assert.equal(s.approvals.length,0)
  assert.equal(s.writes.length,0)
})

test('36 compound addition requests retain every requested step before asking for the source',async t=>{
  const s=setup(t)
  assert.equal(additionCases.length,36)
  for(const {prompt:request,steps} of additionCases){
    const r=await s.flow('plan',{input:{request}})
    assert.equal(r.progress?.state,'waiting',request)
    assert.equal(r.field,'addition')
    assert.deepEqual(r.progress.steps.map(item=>item.step),steps,request)
  }
  assert.equal(s.previews.length,0)
  assert.equal(s.writes.length,0)
})

function batchEditor(s){
  const simple=input=>s.flow('plan',{input})
  let page
  return {
    get result(){return page},
    async open(request='批量编辑日常的分组'){return page=await simple({request})},
    async pick(action,name){
      const choice=page.choices?.findIndex(c=>c.action===action&&(!name||c.name===name))+1
      assert.ok(choice>0,JSON.stringify({action,name,page}))
      return page=await simple({session_id:page.session_id,choice})
    },
    async type(answer){return page=await simple({session_id:page.session_id,answer})}
  }
}
test('batch wizard compiles two groups, keeps the draft on correction and never asks for a write in read-only mode',async t=>{
  const s=setup(t),e=batchEditor(s)
  s.profile.groups.push({name:'Ai',source:'ai',type:'fallback'})
  const first=await e.open('批量编译日常的分组，不保存')
  assert.equal(first.data.mode,'compile',JSON.stringify(first))
  assert.equal(first.editor,undefined)
  const invalid=await s.flow('plan',{input:{session_id:first.session_id,choice:99}})
  assert.equal(invalid.transition.terminal,false)
  assert.deepEqual(invalid.next,invalid.correction.retry)
  assert.equal(invalid.correction.max,first.choices.length)
  assert.equal(invalid.correction.retry.arguments.input.session_id,first.session_id)
  await e.pick('edit','自动切换')
  await e.pick('preset','performance')
  await e.pick('references')
  await e.pick('toggle','Ai')
  await e.pick('done')
  await e.pick('domains')
  await e.pick('replace')
  const wrong=await e.type('bad.example/path?secret')
  assert.equal(wrong.correction.code,'invalid_domains')
  assert.doesNotMatch(JSON.stringify(wrong),/secret/)
  await e.type('video.example，VIDEO.example')
  await e.pick('save')
  await e.pick('edit','Ai')
  await e.pick('preset','privacy')
  assert.equal((await e.type('日本和未知地区')).correction.code,'invalid_regions')
  await e.type('日本和新加坡')
  const refs=await e.pick('references')
  assert.deepEqual(refs.choices.filter(c=>c.action==='toggle').map(c=>c.name),['DIRECT','REJECT'])
  await e.pick('keep')
  const summary=await e.pick('save')
  assert.match(summary.summary.outcome,/已暂存 2 组/)
  const groups=[{name:'自动切换',preset:'performance',include:['Ai'],domains:['video.example']},
    {name:'Ai',preset:'privacy',allowed_regions:['JP','SG']}]
  assert.deepEqual(summary.data.groups,groups)
  const result=await e.pick('finish')
  assert.equal(result.status,'succeeded',JSON.stringify(result))
  assert.deepEqual(s.compiled[0].values.groups,groups)
  assert.equal(s.compiled.length,1)
  assert.equal(s.previews.length+s.writes.length+s.approvals.length,0)
})

test('batch uses a single guarded publication and one receipt followed by verification',async t=>{
  const s=setup(t),e=batchEditor(s)
  await e.open()
  await e.pick('create')
  assert.equal((await e.type('返回')).data.page,'groups')
  await e.pick('create')
  assert.equal((await e.type('自动切换')).correction.code,'group_exists')
  await e.type('影音')
  await e.pick('preset','basic')
  await e.pick('save')
  await e.pick('edit','自动切换')
  await e.pick('preset','performance')
  await e.pick('references')
  await e.pick('toggle','影音')
  await e.pick('done')
  await e.pick('save')
  await e.pick('remove')
  assert.equal((await e.pick('drop','影音')).reason,'reference_in_use')
  await e.pick('back')
  const preview=await e.pick('finish')
  assert.equal(preview.status,'needs_confirmation',JSON.stringify(preview))
  assert.equal(preview.risk,'high')
  assert.equal(s.approvals.length+s.writes.length,0)
  assert.equal(s.compiled.length,1)
  assert.equal(s.previews.length,1)
  assert.deepEqual(s.compiled[0],s.previews[0])
  assert.equal(s.previews[0].values.groups.length,2)
  const written=await s.next(preview)
  assert.equal(written.next?.arguments.intent,'subscription.verify',JSON.stringify(written))
  assert.equal((await s.next(written)).data.verified,true)
  assert.equal(s.writes.length,1)
  assert.equal(s.approvals.length,1)
  assert.deepEqual(s.writes[0],s.previews[0])
  assert.equal(s.routerCalls.length,0)
})

test('batch input cannot change targets, bypass permissions, revive stale edits or publish a drifting preview',async t=>{
  const s=setup(t)
  assert.equal((await s.plan('policy.batch',{id:'daily',groups:[]})).correction.field,'input')
  const q=await s.read('policy.batch.compile',{id:'daily'})
  assert.equal((await s.next(q,{choice:1,id:'spare'})).reason,'context_changed')
  assert.equal((await s.next(q,{choice:1})).data.page,'preset')
  assert.equal((await s.next(q,{choice:1})).status,'blocked')
  const e=batchEditor(s)
  await e.open()
  s.profile.groups[0].type='select'
  assert.equal((await e.pick('edit')).reason,'context_changed')
  await e.open()
  assert.equal((await e.pick('cancel')).reason,'cancelled')
  await e.open()
  s.now+=301000
  assert.equal((await e.pick('edit')).reason,'expired')
  assert.equal(s.compiled.length,0)
  await e.open()
  await e.pick('edit')
  await e.pick('preset','basic')
  await e.pick('save')
  s.drift=true
  assert.equal((await e.pick('finish')).reason,'context_changed')
  s.auth.admin=false
  assert.equal((await s.plan('policy.batch',{id:'daily'})).reason,'admin_required')
  assert.equal(s.writes.length+s.approvals.length,0)
})

test('field repairs use only known paths, offer real preset choices and never reflect the input value',async t=>{
  const s=setup(t)
  const result=await s.read('policy.compile',{id:'daily',groups:[{name:'自动切换',preset:'secret-preset'}]})
  assert.equal(result.correction.field,'groups.0.preset')
  assert.deepEqual(result.correction.choices,['basic','performance','privacy'])
  assert.doesNotMatch(JSON.stringify(result),/secret-preset/)
  assert.equal(s.compiled.length,0)
})

test('topic discovery returns one packaged section, never queries the user or expands an arbitrary path',async t=>{
  const fail=()=>assert.fail('help does not access a service')
  const dispatch=workflows({run:fail,manager:fail,router:fail,store:journal(setup(t).home)})
  const query=intent=>dispatch('discover',{intent})
  const index=await query('help')
  assert.ok(index.data.topics.length>=7)
  assert.equal(index.data.guide,undefined)
  for(const {intent,title} of index.data.topics){
    const topic=await query(intent)
    assert.equal(topic.data.title,title)
    assert.ok(topic.data.guide.length>10)
    assert.doesNotMatch(topic.data.guide,/^## /m)
    assert.equal(topic.next,undefined)
  }
  assert.equal((await query('help.__proto__')).reason,'unknown_intent')
  assert.equal((await query('help.nonexistent')).status,'blocked')
  assert.doesNotMatch((await query('help.policy')).data.guide,/router.diagnose/)
  assert.equal((await query('policy.batch')).data.tool,'viawisp_plan')
  assert.equal((await query('policy.batch.compile')).data.tool,'viawisp_status')
})

test('numbered correction is scoped to available groups and rechecks the original profile',async t=>{
  const s=setup(t)
  const input={id:'daily',preset:'performance',group:'错误名称'}
  const edit=()=>s.read('policy.compile',input)
  const q=await edit()
  assert.equal(q.correction.action,'choose')
  assert.deepEqual(q.choices,['自动切换'])
  assert.equal((await s.next(q,{group:'自动切换'})).status,'blocked')
  const compiled=await s.next(q,{choice:1})
  assert.equal(compiled.status,'succeeded')
  assert.deepEqual(s.compiled[0].values.groups,[{name:'自动切换',preset:'performance'}])
  const stale=await edit()
  s.profile.groups[0].type='select'
  assert.equal((await s.next(stale,{choice:1})).reason,'context_changed')
  assert.equal(s.writes.length+s.previews.length,0)
})

test('batch questions retain exclusions, use exact duplicate targets and discard unpublished drafts on restart',async t=>{
  const s=setup(t)
  const guarded=await s.plan('policy.batch',{id:'daily',forbid:['publish']})
  assert.equal(guarded.reason,'constraint_conflict')
  const e=batchEditor(s)
  s.subscriptions.push({...s.item,id:'same'})
  const duplicate=await e.open('批量编辑日常的分组，不要动软路由')
  assert.equal(duplicate.field,'id')
  const q=await s.flow('plan',{input:{session_id:duplicate.session_id,choice:1}})
  assert.equal(q.data.id,'daily')
  assert.equal(q.data.page,'groups')
  assert.equal(q.resumable,undefined)
  const fake=await s.flow('plan',{workflow_id:q.workflow_id,input:{choice:1,forbid:[]}})
  assert.equal(fake.status,'blocked')
  s.start()
  assert.equal((await s.flow('plan',{input:{session_id:q.session_id,choice:1}})).reason,'expired')
  s.subscriptions.pop()
  await e.open('批量编辑日常的分组，不要动软路由')
  await e.pick('edit')
  await e.pick('preset','basic')
  await e.pick('save')
  s.removesRouter=true
  assert.equal((await e.pick('finish')).reason,'constraint_conflict')
  assert.equal(s.writes.length+s.approvals.length,0)
})

test('bad single-group templates become numbered options without retaining untrusted text',async t=>{
  const s=setup(t)
  const prompt=await s.read('policy.compile',{id:'daily',group:'自动切换',preset:'private-invalid-template'})
  assert.equal(prompt.correction?.code,'unknown_preset')
  assert.doesNotMatch(JSON.stringify(prompt),/private-invalid-template/)
  assert.equal((await s.next(prompt,{preset:'basic'})).status,'blocked')
  const compiled=await s.next(prompt,{choice:2})
  assert.equal(compiled.status,'succeeded')
  assert.deepEqual(s.compiled[0].values.groups,[{name:'自动切换',preset:'performance'}])
  assert.equal(s.previews.length,0)
})

test('multi-group wording selects the right path and never drops a second operation',async t=>{
  const s=setup(t)
  for(const phrase of ['配置日常的两个分组','日常的多分组向导','批量编辑日常的分组'])
    assert.equal((await s.guide(phrase)).next?.arguments.intent,'policy.batch',phrase)
  for(const phrase of ['批量查看日常分组','批量编辑日常分组，不保存','只编译日常的多个分组'])
    assert.equal((await s.guide(phrase)).next?.arguments.intent,'policy.batch.compile',phrase)
  const mixed=await s.guide('批量编辑日常分组，然后升级服务端')
  assert.equal(mixed.reason,'incomplete_request')
  assert.equal(mixed.next,undefined)
})

test('detach rechecks remaining online nodes and asks before risking loss of service',async t=>{
  const s=setup(t)
  s.deny=true
  const plan=()=>s.plan('source.detach',{id:'daily',values:{source_id:'offline'}})
  const preview=await plan()
  assert.equal(preview.risk,'standard')
  s.samples[0].passed=0
  assert.equal((await s.next(preview)).reason,'context_changed')
  const risky=await plan()
  assert.equal(risky.risk,'high')
  assert.equal((await s.next(risky)).reason,'declined')
  assert.equal(s.writes.length,0)
  s.samples[0].passed=1
  assert.equal((await s.next(await plan())).status,'succeeded')
  assert.equal(s.approvals.length,1)
})

test('preview only retires the execution ID, including after target questions',async t=>{
  for(const request of ['先预览刷新日常订阅，不要执行','刷新日常订阅，只预览','刷新日常订阅，只看预览']){
    const s=setup(t)
    const p=await s.flow('plan',{input:request})
    assert.equal(p.preview_only,true)
    assert.equal(p.next,undefined)
    assert.equal((await s.flow('execute',{workflow_id:p.workflow_id,confirm:true})).reason,'expired')
    assert.equal(s.writes.length,0)
  }
})

test('preview-only survives answering a target question by number',async t=>{
  const s=setup(t)
  s.sources.push({id:'extra',name:'新来源'})
  const q=await s.flow('plan',{input:'给日常加个机场，只看预览'})
  const p=await s.flow('plan',{input:'选第2项'})
  assert.equal(q.field,'addition',q.message)
  assert.equal(p.preview_only,true,p.message)
  assert.equal(p.next,undefined)
  assert.equal(s.writes.length,0)
})

test('an unavailable prompt preserves the original high risk plan until approval',async t=>{
  const s=setup(t)
  s.unavailable=true
  const p=await s.flow('plan',{input:'暂停日常订阅'})
  assert.equal((await s.next(p)).reason,'approval_unavailable')
  assert.equal(s.writes.length,0)
  s.unavailable=false
  const restored=await s.flow('status',{workflow_id:p.workflow_id})
  assert.equal(restored.risk,'high')
  assert.equal((await s.next(restored)).status,'succeeded')
  assert.equal(s.writes.length,1)
})

test('cleanup skips a single miss, stale or failed builds cannot authorize silent removal',async t=>{
  for(const failure of [true,false]){
    const s=setup(t)
    s.samples[1].missing_runs=1
    const plan=()=>s.plan('workflow.run',{id:'daily',steps:['source.cleanup']})
    assert.equal((await plan()).data.skipped,true)
    s.samples[1].missing_runs=2
    s.samples[1].fetch_error='source_timeout'
    assert.equal((await plan()).data.skipped,true)
    s.samples[1].fetch_error='source_access'
    if(failure)s.item.last_build_failure={created:s.now}
    else s.item.updated_at=new Date(s.now-90000000).toISOString()
    assert.equal((await plan()).risk,'high')
    assert.equal(s.writes.length,0)
  }
})

test('private window, admission, cleanup, automatic name and download use the same target',async t=>{
  const s=setup(t)
  s.simulate=true
  s.start()
  const go=input=>s.flow('plan',{input})
  const q=await go('给日常订阅添加新机场，清理失效机场，按机场名称自动改名，验证下载')
  assert.equal(q.field,'source_name',q.message)
  let p=await go({session_id:q.session_id,answer:'新增来源'})
  for(let i=0;i<10;i++){
    assert.doesNotMatch(JSON.stringify(p),/b{32}/)
    if(!p.next)break
    p=await s.next(p)
  }
  assert.equal(p.progress?.state,'completed',p.message)
  assert.deepEqual(s.writes.map(r=>r.action),['source.add','source.detach','subscription.edit'])
  assert.equal(s.item.name,'保留-可用缓存-新增来源')
  assert.equal(s.approvals.length,0)
  assert.equal(p.data.verified,true)
})

test('testing the prompt cannot approve a pending change',async t=>{
  const s=setup(t)
  const p=await s.flow('plan',{input:'暂停日常订阅'})
  const check=await s.flow('plan',{input:'测试 Viawisp 确认弹窗'})
  assert.equal(check.data?.display_verified,true,check.message)
  assert.equal(s.writes.length,0)
  s.deny=true
  assert.equal((await s.next(p)).reason,'declined')
  assert.equal(s.approvals.length,2)
  assert.equal(s.writes.length,0)
})
