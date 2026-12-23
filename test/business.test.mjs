import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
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
  const samples=sources.map(({name},i)=>({name,state:['online','missing','cache'][i],candidates:i===1?0:2}))
  const item={id:'daily',name:'日常',pid:'p',summary:{sources:samples}}
  const s={home,sources,profile,samples,item,now:Date.now(),subscriptions:[item,{id:'spare',name:'备用',pid:'q'}],
    auth:{url:'https://example.test',admin:true},writes:[],approvals:[],receipts:new Map(),routerCalls:[]}
  const reply=result=>({structuredContent:{result}})
  let index=0
  const run=async(cmd,{data})=>{
    const op=cmd.join(' ')
    switch(op){
      case 'auth status':return reply(s.auth)
      case 'capability catalog':return reply({capabilities:[],scenes:[]})
      case 'doctor':return reply({api:2,task_protocol:1,source_workflows:1,policy_templates:1})
      case 'subscription list':return reply(s.subscriptions)
      case 'source list':return reply(sources)
      case 'profile list':return reply([profile])
      case 'subscription verify daily':
      case 'subscription verify spare':return reply({verified:!s.bad,id:cmd[2],nodes:8,groups:2,rules:4})
      case 'server policy_compile':
      case 'server task_plan':{
        const {action,id,values}=data.body
        const preview={action,id,affected:[id],before:structuredClone(profile),after:structuredClone(profile),refresh:true,reversible:true}
        if(action==='source.detach'){
          preview.source_id=values.source_id
          preview.after.sources=profile.sources.filter(k=>k!==values.source_id)
        }
        if(action==='policy.apply'){
          const [{name,preset}]=values.groups
          preview.compilation={validation:'offline_mihomo_groups',live_nodes_checked:false,
            bindings:[{name,preset}],changes:[{name,before:profile.groups[0],after:{type:'fallback',source:'ai'}}]}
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
        s.receipts.set(receipt,{receipt,action:change.action,state:'done',job:'test',can_undo:true,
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
    s.flow=workflows({run,clock,manager,router,services:new Map(),store:journal(home,clock),
      authorize:async prompt=>{s.approvals.push(prompt);return !s.deny}})
  }
  s.start()
  s.next=(r,input)=>s.flow(r.next.tool.slice(8),{...r.next.arguments,...(input&&{input})})
  s.plan=(intent,input)=>s.flow('plan',{intent,input})
  s.read=(intent,input)=>s.flow('status',{intent,input})
  s.guide=request=>s.flow('discover',{request})
  return s
}

test('recommend a bounded sequence in request order, keep exclusions and confirm each write',async t=>{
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
  assert.match(s.approvals[0],/可能是临时故障/)
  assert.equal(done.next.arguments.input.id,'daily')
  assert.deepEqual(done.next.arguments.input.steps,['subscription.verify'])
  s.start()
  const polled=await s.flow('status',{workflow_id:p.workflow_id})
  assert.deepEqual(polled.next,done.next)
  assert.equal(polled.diff.abbreviated,true)
  assert.equal((await s.next(polled)).data.verified,true)
  assert.deepEqual(s.writes.map(x=>x.action),['source.detach'])
  assert.equal(s.approvals.length,1)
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
  Object.assign(s.samples[2],{state:'missing',candidates:0})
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
