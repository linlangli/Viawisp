import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readdirSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {workflows} from '../agent/workflow.mjs'
import {journal} from '../agent/workflow-state.mjs'
import {management} from '../agent/management.mjs'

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
      case 'doctor':return reply({api:2,task_protocol:1,source_workflows:1,server_digest:state.active})
      case 'subscription list':return reply(state.subscriptions)
      case 'capability catalog':return reply({capabilities:[],scenes:[]})
      case 'server binding':return reply({domain:'example.test',ssh:{host:'host'},instance:'a'.repeat(32)})
      case 'server task_plan':{
        const {action,id}=data.body
        return reply({preview:{action,id,affected_names:['同名']},ticket:'9999999999.'+state.receipt+'.'+'b'.repeat(64),expires:9999999999})
      }
      case 'server task_execute':
        state.writes.push(data.body.change)
        if(state.interrupt)throw Error('network_error')
        return reply({receipt:state.receipt})
      case 'server receipt '+state.receipt:
        if(state.unreachable)throw Error()
        return reply({receipt:state.receipt,state:state.failed?'failed':'done',can_undo:!!state.failed})
      default:throw Error(op)
    }
  }
  const clock=()=>state.now
  const services=state.services
  services.set('identity',async()=>state.instance)
  services.set('server_inspect',async()=>reply({managed:true,active_digest:state.active,blockers:[],snapshots:['c'.repeat(24)]}))
  services.set('server_verify',async()=>reply({verified:true}))
  services.set('server_upgrade',async input=>{
    state.writes.push(input)
    state.active='target'
    if(state.lostSubscription)state.subscriptions.pop()
    return reply({backup:'c'.repeat(24)})
  })
  state.store=journal(state.home,clock)
  state.start=(terminal=false)=>{
    const manager=management({run,services,clock,dependencies:()=>({}),versions:()=>({server:'target',router:{},version:'v'})})
    return workflows({run,services,clock,store:state.store,manager,authorize:terminal?undefined:async()=>state.approve})
  }
  state.flow=state.start()
  state.execute=plan=>state.flow('execute',plan.next.arguments)
  return state
}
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
test('terminal fallback requires matching one-time approval, not confirm=true alone',async t=>{
  const s=fixture(t)
  s.flow=s.start(true)
  const plan=await s.flow('plan',{intent:'server.upgrade'})
  assert.match(plan.approval.command,/viawisp approve/)
  assert.equal((await s.execute(plan)).status,'needs_confirmation')
  assert.equal(s.writes.length,0)
  const req=s.store.request(plan.workflow_id)
  s.store.accept(plan.workflow_id,req)
  assert.equal((await s.execute(plan)).status,'succeeded')
  assert.equal(s.store.consume(plan.workflow_id,req.binding),false)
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
  const request={intent:'server.setup',input:{domain:'new.test',ssh:{host:'new'}}}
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
