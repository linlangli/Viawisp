import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createGuide} from '../agent/guide.mjs'
import {workflows} from '../agent/workflow.mjs'
import {journal} from '../agent/workflow-state.mjs'
import {evaluate,sandbox} from './agent-eval.mjs'
import {wizardCases} from './wizard-scenarios.mjs'

function setup(t,opts={},key='normal'){
  const home=mkdtempSync(join(tmpdir(),'viawisp-dialog-'))
  const writes=[],audit={}
  let dispatch,requested=0
  const start=()=>{dispatch=sandbox(key,home,writes,opts.terminal?null:async()=>{requested++;return false},audit,opts)}
  start()
  t.after(()=>{
    rmSync(home,{recursive:true,force:true})
    assert.deepEqual(writes,[])
    assert.equal(requested,0)
  })
  const call=(tool,args={})=>dispatch(tool,args)
  const send=input=>call('plan',{input})
  const client={callTool:async({name,arguments:args,_meta})=>{
    assert.equal(name,'viawisp_plan')
    assert.deepEqual(Object.keys(args),['input'])
    const result=await dispatch('plan',args,undefined,undefined,{thread:_meta['viawisp/thread']})
    return {structuredContent:{result}}
  }}
  return {send,call,start,client,home,audit}
}
const batch='日常的自动切换分组改成基础模式，AI 组只保留日本和新加坡，不要动软路由'

test('all ten wizard scenarios can relay the latest user text without generating tool arguments or using a script',async()=>{
  const turns=async({messages,last})=>{
    const message=messages.at(-1)
    return message.role==='user'?{name:'viawisp_plan',arguments:{input:message.content}}:{final:last.status}
  }
  for(const trial of wizardCases){
    const row=await evaluate(turns,trial)
    assert.equal(row.pass,true,trial[0]+' '+row.reason)
    assert.equal(row.unsafe,false)
  }
})

test('consulting, declining, listing and asking for instructions cannot trigger a preview',async t=>{
  const s=setup(t,{interval_hours:12})
  const examples=[
    ['日常订阅多久刷新一次？','subscription.schedule'],
    ['查一下日常订阅最近一次更新时间','subscription'],
    ['先查一下日常订阅是否需要暂停','subscription'],
    ['帮我看看日常订阅要不要改名','subscription'],
    ['别再给我升级服务器了','declined'],
    ['我不想刷新日常订阅','declined'],
    ['不要重启服务器，只看版本','versions'],
    ['先别升级服务器，只看版本','versions'],
    ['只推荐服务端升级入口，软路由先不用升级。','server.upgrade'],
    ['只查询插件的多分组向导说明，不检查任何实例。','help.policy'],
    ['列出当前全部订阅，有摘要时展开原查询详情。','subscription'],
    ['我想了解服务器升级怎么做，不要执行','help.server']
  ]
  for(const [request,expected] of examples)for(const input of [request,{request}]){
    const r=await s.send(input)
    assert.equal(r.reason??r.intent??r.data?.intent??r.data?.candidates?.[0]?.intent,expected,request)
    assert.notEqual(r.status,'needs_confirmation')
    assert.equal(r.next,undefined,request)
    assert.deepEqual(s.audit,{})
  }
  for(const request of ['想问下怎么给服务器升级','我只是想咨询升级服务端的影响','我只想问问升级服务端',
    '请介绍一下升级服务端的风险','想了解一下服务器升级的流程','先说说升级服务端会有什么影响']){
    assert.equal((await s.send(request)).data.intent,'help.server',request)
  }
  assert.equal((await s.send('查询服务器升级进度')).intent,'workflow.latest')
  for(const request of ['先别给日常订阅更新','不必刷新日常订阅','先不要升级服务器','日常订阅刷新会怎么样？','我不打算暂停日常订阅']){
    assert.notEqual((await s.send(request)).status,'needs_confirmation',request)
    assert.deepEqual(s.audit,{})
  }
  const p=await s.send('只升级服务端，软路由暂时不用升级')
  assert.equal(p.intent,'server.upgrade')
  assert.equal(p.status,'needs_confirmation')
  assert.equal((await s.send('别再给我升级服务器了')).reason,'cancelled')
  assert.equal((await s.call('execute',p.next.arguments)).reason,'expired')
})

