import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {workflows} from '../agent/workflow.mjs'
import {journal} from '../agent/workflow-state.mjs'
import {management} from '../agent/management.mjs'
import {taskManager} from '../agent/tasks.mjs'

const handle='e'.repeat(32)
const service='https://service.example.test'
const reply=result=>({structuredContent:{result}})
const plan=(intent,input={})=>({intent,input})
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'viawisp-guidance-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const state={auth:{url:service,admin:true},sources:[],profiles:[],subscriptions:[],writes:[],receipts:new Map(),home}
  let counter=0
  const run=async(cmd,{data})=>{
    const op=cmd.join(' ')
    switch(op){
      case 'auth status':return reply(state.auth)
      case 'capability catalog':return reply({capabilities:[],scenes:[]})
      case 'doctor':return reply({api:2,task_protocol:1,source_workflows:1,source_preflight:1})
      case 'source list':return reply(state.sources)
      case 'profile list':return reply(state.profiles)
      case 'subscription list':return reply(state.subscriptions)
      case 'subscription verify sub':return reply({verified:!state.bad,id:'sub',nodes:7,groups:3,rules:24})
      case 'server task_plan':{
        const {action,id}=data.body
        const receipt=String(++counter).padStart(32,'0')
        return reply({preview:{action,id},expires:9999999999,ticket:'9999999999.'+receipt+'.'+'b'.repeat(64)})
      }
      case 'server task_execute':{
        const {ticket,change}=data.body
        const receipt=ticket.split('.')[1]
        const {action,id,values}=change
        state.writes.push(change)
        const item={receipt,action,state:'done'}
        if(action==='source.import')state.sources.push({id,name:values.name})
        if(action==='profile.create')state.profiles.push({id,...values})
        if(action==='subscription.create'){
          state.subscriptions.push({id:'sub',pid:id,name:values.name})
          Object.assign(item,{job:'job',subscription:'sub',passed:7})
        }
        state.receipts.set(receipt,item)
        if(state.lost)throw Error('network_error')
        return reply({receipt})
      }
      default:
        if(cmd[1]==='receipt')return reply(state.receipts.get(cmd[2]))
        throw Error(op)
    }
  }
  state.start=router=>{
    const manager=management({run,services:new Map(),mode:'workflow',versions:()=>({server:'test',router:{}}),dependencies:()=>({})})
    const flow=workflows({run,manager,router,services:new Map(),store:journal(home),authorize:async()=>true})
    state.flow=flow
    state.next=(r,input)=>flow(r.next.tool.slice(8),{...r.next.arguments,...(input&&{input})})
    state.status=r=>flow('status',{workflow_id:r.workflow_id})
  }
  state.start()
  return state
}

test('request returns a bounded read-only shortlist, gates permissions and does not echo private text',async t=>{
  const s=fixture(t)
  const suggest=request=>s.flow('discover',{request})
  assert.deepEqual((await suggest('开启纯观察')).data.candidates.map(c=>c.intent),['router.status'])
  const upgrade=await suggest('请升级服务端，软路由暂时不用升级。https://secret.invalid/hidden')
  assert.deepEqual(upgrade.data.candidates.map(c=>c.intent),['server.upgrade'])
  assert.deepEqual(upgrade.next,{tool:'viawisp_plan',arguments:plan('server.upgrade')})
  assert.doesNotMatch(JSON.stringify(upgrade),/secret|hidden|subscriptions|intents/)
  assert.equal((await suggest('检查订阅下载')).next.arguments.intent,'subscription')
  assert.equal((await suggest('不要升级软路由')).next,undefined)
  assert.equal((await suggest('未知操作')).data.candidates.length,0)
  assert.equal((await s.flow('discover',{intent:'server.setup',request:'升级'})).reason,'invalid_request')
  assert.equal((await s.flow('discover',{intent:'source.import'})).summary.outcome,'已获取参数格式')
  s.auth.admin=false
  assert.equal((await suggest('升级服务端')).next.arguments.intent,'server.connect')
  s.auth.migration_pending=true
  assert.equal((await suggest('升级服务端')).next.arguments.intent,'auth.migrate')
  assert.equal(s.writes.length,0)
})

