import {interactiveApproval,requiresApproval} from '../agent/workflow-approval.mjs'
import test from 'node:test'
import {issued} from './admission-fixture.mjs'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readdirSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {workflows} from '../agent/workflow.mjs'
import {emergencyStep,gatewayStep} from '../agent/workflow-emergency.mjs'
import {approvalProblem,journal} from '../agent/workflow-state.mjs'
import {management} from '../agent/management.mjs'

test('terminal diagnostics distinguish expired, absent and cancelled plans',()=>{
  assert.match(approvalProblem(undefined,100),/找不到/)
  assert.match(approvalProblem({expires:100},100),/过期/)
  assert.match(approvalProblem({expires:200},100,'yes'),/已取消/)
  assert.equal(approvalProblem({expires:200},100),undefined)
})

function home(t){
  const dir=mkdtempSync(join(tmpdir(),'viawisp-v2-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
test('installed default is the six-tool workflow interface with per-intent input contracts',async t=>{
  const client=new Client({name:'workflow',version:'1'})
  await client.connect(new StdioClientTransport({command:resolve('bin/viawisp'),args:['mcp'],env:{HOME:home(t)},stderr:'ignore'}))
  t.after(()=>client.close())
  const tools=(await client.listTools()).tools
  assert.equal(tools.length,6)
  assert.ok(tools.every(t=>Object.keys(t.inputSchema.properties).length<=3))
  const call=async(name,args={})=>(await client.callTool({name:'viawisp_'+name,arguments:args})).structuredContent.result
  const env=await call('discover',{local_only:true})
  assert.equal(env.protocol,2)
  assert.equal(env.data.server_check,'skipped')
  for(const [tool,intents] of Object.entries(env.data.intents)){
    for(const intent of intents){
      const info=await call('discover',{intent})
      assert.equal(info.data.tool,'viawisp_'+tool,intent)
      assert.equal(info.data.input.type,'object')
    }
  }
  const bad=await call('plan',{intent:'source.add',input:{values:{url:'https://private.invalid'}}})
  assert.equal(bad.status,'needs_input')
  assert.doesNotMatch(JSON.stringify(bad),/private.invalid/)
  assert.equal((await call('plan',{intent:'server.deploy'})).status,'blocked')
})

function fixture(t){
  const state={home:home(t),auth:{url:'https://example.test',admin:true},now:Date.now(),instance:'a'.repeat(32),
    reads:[],writes:[],approve:true,services:new Map(),active:'old',receipt:'f'.repeat(32),
    subscriptions:[{name:'同名',id:'one',pid:'p'},{name:'同名',id:'two',pid:'p'}]}
  const reply=result=>({structuredContent:{result}})
  async function run(cmd,{data}){
    const op=cmd.join(' ')
    state.reads.push(op)
    switch(op){
      case 'auth status':return reply(state.auth)
      case 'server emergency':
        if(data){
          state.writes.push(data.action)
          assert.equal(data.origin,state.auth.url)
          assert.equal(data.revision,state.emergency.revision)
          state.emergency={...state.emergency,enabled:false,ready:false,revision:'e'.repeat(64)}
        }
        return reply(state.emergency)
      case 'doctor':return reply({api:2,emergency:state.emergency?1:0,task_protocol:1,source_workflows:1,source_preflight:1,server_version:state.version??'v',server_digest:state.active})
      case 'subscription list':return reply(state.subscriptions)
      case 'subscription verify one':
      case 'subscription verify two':
        if(state.badDownload===cmd[2])return reply({verified:false})
        return reply({id:cmd[2],verified:true,nodes:3,groups:2,rules:4,edition_match:data.expected_edition==='9'.repeat(64)})
      case 'capability catalog':return reply({capabilities:[],scenes:[]})
      case 'server binding':return reply({domain:'example.test',ssh:{host:'host'},instance:'a'.repeat(32)})
      case 'server task_plan':{
        const {action,id}=data.body
        return reply({preview:{action,id,affected_names:['同名'],...(action==='source.add'&&
          {preflight:true,refresh:true,source_id:data.body.values.source_id})},ticket:'9999999999.'+state.receipt+'.'+'b'.repeat(64),expires:9999999999})
      }
      case 'server task_execute':
        state.writes.push(data.body.change)
        if(state.interrupt)throw Error('network_error')
        return reply({receipt:state.receipt})
      case 'server receipt '+state.receipt:
        if(state.unreachable)throw Error()
        if(state.writes[0]?.action==='source.add')return reply({receipt:state.receipt,action:'source.add',
          subscription:'one',state:'done',job:'test',passed:3,...issued('s')})
        if(state.published)return reply({receipt:state.receipt,action:'subscription.refresh',state:'done',...state.published})
        if(state.failure)return {...reply({receipt:state.receipt,state:'failed',action:'subscription.refresh',
          job:'refresh1',can_undo:false,...state.failure}),isError:true}
        return reply({receipt:state.receipt,state:state.failed?'failed':'done',can_undo:!!state.failed})
      case 'job status refresh1':
        return {...reply({id:'refresh1',state:'failed',kind:'refresh',result:state.failure}),isError:true}
      default:throw Error(op)
    }
  }
  const clock=()=>state.now
  const services=state.services
  services.set('identity',async()=>state.instance)
  services.set('server_inspect',async()=>reply({managed:true,active_version:'v',active_digest:state.active,blockers:[],snapshots:['c'.repeat(24)]}))
  services.set('server_verify',async()=>reply({verified:true}))
  services.set('server_upgrade',async input=>{
    state.writes.push(input)
    state.active='target'
    if(state.lostSubscription)state.subscriptions.pop()
    return reply({backup:'c'.repeat(24)})
  })
  state.store=journal(state.home,clock)
  state.start=(terminal=false,launch,router)=>{
    const manager=management({run,services,clock,dependencies:()=>({}),versions:()=>({server:'target',router:{},version:'v'})})
    return workflows({run,services,clock,store:state.store,manager,launch,router,authorize:terminal?undefined:async()=>state.approve})
  }
  state.flow=state.start()
  state.execute=plan=>state.flow('execute',plan.next.arguments)
  return state
}
test('verified refresh reports isolated nodes independently of passing probes',async t=>{
  const s=fixture(t)
  s.published={subscription:'one',job:'refresh1',passed:5,isolated:2}
  const plan=await s.flow('plan',{intent:'subscription.refresh',input:{id:'one'}})
  const result=await s.execute(plan)
  assert.equal(result.status,'succeeded')
  assert.equal(result.diff.verification.isolated,2)
  assert.equal(result.diff.verification.passed,5)
  assert.match(result.summary.outcome,/通过检测 5 个节点.*隔离 2 个/)
})
test('failed publication receipts are evidence, never transport errors or raw provider output',async t=>{
  const s=fixture(t)
  s.failure={error:'build_failed',diagnostic:{stage:'private-value',code:'source_access',source_index:2,
    message:'https://private.invalid/raw',advice:'private-instruction'},log:'private-error'}
  const plan=await s.flow('plan',{intent:'subscription.refresh',input:{id:'one'}})
  const result=await s.execute(plan)
  for(const row of [result,await s.start()('status',{workflow_id:result.workflow_id}),
    await s.flow('status',{intent:'receipt',input:{id:s.receipt}}),
    await s.flow('status',{intent:'job',input:{id:'refresh1'}})]){
    assert.equal(row.status,'failed',JSON.stringify(row))
    assert.equal(row.reason,'publication_unverified')
    assert.equal(row.data.diagnostic.stage,'source')
    assert.equal(row.recovery.evidence.diagnostic.code,'source_access')
    assert.match(row.summary.outcome,/第 2 个来源.*拒绝访问/)
    assert.match(row.summary.next_step,/核对订阅授权/)
    assert.doesNotMatch(JSON.stringify(row),/private-|private\.invalid/)
  }
  assert.equal(s.writes.length,1)
  s.failure=null
  assert.equal((await s.start()('status',{workflow_id:result.workflow_id})).status,'failed')
  s.failure={error:'build_failed'}
  const old=await s.flow('status',{intent:'receipt',input:{id:s.receipt}})
  assert.equal(old.data.diagnostic.stage,'unknown')
  assert.match(old.summary.outcome,/缺少阶段/)
  s.failure={error:'private-key',diagnostic:{code:'__proto__',message:'private-key'}}
  const bad=await s.flow('status',{intent:'job',input:{id:'refresh1'}})
  assert.equal(bad.data.diagnostic.stage,'unknown')
  assert.doesNotMatch(JSON.stringify(bad),/private-key|__proto__/)
  s.failure={receipt:'a'.repeat(32),error:'build_failed'}
  assert.equal((await s.flow('status',{intent:'receipt',input:{id:s.receipt}})).status,'blocked')
})
test('read-only build diagnosis checks the selected subscription, not speed measurements',async t=>{
  const s=fixture(t)
  s.subscriptions[0].name='日常'
  s.subscriptions[0].last_build_failure={error:'build_failed',diagnostic:{code:'kernel_config',
    source_index:999999,stage:'private-stage',message:'private-response'}}
  const pick=await s.flow('discover',{request:'只读排查「日常」订阅构建失败的原因'})
  assert.equal(pick.next?.arguments.intent,'subscription',JSON.stringify(pick))
  const status=await s.flow('status',pick.next.arguments)
  assert.equal(status.status,'succeeded')
  assert.match(status.summary.outcome,/最近一次刷新失败.*Mihomo/)
  assert.doesNotMatch(JSON.stringify(status),/private-|999999/)
  const diagnosis=await s.flow('diagnose',{intent:'subscription',input:{id:'one'}})
  assert.ok(diagnosis.data.issues.includes('build_failure'))
  assert.ok(diagnosis.data.diagnosis.read_only)
  assert.equal(s.writes.length,0)
})
test('ambiguous target, duplicate previews, simultaneous execution, restart and lost replies',async t=>{
  const s=fixture(t)
  const input={subscription_name:'同名',values:{source_id:'s',handle:'b'.repeat(32),name:'线路'}}
  const choose=await s.flow('plan',{intent:'source.add',input})
  assert.equal(choose.status,'needs_selection')
  const plan=await s.flow('plan',{workflow_id:choose.workflow_id,input:{id:'one'}})
  assert.equal(plan.status,'needs_confirmation')
  assert.doesNotMatch(JSON.stringify(plan),/bbbbbbbb/)
  assert.equal((await s.flow('plan',{intent:'source.add',input:{id:'one',values:input.values}})).workflow_id,plan.workflow_id)
  assert.equal((await s.flow('execute',{...plan.next.arguments,id:'two'})).status,'blocked')
  s.interrupt=true
  const [a,b]=await Promise.all([s.execute(plan),s.execute(plan)])
  assert.equal(a.status,'recoverable')
  assert.equal(b.status,'running')
  assert.equal(s.writes.length,1)
  assert.equal(s.writes[0].id,'one')
  s.flow=s.start()
  assert.equal((await s.flow('status',{workflow_id:a.workflow_id})).status,'succeeded')
  assert.equal((await s.execute(plan)).status,'succeeded')
  assert.equal(s.writes.length,1)
  const dir=join(s.home,'.config/viawisp/workflows')
  for(const file of readdirSync(dir))assert.doesNotMatch(readFileSync(join(dir,file),'utf8'),/bbbbbbbb|线路|同名|example.test/)
})
test('no redeploy, no router writes, pinned identity, explicit trust and expiry',async t=>{
  const s=fixture(t)
  assert.equal((await s.flow('plan',{intent:'server.setup'})).data.reused,true)
  const preview=()=>s.flow('plan',{intent:'server.upgrade'})
  s.approve=false
  const denied=await preview()
  assert.equal((await s.execute(denied)).reason,'declined')
  s.approve=true
  assert.equal((await s.execute(denied)).reason,'expired')
  const stale=await preview()
  s.now+=301000
  assert.equal((await s.execute(stale)).reason,'expired')
  const switched=await preview()
  s.instance='d'.repeat(32)
  assert.notEqual((await s.execute(switched)).status,'succeeded')
  assert.equal(s.writes.length,0)
  s.instance='a'.repeat(32)
  const result=await s.execute(await preview())
  assert.equal(result.status,'succeeded')
  assert.equal(result.data.result.backup,'c'.repeat(24))
  assert.equal(result.data.subscriptions_verified,2)
  assert.equal(s.writes.length,1)
  assert.equal((await preview()).status,'succeeded')
  assert.ok(!s.reads.includes('subscription router'))
})
test('high risk cannot run without an interactive authorizer',async t=>{
  const s=fixture(t)
  s.flow=s.start(true)
  const plan=await s.flow('plan',{intent:'server.upgrade'})
  assert.equal(plan.approval.command,undefined)
  assert.equal((await s.execute(plan)).reason,'client_required')
  assert.equal(s.writes.length,0)
  assert.equal(s.store.request(plan.workflow_id),undefined)
})
test('interactive approval falls back only for missing or broken client support',async()=>{
  const client={getClientCapabilities:()=>({elicitation:{form:{}}})}
  let dialogs=0
  const ask=interactiveApproval(client,async()=>{dialogs++;return true})
  for(const action of ['decline','cancel','accept']){
    client.elicitInput=async()=>({action,content:{approve:false}})
    assert.equal(await ask('test'),false)
  }
  client.elicitInput=async()=>{throw new DOMException('cancelled','AbortError')}
  assert.equal(await ask('test'),false)
  assert.equal(dialogs,0)
  client.elicitInput=async()=>{throw Error('unavailable')}
  assert.equal(await ask('test'),true)
  client.getClientCapabilities=()=>({})
  assert.equal(await ask('test'),true)
  assert.equal(await ask('test',AbortSignal.abort()),false)
  assert.equal(dialogs,2)
  await assert.rejects(interactiveApproval(client,async()=>{throw Error('approval_unavailable')})('test'),/approval_unavailable/)
})
test('network risks and unknown changes require confirmation',()=>{
  for(const action of ['policy.apply','router.connectivity','server.upgrade','unknown'])
    assert.equal(requiresApproval(action,{},{}),true)
  assert.equal(requiresApproval('source.detach',{after:{sources:[]}},{}),true)
  assert.equal(requiresApproval('source.add',{preflight:false},{}),true)
  assert.equal(requiresApproval('profile.patch',{changed:['google_access']},{}),true)
})
test('setup prepares dependencies separately, detects changed host, never guesses deployment',async t=>{
  const s=fixture(t)
  s.auth={admin:false}
  const request={intent:'server.setup',input:{domain:'new.test',ssh:{host:'new'}}}
  const inspect={environment:{root:true,os:'debian'},missing:['docker'],blockers:['dependencies_missing']}
  s.services.set('server_plan',async()=>({structuredContent:{result:inspect}}))
  const plan=await s.flow('plan',request)
  assert.equal(plan.status,'needs_confirmation')
  inspect.blockers.push('dns_unresolved')
  assert.equal((await s.execute(plan)).reason,'server_changed')
  assert.equal((await s.flow('plan',request)).reason,'server_not_ready')
  assert.equal(s.writes.length,0)
})
test('stale inventory prevents upgrade and a lost binding preserves backup without false success',async t=>{
  const s=fixture(t)
  const preview=()=>s.flow('plan',{intent:'server.upgrade'})
  const plan=await preview()
  s.subscriptions[0].pid='changed'
  assert.equal((await s.execute(plan)).reason,'inventory_changed')
  assert.equal(s.writes.length,0)
  s.lostSubscription=true
  const changed=await s.execute(await preview())
  assert.equal(changed.status,'recoverable')
  assert.equal(changed.data.result.backup,'c'.repeat(24))
  assert.equal((await s.flow('status',{workflow_id:changed.workflow_id})).backup,'c'.repeat(24))
})
test('read-only choices can resume by id and cannot cross services',async t=>{
  const s=fixture(t)
  const ask=await s.flow('status',{intent:'subscription',input:{subscription_name:'同名'}})
  assert.equal(ask.status,'needs_selection')
  const query={workflow_id:ask.workflow_id,input:{id:'two'}}
  assert.equal((await s.flow('status',query)).data.subscription.id,'two')
  const pending=await s.flow('plan',{intent:'subscription.refresh',input:{id:'two'}})
  s.auth.url='https://different.test'
  assert.equal((await s.execute(pending)).reason,'expired')
  assert.equal(s.writes.length,0)
})
test('router onboarding saves only an approved association and separately proposes installation',async t=>{
  const s=fixture(t)
  const records=[]
  const router=async(tool,args)=>{
    records.push([tool,args.goal])
    if(tool==='plan')return {status:'ready',data:{},next:{message:'关联',arguments:{...args,revision:'1'.repeat(24)}}}
    return {status:'done',data:{connection_id:'2'.repeat(24)},next:{message:'已关联'}}
  }
  const run=async cmd=>({structuredContent:{result:cmd[0]==='auth'?s.auth:{scenes:[],capabilities:[]}}})
  const flow=workflows({router,run,store:s.store,services:s.services,authorize:async()=>true})
  const preview=await flow('plan',{intent:'router.setup',input:{ssh:{host:'router'},subscription_id:'one'}})
  const linked=await flow('execute',preview.next.arguments)
  assert.deepEqual(linked.next.arguments,{intent:'router.install',input:{connection_id:'2'.repeat(24)}})
  assert.deepEqual(records,[['plan','link'],['execute','link']])
})
test('real stdio client confirmation cannot be replaced by model parameters',async t=>{
  const {ElicitRequestSchema}=await import('@modelcontextprotocol/sdk/types.js')
  const dir=home(t)
  const client=new Client({name:'workflow',version:'1'},{capabilities:{elicitation:{form:{}}}})
  const prompts=[]
  client.setRequestHandler(ElicitRequestSchema,async request=>{
    prompts.push(request.params.message)
    return prompts.length===1?{action:'decline'}:{action:'accept',content:{approve:true}}
  })
  await client.connect(new StdioClientTransport({command:resolve('bin/viawisp'),args:['mcp'],env:{HOME:dir},stderr:'ignore'}))
  t.after(()=>client.close())
  const call=async(name,args)=>(await client.callTool({name:'viawisp_'+name,arguments:args})).structuredContent.result
  const preview=()=>call('plan',{intent:'server.pair',input:{ssh:{host:'my-test-host'}}})
  const plan=await preview()
  assert.ok(plan.approval&&!plan.approval.command)
  assert.equal((await call('execute',plan.next.arguments)).reason,'declined')
  assert.equal((await call('execute',plan.next.arguments)).reason,'expired')
  const approved=await call('execute',(await preview()).next.arguments)
  assert.equal(approved.status,'succeeded')
  assert.match(approved.data.local_command,/^viawisp pair [a-f0-9]{32}$/)
  assert.equal(prompts.length,2)
  assert.ok(prompts.every(p=>p.includes('my-test-host')))
  assert.equal(readdirSync(join(dir,'.config/viawisp/ssh')).length,1)
})
test('fresh service deployment withstands volatile host counters and only offers connection after verification',async t=>{
  const s=fixture(t)
  s.auth={admin:false}
  let checks=0
  const request={intent:'server.setup',input:{domain:'new.test',ssh:{host:'new'},onboard:true}}
  s.services.set('server_plan',async()=>({structuredContent:{result:{
    environment:{os:'debian',memory_kib:++checks,disk_kib:200-checks},dns:{addresses:['192.0.2.1']},
    plan:{managed:false,action:'deploy'},blockers:[],https:'automatic'
  }}}))
  s.services.set('server_deploy',async input=>{
    s.writes.push(input)
    s.active='target'
    return {structuredContent:{result:{installed:true}}}
  })
  const plan=await s.flow('plan',request)
  assert.match(plan.message,/Let’s Encrypt/)
  assert.equal(s.writes.length,0)
  const result=await s.execute(plan)
  assert.equal(result.status,'succeeded')
  assert.equal(result.next.arguments.intent,'server.connect')
  assert.equal(result.next.arguments.input.domain,'new.test')
  assert.equal(result.next.arguments.input.onboard,true)
  assert.equal(s.writes.length,1)
})
test('publication failure offers a recovery preview without issuing another job',async t=>{
  const s=fixture(t)
  s.failed=true
  const plan=await s.flow('plan',{intent:'monitor.patch',input:{id:'one',values:{ai_monitor:true}}})
  const result=await s.execute(plan)
  assert.equal(result.status,'recoverable')
  assert.deepEqual(result.next,{tool:'viawisp_recover',arguments:{intent:'undo',input:{id:s.receipt}}})
  assert.equal(s.writes.length,1)
})

test('resume a high-risk upgrade after restart, poll independently and recover a failed download',async t=>{
  const s=fixture(t)
  const jobs=[]
  const restart=()=>s.start(false,async id=>jobs.push(id))
  s.subscriptions[1].paused=1
  s.badDownload='one'
  const plan=await restart()('plan',{intent:'server.upgrade'})
  const id=plan.workflow_id, query={workflow_id:id}
  assert.equal((await restart()('status',{})).data.pending[0].workflow_id,id)
  assert.equal((await restart()('status',query)).risk,'high')
  s.now+=2000
  assert.equal((await restart()('plan',{intent:'server.upgrade'})).workflow_id,id)
  const queued=await restart()('execute',plan.next.arguments)
  assert.equal(queued.status,'running',JSON.stringify(queued))
  assert.deepEqual(queued.next.arguments,query)
  assert.deepEqual(jobs,[id])
  assert.equal(s.writes.length,0)
  assert.equal((await restart()('execute',plan.next.arguments)).stage,'queued')
  assert.equal((await restart()('plan',{intent:'server.upgrade'})).workflow_id,id)
  assert.deepEqual(jobs,[id])
  const worker=restart()
  await worker.runJob(id)
  const failed=await restart()('status',query)
  assert.equal(failed.reason,'download_unverified',JSON.stringify(failed))
  assert.equal(failed.execution_state,'partial')
  assert.equal(failed.data.verification.failed,1)
  assert.equal(failed.data.verification.skipped,1)
  assert.equal(failed.backup,'c'.repeat(24))
  assert.ok(!s.reads.includes('subscription verify two'))
  s.badDownload=null
  const success=await restart()('status',query)
  assert.equal(success.status,'succeeded')
  assert.equal(success.execution_state,'verified')
  assert.equal(success.data.verification.downloads,1)
  await worker.runJob(id)
  assert.equal((await restart()('execute',plan.next.arguments)).status,'succeeded')
  assert.equal(s.writes.length,1)
  assert.equal(s.store.request(id),undefined)
})

test('lost upgrade reply is reconciled from snapshot, build, service identity and downloads without another write',async t=>{
  const s=fixture(t)
  const flow=s.start(false,async()=>{})
  const plan=await flow('plan',{intent:'server.upgrade'})
  const job=await flow('execute',plan.next.arguments)
  const status=()=>s.start()('status',job.next.arguments)
  s.services.set('server_upgrade',async(input,signal,notify)=>{
    s.writes.push(input)
    notify('viawisp:build')
    assert.equal((await status()).stage,'build')
    notify('viawisp:snapshot:'+'c'.repeat(24))
    notify('viawisp:restart')
    s.active='target'
    throw Error('network_error')
  })
  await flow.runJob(job.workflow_id)
  assert.equal(s.store.get(job.workflow_id).status,'recoverable')
  s.instance='d'.repeat(32)
  assert.equal((await status()).reason,'instance_mismatch')
  s.instance='a'.repeat(32)
  s.version='other'
  assert.equal((await status()).reason,'build_unverified')
  s.version='v'
  const result=await status()
  assert.equal(result.status,'succeeded',JSON.stringify(result))
  assert.equal(result.backup,'c'.repeat(24))
  assert.equal(result.data.verification.downloads,2)
  assert.equal(s.writes.length,1)
})

test('restored plans remain bound to instance, inventory, expiry and trusted client approval',async t=>{
  const s=fixture(t)
  const plan=await s.flow('plan',{intent:'server.upgrade'})
  const run=()=>s.start()('execute',plan.next.arguments)
  assert.equal((await s.start(true)('execute',plan.next.arguments)).reason,'client_required')
  s.subscriptions[0].pid='other'
  assert.equal((await run()).reason,'plan_changed')
  s.subscriptions[0].pid='p'
  s.instance='d'.repeat(32)
  assert.equal((await run()).reason,'plan_changed')
  s.instance='a'.repeat(32)
  s.now+=300001
  assert.equal((await run()).reason,'expired')
  assert.equal(s.writes.length,0)
})

test('worker detects changed intent guard before writing, launch failure and stale worker never replay',async t=>{
  const s=fixture(t)
  const flow=s.start(false,async()=>{})
  const plan=await flow('plan',{intent:'server.upgrade'})
  await flow('execute',plan.next.arguments)
  s.subscriptions.pop()
  await flow.runJob(plan.workflow_id)
  const read=()=>flow('status',{workflow_id:plan.workflow_id})
  assert.equal((await read()).status,'blocked')
  const failed=s.start(false,async()=>{throw Error()})
  const p=await failed('plan',{intent:'server.upgrade'})
  assert.equal((await failed('execute',p.next.arguments)).reason,'worker_unavailable')
  const stale=await flow('plan',{intent:'server.upgrade'})
  await flow('execute',stale.next.arguments)
  s.now+=61000
  assert.equal((await flow('status',{workflow_id:stale.workflow_id})).status,'recoverable')
  await flow.runJob(stale.workflow_id)
  assert.equal(s.writes.length,0)
})

test('restore verifies requested snapshot and current downloads before reporting success',async t=>{
  const s=fixture(t)
  let wrong=true
  s.services.set('server_restore',async args=>{
    s.writes.push(args)
    return {structuredContent:{result:{backup:'c'.repeat(24),restored:wrong?'d'.repeat(24):args.backup}}}
  })
  const flow=s.start(false,async()=>{})
  async function restore(){
    const p=await flow('recover',{intent:'server.restore',input:{backup:'c'.repeat(24)}})
    const start=await flow('execute',p.next.arguments)
    await flow.runJob(start.workflow_id)
    return flow('status',{workflow_id:start.workflow_id})
  }
  assert.equal((await restore()).status,'recoverable')
  wrong=false
  const result=await restore()
  assert.equal(result.status,'succeeded',JSON.stringify(result))
  assert.equal(result.data.verification.downloads,2)
  assert.equal(s.writes.length,2)
})

test('detached setup worker finishes after MCP disconnect and exposes the next preview on restart',{timeout:30000},async t=>{
  const {writeFileSync,existsSync}=await import('node:fs')
  const {ElicitRequestSchema}=await import('@modelcontextprotocol/sdk/types.js')
  const dir=home(t)
  // Only the simulated dependency-preparation path is available. No DNS or network.
  writeFileSync(join(dir,'ssh'),`#!/bin/sh
set -eu
cat >/dev/null
case "$*" in
  *'sh -s -- prepare') sleep 1; echo prepared >> "$HOME/installed" ;;
  *'sh -s -- inspect') ;;
  *' inspect '*) echo '{"domain":"8.8.8.8","managed":false,"resume":false,"blockers":[],"action":"deploy","proxy":"caddy","snapshots":[]}'; exit ;;
  *) exit 1 ;;
esac
docker=false
if test -e "$HOME/installed"; then docker=true; fi
cat <<DATA
root=true
python=true
os=debian
arch=amd64
docker=$docker
compose=$docker
daemon=$docker
nginx=false
caddy=false
ufw=false
memory_kib=999
disk_kib=888
DATA
`,{mode:0o700})
  const connect=async()=>{
    const client=new Client({name:'test',version:'1'},{capabilities:{elicitation:{form:{}}}})
    client.setRequestHandler(ElicitRequestSchema,async()=>({action:'accept',content:{approve:true}}))
    await client.connect(new StdioClientTransport({command:resolve('bin/viawisp'),args:['mcp'],
      env:{HOME:dir,PATH:dir+':'+process.env.PATH},stderr:'ignore'}))
    t.after(()=>client.close())
    return client
  }
  const invoke=async(c,tool,args)=>(await c.callTool({name:'viawisp_'+tool,arguments:args})).structuredContent.result
  const first=await connect()
  const plan=await invoke(first,'plan',{intent:'server.setup',input:{domain:'8.8.8.8',ssh:{host:'simulator'},onboard:true}})
  assert.equal(plan.status,'needs_confirmation',JSON.stringify(plan))
  await first.close()
  const second=await connect()
  const job=await invoke(second,'execute',plan.next.arguments)
  assert.equal(job.status,'running',JSON.stringify(job))
  await second.close()
  const third=await connect()
  let value
  for(let i=0;i<30;i++){
    value=await invoke(third,'status',job.next.arguments)
    if(value.status!=='running')break
    await new Promise(resolve=>setTimeout(resolve,120))
  }
  assert.equal(value.status,'succeeded',JSON.stringify(value))
  assert.equal(value.next.arguments.intent,'server.setup')
  assert.equal(value.next.arguments.input.onboard,true)
  assert.ok(existsSync(join(dir,'installed')))
  assert.equal(readFileSync(join(dir,'installed'),'utf8'),'prepared\n')
})

for(const goal of ['upgrade','connectivity','restore_connectivity'])
test('router '+goal+' survives process changes only for the approved revision, target and lifetime',async t=>{
  const s=fixture(t)
  const input={connection_id:'a'.repeat(24)}
  let revision='b'.repeat(24), free=60000, writes=0
  const router=async(tool,args)=>{
    if(tool==='execute'){
      assert.equal(args.revision,revision)
      writes++
      return {status:'done',data:{},next:{message:'verified'}}
    }
    return {status:'ready',data:{...input,router_id:'f'.repeat(32),free_kib:free},
      next:{message:goal,arguments:{...input,goal,revision}}}
  }
  const call=(tool,args)=>s.start(false,undefined,router)(tool,args)
  const preview=()=>call(goal==='restore_connectivity'?'recover':'plan',{intent:'router.'+goal,input})
  const p=await preview(), id=p.workflow_id
  assert.equal(p.status,'needs_confirmation')
  assert.equal(p.risk,'high')
  assert.equal((await call('status',{})).data.pending[0].workflow_id,id)
  free-=100
  assert.equal((await call('status',{workflow_id:id})).risk,'high')
  assert.equal((await preview()).workflow_id,id)
  revision='c'.repeat(24)
  assert.equal((await call('execute',p.next.arguments)).reason,'plan_changed')
  assert.equal(writes,0)
  revision='b'.repeat(24)
  assert.equal((await call('execute',p.next.arguments)).status,'succeeded')
  await call('execute',p.next.arguments)
  assert.equal(writes,1)
  const expired=await preview()
  s.now+=301000
  assert.equal((await call('execute',expired.next.arguments)).reason,'expired')
  assert.equal(writes,1)
})

test('rename executes once without a prompt, pausing still requires approval',async t=>{
  for(const headless of [false,true]){
    const s=fixture(t)
    s.approve=false
    s.flow=s.start(headless)
    const p=await s.flow('plan',{intent:'subscription.edit',input:{id:'one',values:{name:'新日常'}}})
    assert.equal(p.risk,'standard')
    assert.equal(p.transition.state,'ready_to_execute')
    assert.equal(p.approval,undefined)
    assert.equal(s.writes.length,0)
    assert.equal((await s.execute(p)).status,'succeeded')
    await s.execute(p)
    assert.equal(s.writes.length,1)
    const pause=await s.flow('plan',{intent:'subscription.edit',input:{id:'one',values:{paused:true}}})
    assert.equal(pause.risk,'high')
    assert.equal((await s.execute(pause)).reason,headless?'client_required':'declined')
    if(!headless)assert.equal((await s.execute(pause)).reason,'expired')
    assert.equal(s.writes.length,1)
  }
})

test('a combined upgrade survives restart and releases only the pinned verification step after acceptance',async t=>{
  const s=fixture(t)
  const input={id:'one',steps:['server.upgrade','subscription.verify','subscription.refresh']}
  const flow=s.start(false,async()=>{})
  const plan=await flow('plan',{intent:'workflow.run',input})
  assert.equal(plan.status,'needs_confirmation',plan.message)
  assert.equal(plan.risk,'high')
  assert.equal(plan.diff.action,'server.upgrade')
  assert.equal(plan.diff.impact.subscriptions,2)
  assert.match(plan.summary.impact,/先备份/)
  assert.equal(plan.data.sequence.step,'server.upgrade')
  const execute=s.start(false,async()=>{})
  const submitted=await execute('execute',plan.next.arguments)
  assert.equal(submitted.status,'running',submitted.message)
  assert.equal(submitted.next.tool,'viawisp_status')
  assert.equal(submitted.diff.phase,'pending')
  assert.equal(s.writes.length,0)
  await s.start().runJob(plan.workflow_id)
  const resumed=s.start()
  const accepted=await resumed('status',{workflow_id:plan.workflow_id})
  assert.equal(accepted.status,'succeeded',accepted.message)
  assert.equal(accepted.diff.verification.service.downloads,2)
  assert.equal(accepted.diff.recovery.intent,'server.restore')
  assert.equal(accepted.diff.recovery.input.backup,'c'.repeat(24))
  assert.equal(accepted.next.arguments.intent,'workflow.run')
  assert.deepEqual(accepted.next.arguments.input.steps,['subscription.verify','subscription.refresh'])
  assert.equal(accepted.next.arguments.input.id,'one')
  const check=await resumed('plan',accepted.next.arguments)
  assert.equal(check.data.verified,true)
  const refresh=await resumed('plan',check.next.arguments)
  assert.equal(refresh.status,'needs_confirmation')
  assert.notEqual(refresh.workflow_id,plan.workflow_id)
  assert.equal(s.writes.length,1)
})

test('conditional server check skips a matching build, stops on unknown and resumes a verified upgrade',async t=>{
  const s=fixture(t)
  const flow=s.start(false,async()=>{})
  const discovery=await flow('discover',{request:'检查服务端是否需要升级，需要就升级，升级完成后验证订阅下载，失败就停止，软路由不要动'})
  const steps=[{step:'server.upgrade',when:'needed'},'subscription.verify']
  assert.deepEqual(discovery.next.arguments.input.steps,steps)
  const plan=()=>flow('plan',{intent:'workflow.run',input:{id:'one',steps}})
  s.active=undefined
  assert.equal((await plan()).reason,'version_unknown')
  s.active='target'
  const single=await flow('discover',{request:'检查服务端是否需要升级，需要就升级'})
  assert.deepEqual(single.next.arguments,{intent:'server.upgrade',input:{when:'needed'}})
  assert.equal((await flow('plan',single.next.arguments)).data.skipped,true)
  const skipped=await plan()
  assert.equal(skipped.data.skipped,true)
  assert.equal(skipped.transition.state,'continuing')
  assert.equal((await flow('plan',skipped.next.arguments)).data.verified,true)
  assert.equal(s.writes.length,0)
  s.active='old'
  const preview=await plan()
  assert.equal(preview.status,'needs_confirmation',preview.message)
  const submitted=await flow('execute',preview.next.arguments)
  assert.equal(submitted.transition.state,'polling')
  assert.equal(submitted.transition.allowed_tool,'viawisp_status')
  const during=s.store.get(preview.workflow_id)
  assert.equal((await flow('plan',during.follow)).reason,'context_changed')
  await s.start().runJob(preview.workflow_id)
  const done=await s.start()('status',{workflow_id:preview.workflow_id})
  assert.equal(done.status,'succeeded',done.message)
  const check=await s.start()('plan',done.next.arguments)
  assert.equal(check.status,'succeeded',check.message)
  assert.equal(check.transition.state,'completed')
  assert.equal(s.writes.length,1)
})

test('opt-in emergency node uses a separate, scoped approval even without any subscriptions',async t=>{
  const s=fixture(t)
  s.subscriptions=[]
  const setup=await s.flow('plan',{intent:'server.setup',input:{emergency:true,onboard:true}})
  assert.equal(setup.status,'succeeded')
  assert.equal(setup.next.arguments.intent,'server.emergency')
  const request=setup.next.arguments
  assert.equal((await s.flow('plan',request)).reason,'upgrade_required')
  s.emergency={host:'example.test',enabled:false,ready:false,revision:'b'.repeat(64),subscriptions:0}
  const status=await s.flow('status',{intent:'emergency.status'})
  assert.equal(status.data.enabled,false)
  assert.deepEqual((await s.flow('discover',{request:'开启服务器应急节点'})).next.arguments.input,{action:'enable'})
  const plan=await s.flow('plan',request)
  assert.equal(plan.status,'needs_confirmation')
  assert.equal(plan.risk,'high')
  assert.equal(plan.data.subscriptions,0)
  assert.doesNotMatch(JSON.stringify(plan),/bbbbbbbb/)
  s.approve=false
  assert.equal((await s.execute(plan)).reason,'declined')
  assert.deepEqual(s.writes,[])
  s.approve=true
  s.emergency.enabled=true
  const intent='server.emergency'
  assert.equal((await s.flow('plan',{intent,input:{action:'rotate',forbid:['other_subscriptions']}})).reason,'constraint_conflict')
  const disable=await s.flow('plan',{intent,input:{action:'disable'}})
  assert.equal((await s.execute(disable)).status,'succeeded')
  assert.deepEqual(s.writes,['disable'])
  s.auth.admin=false
  assert.equal((await s.flow('status',{intent:'emergency.status'})).reason,'admin_required')
})

test('gateway repair binds the preview, retains the backup and requires a public handshake',async()=>{
  const info={host:'example.test',enabled:true,ready:true,revision:'a'.repeat(64),subscriptions:1}
  const instance='a'.repeat(32),revision='b'.repeat(64),backup='c'.repeat(24)
  let changes=0,reachable=false
  const ctx={call:async()=>info,block:reason=>({reason}),done:data=>({data,status:'succeeded'}),
    stage:(message,data,apply)=>({message,apply}),service:async (name,args)=>{
      assert.equal(name,'emergency_gateway')
      assert.equal(args.instance,instance)
      if(!args.confirm)return {state:'missing',revision}
      assert.equal(args.revision,revision)
      changes++
      return {state:'configured',backup}
    }}
  const plan=()=>gatewayStep(ctx,{host:'host'},instance,async()=>instance,async()=>changes>0&&reachable)
  const changed=await plan()
  info.revision='d'.repeat(64)
  assert.equal((await changed.apply()).reason,'context_changed')
  assert.equal(changes,0)
  const failed=await (await plan()).apply()
  assert.equal(failed.status,'recoverable')
  assert.equal(failed.data.result.backup,backup)
  changes=0
  reachable=true
  assert.equal((await (await plan()).apply()).status,'succeeded')
  assert.equal((await plan()).status,'succeeded')
  assert.equal(changes,1)
})

test('only a continuing DNS failure allows switching the emergency endpoint to the connected alias',async()=>{
  const old='old.example.org',alias='api.example.org',instance='a'.repeat(32)
  const current={host:old,enabled:true,ready:true,revision:'a'.repeat(64),subscriptions:1}
  let failure='dns',writes=0
  const ctx={auth:{url:'https://'+alias},call:async()=>current,block:reason=>({reason}),done:data=>({data,status:'succeeded'}),
    stage:(message,data,apply)=>({message,data,apply}),service:async (name,args)=>{
      assert.equal(args.destination,alias)
      if(!args.confirm)return {state:'missing',revision:'b'.repeat(64)}
      writes++
      current.host=alias
      return {state:'configured',backup:'c'.repeat(24)}
    }}
  const probe=async (host,signal,diagnostics)=>{
    if(host===alias)return true
    diagnostics.failure=failure
    return false
  }
  const plan=()=>gatewayStep(ctx,{host:'host'},instance,async()=>instance,probe)
  const first=await plan()
  assert.equal(first.data.previous_host,old)
  assert.equal(first.data.host,alias)
  assert.match(first.message,/重建/)
  failure='tls'
  assert.equal((await first.apply()).reason,'context_changed')
  assert.equal(writes,0)
  failure='dns'
  assert.equal((await (await plan()).apply()).status,'succeeded')
  assert.equal(writes,1)
})

test('emergency activation needs a verified public handshake after the internal listener starts',async()=>{
  for(const reachable of [false,true]){
    let info={host:'example.test',enabled:false,ready:false,revision:'f'.repeat(64),subscriptions:1}
    const ctx={
      auth:{admin:true,url:'https://example.test'},
      call:async cmd=>cmd==='doctor'?{emergency:1}:info,
      done:data=>({status:'succeeded',data}),stage:(message,data,apply)=>({apply}),
      run:async(cmd,{data})=>{
        assert.equal(data.revision,info.revision)
        assert.equal(data.confirm,true)
        info={...info,enabled:true,ready:true,revision:'a'.repeat(64)}
        return {structuredContent:{result:info}}
      }
    }
    const plan=await emergencyStep(ctx,{action:'enable'},async host=>host===info.host&&reachable)
    const result=await plan.apply()
    assert.equal(result.status,reachable?'succeeded':'recoverable')
    assert.doesNotMatch(JSON.stringify(result),/aaaaaaaa/)
  }
})