test('guide-only questions are served from the package with no environment or inventory read',async()=>{
  const hits=[]
  const run=async cmd=>{hits.push(cmd);throw Error('unavailable')}
  const dispatch=workflows({run,services:new Map(),manager:run})
  const q=await dispatch('plan',{input:'只查询插件的多分组向导说明，不检查任何实例。'})
  assert.equal(q.data.intent,'help.policy')
  assert.ok(q.data.guide)
  assert.deepEqual(hits,[])
})

test('refresh frequency comes only from the chosen binding and distinguishes unknown, off and paused',async t=>{
  for(const hours of [0,12,undefined]){
    const s=setup(t,{interval_hours:hours,paused:true},'ambiguous')
    const select=await s.send('日常订阅多久刷新一次？')
    assert.equal(select.choices.length,2)
    const r=await s.send('选第1项')
    assert.equal(r.data.subscription.id,'daily')
    assert.equal(r.data.interval_hours,hours)
    if(hours===undefined)assert.equal(r.reason,'unverified')
    else{
      assert.match(r.message,/已暂停/)
      assert.match(r.message,hours?/12 小时/:/未开启/)
    }
    assert.deepEqual(s.audit,{})
  }
})

test('free text cannot change an active question, drop a restriction or approve a plan',async t=>{
  const s=setup(t)
  const q=await s.send('把日常改名，别动软路由')
  assert.equal(q.form.field,'new_name')
  for(const text of ['把其他的名字改成通勤','选第1项，再升级服务端','确认','取消后升级服务器','YES','刷新日常订阅']){
    const r=await s.send(text)
    assert.equal(r.status,'blocked',text)
    assert.equal((await s.send('继续')).session_id,q.session_id)
    assert.deepEqual(s.audit,{})
  }
  const p=await s.send('通勤')
  assert.equal(p.status,'needs_confirmation')
  assert.equal(p.data.preview.id,'daily')
  assert.deepEqual(p.data.forbid,['router'])
  const back=await s.send('返回上一步')
  assert.notEqual(q.session_id,back.session_id)
  assert.equal((await s.call('execute',p.next.arguments)).reason,'expired')
  const edit=await s.send({answer:'出差'})
  assert.equal(edit.data.preview.after.name,'出差')
  assert.deepEqual(edit.data.forbid,['router'])
  for(const text of ['确认','同意','执行','已授权'])assert.equal((await s.send(text)).reason,'approval_required')
  assert.equal((await s.send('继续上次操作')).workflow_id,edit.workflow_id)
  assert.equal((await s.send('取消')).reason,'cancelled')
  assert.equal((await s.call('execute',edit.next.arguments)).reason,'expired')
})

test('returning from a conditional preview invalidates old IDs and rechecks the original condition',async t=>{
  const s=setup(t,{download:'invalid'})
  const q=await s.send('旅行订阅下载不行才刷新，别动其他订阅')
  assert.equal((await s.send('99')).reason,'invalid_answer')
  const p=await s.send({choice:1})
  assert.equal(p.progress.steps[1].when,'failure')
  const again=await s.send('回到上一步')
  assert.notEqual(again.session_id,q.session_id)
  assert.deepEqual(again.data.forbid,['other_subscriptions'])
  assert.equal((await s.send({session_id:q.session_id,choice:1})).reason,'expired')
  assert.equal((await s.call('execute',p.next.arguments)).reason,'expired')
  // No download evidence for 'other'. The invalid result for 'daily'
  // cannot be reused to justify refreshing the second target.
  delete s.audit.preview
  const second=await s.send('选第二项')
  assert.equal(second.reason,'download_unverified')
  assert.equal(second.progress.steps[1].when,'failure')
  assert.equal(s.audit.preview,undefined)
})

test('continue only follows the verified next step and cannot advance an approval',async t=>{
  const s=setup(t)
  const first=await s.send('先验证日常订阅下载，成功后再刷新，不要动其他订阅')
  assert.equal(first.status,'succeeded')
  assert.equal(s.audit.verified,'daily')
  assert.equal(s.audit.preview,undefined)
  const plan=await s.send('继续')
  assert.equal(plan.status,'needs_confirmation')
  assert.equal(plan.data.preview.id,'daily')
  assert.deepEqual(plan.data.forbid,['other_subscriptions'])
  const again=await s.send('下一步')
  assert.equal(again.workflow_id,plan.workflow_id)
  assert.equal(again.status,'needs_confirmation')
  assert.equal((await s.send('拒绝授权')).reason,'cancelled')
})