test('unique subscription and profile are reused, explicit mismatches and multiple choices never silently fall back',async t=>{
  const s=fixture(t)
  s.subscriptions.push({id:'sub',name:'测试',pid:'p'})
  const check=input=>s.flow('status',plan('subscription.verify',input))
  assert.match((await check()).summary.outcome,/7 个节点/)
  assert.equal((await check({subscription_name:'不存在'})).status,'needs_selection')
  const edit=await s.flow('plan',plan('subscription.edit',{values:{name:'更名'}}))
  assert.equal(edit.data.preview.id,'sub')
  s.profiles.push({id:'p',name:'测试',sources:['one']})
  assert.equal((await s.flow('plan',plan('subscription.create'))).data.preview.id,'p')
  s.profiles.push({id:'p2',name:'测试二',sources:['two']})
  s.start()
  assert.equal((await s.flow('plan',plan('subscription.create'))).field,'id')
  s.subscriptions.push({id:'second',name:'测试',pid:'p'})
  assert.equal((await check()).status,'needs_selection')
  assert.equal((await check({subscription_name:'测试'})).status,'needs_selection')
  assert.equal(s.writes.length,0)
})

test('setup separates import, default profile and publication approvals, resumes by receipt and validates the published id',async t=>{
  const s=fixture(t)
  const start=()=>s.flow('plan',plan('subscription.setup'))
  const name=await start()
  assert.equal(name.field,'source_name')
  const secret=await s.next(name,{source_name:'示例'})
  assert.equal(secret.field,'handle')
  let step=await s.next(secret,{handle})
  for(const [index,action] of ['source.import','profile.create','subscription.create'].entries()){
    assert.equal(step.status,'needs_confirmation',JSON.stringify(step))
    assert.equal(step.data.action,action)
    assert.equal(s.writes.length,index)
    assert.doesNotMatch(JSON.stringify(step),new RegExp(handle))
    s.lost=index===2
    const result=await s.next(step)
    assert.equal(s.writes.length,index+1)
    assert.equal(result.status,s.lost?'recoverable':'succeeded')
    s.start()
    const recovered=await s.status(step)
    assert.equal(recovered.status,'succeeded')
    assert.doesNotMatch(JSON.stringify(recovered),new RegExp(handle))
    step=await s.next(recovered)
  }
  assert.deepEqual(Object.keys(s.writes[1].values).sort(),['name','sources'])
  assert.equal(step.data.verified,true)
  assert.match(step.summary.outcome,/7 个节点/)
  const reused=await start()
  assert.equal(reused.next.tool,'viawisp_status')
  assert.equal(reused.next.arguments.input.id,'sub')
  s.bad=true
  assert.equal((await s.next(reused)).reason,'download_unverified')
  assert.equal(s.writes.length,3)
  const dir=join(s.home,'.config','viawisp','workflows')
  for(const f of readdirSync(dir))assert.doesNotMatch(readFileSync(join(dir,f),'utf8'),new RegExp(handle+'|示例|ticket'))
})

test('setup directs disconnected users to a separate service plan and never replaces an existing source',async t=>{
  const s=fixture(t)
  const setup=input=>s.flow('plan',plan('subscription.setup',input))
  s.auth={admin:false}
  const start=await setup()
  assert.equal(start.next.arguments.intent,'server.setup')
  assert.equal((await s.next(start)).field,'domain')
  s.auth={url:service,admin:true}
  const reuse=await s.flow('plan',plan('server.setup',{onboard:true}))
  assert.equal(reuse.next.arguments.intent,'subscription.setup')
  assert.equal((await s.next(reuse)).field,'source_name')
  s.sources.push({id:'a',name:'甲'},{id:'b',name:'乙'})
  assert.equal((await setup()).field,'source_id')
  assert.equal((await setup({source_name:'甲',handle})).reason,'source_conflict')
  assert.equal((await setup({source_id:'a',domain:'wrong.example.test'})).reason,'wrong_service')
  assert.equal(s.writes.length,0)
})

test('a pending publication or mismatched receipt never advances to download verification',async t=>{
  const s=fixture(t)
  s.sources.push({id:'a',name:'示例'})
  s.profiles.push({id:'p',name:'示例',sources:['a']})
  const preview=await s.flow('plan',plan('subscription.setup',{profile_id:'p'}))
  assert.equal(preview.data.action,'subscription.create')
  s.lost=true
  const unknown=await s.next(preview)
  const receipt=s.receipts.get(unknown.receipt)
  receipt.state='queued'
  s.start()
  const pending=await s.status(unknown)
  assert.equal(pending.status,'running')
  assert.deepEqual(pending.next.arguments,{workflow_id:preview.workflow_id})
  receipt.state='done'
  receipt.action='source.import'
  const mismatch=await s.status(unknown)
  assert.equal(mismatch.status,'recoverable')
  assert.equal(mismatch.next,undefined)
  receipt.action='subscription.create'
  delete receipt.subscription
  assert.equal((await s.status(unknown)).status,'recoverable')
  receipt.subscription='sub'
  const done=await s.status(unknown)
  assert.equal(done.next.arguments.intent,'subscription.verify')
  assert.equal(s.writes.length,1)
})

test('router previews inherit current window and mode, distinguish local connection from registration and stop on drift',async t=>{
  const s=fixture(t)
  const router_id='a'.repeat(32),connection_id='c'.repeat(24)
  const desired={mode:'standard',seconds:360,video_probe:false,report_choices:false,generation:1}
  const row={router_id,state:'healthy',collection:{desired}}
  const rows=[row]
  const calls=[]
  const preview=async(op,args)=>{
    calls.push([op,args])
    if(op==='status')return {status:'status',service,routers:rows,next:{kind:'done',message:'查询'}}
    if(op==='collection'&&!args.action)return {...row,status:'collection',next:{kind:'done',message:'设置'}}
    return {...row,collection:{desired:{...desired,generation:s.drift?2:1}},status:'ready',
      next:{kind:'confirm',tool:op==='plan'?'openclash_router_apply':'viawisp_execute',
        arguments:{...args,revision:'f'.repeat(24)},message:'核对'}}
  }
  const router=taskManager({request:preview,workflow:async()=>({next:{connections:[{connection_id}]}})})
  s.start(router)
  const change=()=>s.flow('plan',plan('router.collection',{video_probe:true}))
  const result=await change()
  assert.equal(result.status,'needs_confirmation',JSON.stringify(result))
  assert.deepEqual(result.data.resolved,{router_id,mode:'standard',seconds:360,video_probe:true})
  const local=await s.flow('plan',plan('router.upgrade'))
  assert.deepEqual(local.data.resolved,{connection_id})
  s.start(router)
  s.drift=true
  assert.equal((await change()).reason,'context_changed')
  rows.push({...row,router_id:'b'.repeat(32)})
  assert.equal((await change()).status,'needs_selection')
  assert.ok(calls.every(([op])=>!op.includes('apply')))
})

test('colloquial requests retain exclusions, distinguish a version question and never suggest execution',async t=>{
  const s=fixture(t)
  s.subscriptions.push({id:'sub',name:'日常',pid:'p'})
  const suggest=request=>s.flow('discover',{request})
  for(const [request,tool,intent,input={}] of [
    ['服务端升级一下软路由先不动','plan','server.upgrade'],
    ['只升级服务器不升级软路由','plan','server.upgrade'],
    ['不要升级服务端，只升级软路由','plan','router.upgrade'],
    ['只查一下服务器有没有更新，不要升级','status','versions',{scope:'server'}],
    ['软路由是否需要升级？','status','versions',{scope:'router'}],
    ['帮我看看上次升级到底完成没有','status','workflow.latest',{scope:'all',upgrade:true}],
    ['软路由心跳离线，检查一下能否连接服务端','diagnose','router.diagnose',{check_service:true}],
    ['验证软路由的订阅下载和加载状态','diagnose','router.diagnose',{verify_subscription:true}],
    ['验证这台软路由的订阅下载和加载状态','status','router.discover'],
    ['帮我看看日常的延迟','diagnose','network',{id:'sub'}],
    ['验证「日常」的订阅下载','status','subscription.verify',{id:'sub'}],
    ['验证「不存在」的订阅下载','status','subscription'],
    ['更新订阅，不要动日常','status','subscription']
  ]){
    const r=await suggest(request)
    assert.deepEqual(r.next,{tool:'viawisp_'+tool,arguments:plan(intent,input)},request)
  }
  assert.equal((await suggest('服务端和软路由都升级')).next,undefined)
  assert.equal((await suggest('不要升级软路由')).next,undefined)
  const versions=await s.next(await suggest('服务器有没有更新'))
  assert.equal(versions.data.scope,'server')
  assert.equal(versions.data.collectors,undefined)
  assert.equal(versions.data.server.state,'unknown')
  assert.equal((await suggest('检查刚才的订阅下载情况')).next.arguments.intent,'subscription')
  await s.flow('status',plan('subscription',{id:'sub'}))
  const verified=await s.next(await suggest('检查刚才的订阅下载情况'))
  assert.equal(verified.data.verified,true)
  assert.equal(s.writes.length,0)
})