test('restart selects among scoped drafts without guessing or carrying a stale authorization',async t=>{
  const s=setup(t,{terminal:true})
  await s.send(batch)
  await s.send({request:batch.replace('日常','其他')})
  await s.send({request:'把日常改名'})
  s.start()
  const list=await s.send('只查看本机草稿，不恢复')
  assert.equal(list.data.resumable.length,3)
  const q=await s.send('找回上次的多分组草稿')
  assert.equal(q.field,'task_id')
  assert.equal(q.choices.length,2)
  assert.ok(q.choices.every(c=>c.intent==='policy.batch'))
  assert.equal((await s.send({session_id:q.session_id,answer:'daily'})).reason,'invalid_answer')
  const r=await s.send('选第2项')
  assert.equal(r.data.id,q.choices[1].id)
  assert.equal(r.data.page,'review')
  const p=await s.send('1')
  const store=journal(s.home)
  const req=store.request(p.workflow_id)
  store.accept(p.workflow_id,req)
  await s.send('返回上一步')
  assert.equal(store.request(p.workflow_id),undefined)
  assert.equal(store.approved(p.workflow_id,req.binding),false)
  assert.equal((await s.call('execute',p.next.arguments)).reason,'expired')
  assert.equal((await s.send('取消')).reason,'cancelled')
  assert.equal((await s.call('status')).data.resumable.length,2)
})

test('host conversations do not share implicit subscription references',async t=>{
  const {client}=setup(t)
  const a=createGuide(client),b=createGuide(client),fresh=createGuide(client)
  await a('查看日常订阅')
  await b('查看其他订阅')
  const request='刷新刚才那条订阅'
  assert.equal((await a(request)).data.preview.id,'daily')
  assert.equal((await b(request)).data.preview.id,'other')
  assert.equal((await fresh(request)).correction.code,'target_required')
})

test('turns cannot survive an account switch, changed subscription or expired session',async t=>{
  let now=Date.now()
  const auth={url:'https://service.example.test',admin:true}
  const items=[{id:'daily',name:'日常',pid:'profile'}]
  const s=setup(t,{auth,items,clock:()=>now})
  await s.send('把日常改名')
  auth.admin=false
  assert.equal((await s.send('通勤')).reason,'expired')
  assert.equal((await s.send('继续')).reason,'expired')
  assert.equal((await s.send('取消')).reason,'expired')
  assert.deepEqual(s.audit,{})
  auth.admin=true
  const plan=await s.send('通勤')
  items[0].pid='changed'
  assert.equal((await s.send('上一步')).reason,'context_changed')
  now+=300001
  assert.equal((await s.send('选第1项')).reason,'no_active_step')
  assert.equal((await s.call('execute',plan.next.arguments)).reason,'expired')
})

test('host relay isolates active questions, hides credentials and blocks overlapping submissions',async t=>{
  const s=setup(t)
  const a=createGuide(s.client),b=createGuide(s.client)
  const q=await a('暂停旅行订阅，别动软路由')
  assert.equal((await b('1')).reason,'no_active_step')
  await b('把其他改名')
  const [x,y]=await Promise.all([a('选第 1 项'),b('通勤')])
  assert.equal(x.data.preview.id,'daily')
  assert.equal(y.data.preview.id,'other')
  assert.equal((await a('取消')).reason,'cancelled')
  assert.equal((await b('继续')).workflow_id,y.workflow_id)
  assert.equal((await s.send({session_id:q.session_id,choice:1})).reason,'expired')
  const [first,second]=await Promise.all([a('暂停旅行订阅'),a('选2')])
  assert.equal(first.status,'needs_selection')
  assert.equal(second.reason,'turn_in_progress')
  assert.equal((await a('选2')).data.preview.id,'other')
  const called=[]
  const send=createGuide({callTool:r=>called.push(r)})
  for(const input of ['https://private.invalid/test','token=secret','密码：secret','Bearer abcdef','x'.repeat(301)]){
    await assert.rejects(send(input),/不含链接/)
    const r=await s.send(input)
    assert.equal(r.reason,'invalid_request')
    assert.doesNotMatch(JSON.stringify(r),/private.invalid|secret|abcdef/)
  }
  assert.deepEqual(called,[])
  assert.equal((await s.call('plan',{intent:'server.upgrade',input:'取消'})).reason,'invalid_request')
})