test('suggestions carry a verified id through scoped questions, receipt loss and latest-task lookup',async t=>{
  const s=fixture(t)
  s.subscriptions.push({id:'sub',name:'日常',pid:'p'},{id:'b',name:'旅行',pid:'q'})
  const request=()=>s.flow('discover',{request:'帮我把日常换个名字'})
  const r=await request()
  assert.deepEqual(r.next.arguments,plan('subscription.edit',{id:'sub'}))
  const q=await s.next(r)
  assert.equal(q.field,'values')
  assert.equal(q.data.schema.properties.name.type,'string')
  assert.equal((await s.next(q,{id:'b',values:{name:'新日常'}})).reason,'context_changed')
  const p=await s.next(q,{values:{name:'新日常'}})
  assert.equal(p.status,'needs_confirmation')
  assert.equal(p.data.preview.id,'sub')
  assert.equal(s.writes.length,0)
  s.lost=true
  const result=await s.next(p)
  assert.equal(result.status,'recoverable')
  assert.equal(result.recovery.evidence.receipt_state,'done')
  assert.equal(result.next.tool,'viawisp_status')
  assert.equal(result.next.arguments.workflow_id,p.workflow_id)
  s.start()
  const last=await s.flow('status',plan('workflow.latest'))
  assert.equal(last.next.arguments.workflow_id,p.workflow_id)
  assert.equal((await s.next(last)).status,'succeeded')
  assert.equal((await s.flow('status',plan('workflow.latest',{scope:'server',upgrade:true}))).data.found,false)
  s.auth.url='https://another.example.test'
  assert.equal((await s.flow('status',plan('workflow.latest'))).data.found,false)
  assert.equal(s.writes.length,1)
})

test('download failure runs only a bounded read and returns safe evidence and a history query',async t=>{
  const s=fixture(t)
  s.subscriptions.push({id:'sub',name:'日常',pid:'p',summary:{sources:[{state:'offline',name:'private-data'}]}})
  s.bad=true
  const result=await s.flow('status',plan('subscription.verify'))
  assert.equal(result.status,'blocked')
  assert.equal(result.recovery.read_only,true)
  assert.equal(result.recovery.check,'diagnose')
  assert.deepEqual(result.recovery.evidence.issues,['source_degraded'])
  assert.deepEqual(result.next,{tool:'viawisp_status',arguments:plan('history',{id:'sub'})})
  assert.doesNotMatch(JSON.stringify(result),/private-data/)
  assert.match(result.summary.next_step,/来源异常/)
  assert.equal(s.writes.length,0)
})

test('a review starting with verification has no executable follow-up and a changed preview cannot run',async t=>{
  const s=fixture(t)
  s.subscriptions.push({id:'sub',name:'日常',pid:'p',paused:0})
  const preview=await s.flow('plan',plan('workflow.run',{id:'sub',preview_only:true,
    steps:['subscription.verify','subscription.refresh']}))
  assert.equal(preview.status,'succeeded',preview.message)
  assert.equal(preview.preview_only,true)
  assert.equal(preview.next,undefined)
  assert.equal(preview.transition.terminal,true)
  const request=await s.flow('plan',plan('subscription.refresh',{id:'sub',forbid:['other_subscriptions']}))
  assert.equal(request.status,'needs_confirmation',request.message)
  request.data.preview.affected=['sub','other']
  const decision=await s.next(request)
  assert.equal(decision.reason,'constraint_conflict')
  assert.deepEqual(s.writes,[])
})

test('router service diagnosis uses only a unique trusted local association on explicit follow-up',async t=>{
  const s=fixture(t)
  const connections=[{connection_id:'a'.repeat(24)}],calls=[]
  s.start(async(tool,args)=>{
    calls.push([tool,args])
    return {status:'done',data:tool==='discover'?{connections,service}:{reachable:true},next:{message:'只读'}}
  })
  const suggestion=await s.flow('discover',{request:'软路由心跳离线，检查一下能否连接服务端'})
  assert.equal(calls.length,0)
  assert.equal((await s.next(suggestion)).data.reachable,true)
  assert.deepEqual(calls,[['discover',{local_only:true}],['diagnose',{connection_id:'a'.repeat(24),check_service:true}]])
  const device=await s.flow('discover',{request:'检查软路由的订阅文件和运行节点'})
  assert.equal((await s.next(device)).data.reachable,true)
  assert.deepEqual(calls.at(-1),['diagnose',{connection_id:'a'.repeat(24),verify_subscription:true}])
  connections.push({connection_id:'b'.repeat(24)})
  const select=await s.next(device)
  assert.equal(select.status,'needs_selection')
  assert.equal(select.next.arguments.input.verify_subscription,true)
  const q=await s.next(suggestion)
  assert.equal(q.status,'needs_selection')
  assert.equal(q.field,'connection_id')
  assert.equal(q.next.arguments.input.check_service,true)
  const trace=await s.flow('diagnose',{intent:'router.diagnose',input:{trace_service:true}})
  assert.equal(trace.status,'needs_selection')
  assert.equal(trace.next.arguments.input.trace_service,true)
  connections.length=0
  const missing=await s.next(suggestion)
  assert.equal(missing.next.tool,'viawisp_status')
  assert.deepEqual(calls.filter(([k])=>k==='diagnose').map(([,v])=>v),[
    {connection_id:'a'.repeat(24),check_service:true},
    {connection_id:'a'.repeat(24),verify_subscription:true}
  ])
})
