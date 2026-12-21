import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { taskManager } from '../agent/tasks.mjs'
import { routePhase, policyRequest } from '../agent/openclash-policy.mjs'

const connection_id='d'.repeat(24)
const router_id='a'.repeat(32)
const service='https://demo.test'
const copy=value=>JSON.parse(JSON.stringify(value))
const approved=plan=>copy({...plan.next.arguments,confirm:true})
const sandbox=t=>{
  const home=mkdtempSync(join(tmpdir(),'viawisp-task-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  return home
}
test('guided stdio offers six typed tasks and a consistent missing-service path',async t=>{
  const home=sandbox(t)
  const client=new Client({name:'guided',version:'1'})
  await client.connect(new StdioClientTransport({command:resolve('bin/viawisp'),args:['mcp','--guided'],env:{HOME:home},stderr:'ignore'}))
  t.after(()=>client.close())
  const {tools}=await client.listTools()
  assert.deepEqual(tools.map(t=>t.name).sort(),['diagnose','discover','execute','plan','recover','status'].map(n=>'viawisp_'+n))
  for (const item of tools){
    assert.ok(item.outputSchema.properties.result.properties.next)
    assert.equal(item.annotations.readOnlyHint,item.name!=='viawisp_execute')
    assert.equal(item.inputSchema.additionalProperties,false)
  }
  const call=(name,args={})=>client.callTool({name:'viawisp_'+name,arguments:args})
  for (const [tool,args] of [['discover'],['status'],['plan',{goal:'observe'}],['recover',{goal:'status'}]]){
    const result=(await call(tool,args)).structuredContent.result
    assert.equal(result.protocol,1)
    assert.equal(result.status,'input')
    assert.equal(result.reason,'service_required')
    assert.equal(result.next.kind,'ask')
    assert.equal(result.next.field,'domain')
    assert.equal(result.next.tool,'viawisp_plan')
    assert.deepEqual(result.next.arguments,{goal:'connect'})
  }
  const method=(await call('plan',{goal:'connect',domain:'demo.test'})).structuredContent.result
  assert.equal(method.next.field,'method')
  assert.equal((await call('diagnose')).structuredContent.result.next.field,'ssh')
  for (const [tool,malformed] of [
    ['execute',{goal:'observe',connection_id,revision:connection_id}],
    ['recover',{goal:'enable',connection_id,kind:'ps5'}],
    ['plan',{goal:'connect',domain:'https://wrong.test/secret'}],
    ['plan',{goal:'link',ssh:{host:'test',password:'no'}}],
    ['plan',{goal:'prepare',connection_id,options:{youtube:{nodes:[1,1]}}}],
    ['execute',{goal:'prepare',connection_id,options:{youtube:{}},revision:connection_id,confirm:true}]
  ]) assert.equal((await call(tool,malformed)).isError,true)
})

test('existing service connection is bound to its method, host and controller and re-reads privileges',async t=>{
  let auth={url:null,admin:false,operator:false,migration_pending:false}
  const effects=[]
  const run=async (cmd,{data})=>{
    if (cmd.join(' ')==='server connect') {
      effects.push(data.url)
      auth={url:data.url,admin:true,operator:false,v1:false,migration_pending:false,private:'never-return'}
    } else assert.equal(cmd.join(' '),'auth status')
    return {structuredContent:{result:auth}}
  }
  const task=taskManager({run,home:sandbox(t)})
  const other=taskManager({run,home:sandbox(t)})
  const args={goal:'connect',domain:'demo.test',method:'saved'}
  assert.equal((await task('plan',{...args,ssh:{host:'router.test'}})).status,'blocked')
  const plan=await task('plan',args)
  assert.equal(plan.status,'ready')
  assert.equal((await other('execute',approved(plan))).reason,'plan_changed')
  assert.equal((await task('execute',{...approved(plan),domain:'another.test'})).reason,'plan_changed')
  assert.equal((await task('execute',{...approved(plan),method:'file'})).reason,'plan_changed')
  assert.deepEqual(effects,[])
  const result=await task('execute',approved(plan))
  assert.equal(result.status,'done')
  assert.equal(result.outcome,'connected')
  assert.doesNotMatch(JSON.stringify(result),/never-return/)
  assert.equal((await task('execute',approved(plan))).reason,'plan_changed')
  assert.deepEqual(effects,[service])
})

test('guided preparation asks one field at a time and never guesses devices or executes a plan',async()=>{
  const calls=[]
  const request=async (name,data)=>{
    calls.push(name)
    if (name==='status') return {routers:[{router_id},{router_id:'e'.repeat(32)}],service}
    if (name==='policy_plan') return {status:'ready',planned_phase:'fixed',next:{kind:'confirm',tool:'openclash_policy_apply',
      message:'preview',arguments:{...data,revision:connection_id}}}
    assert.fail()
  }
  const workflow=async()=>({next:{connections:[{connection_id},{connection_id:'f'.repeat(24)}]}})
  const task=taskManager({request,workflow})
  assert.equal((await task('status',{})).next.field,'router_id')
  assert.equal((await task('plan',{goal:'observe'})).next.field,'connection_id')
  assert.equal((await task('plan',{goal:'enable',connection_id,kind:'ps5'})).next.field,'verified')
  assert.equal((await task('status',{connection_id,router_id})).status,'blocked')
  let step=await task('plan',{goal:'prepare',connection_id})
  assert.equal(step.next.field,'options')
  const args={...step.next.arguments,options:step.next.choices[0]}
  for (const [key,answer] of [['height',2160],['streams',2],['nodes',[3,4]]]){
    step=await task('plan',args)
    assert.equal(step.next.field,'options.youtube.'+key)
    args.options.youtube[key]=answer
  }
  const ready=await task('plan',args)
  assert.equal(ready.next.tool,'viawisp_execute')
  assert.equal(ready.next.kind,'confirm')
  assert.equal(ready.planned_phase,'fixed')
  assert.equal(ready.phase,'unknown')
  assert.equal(ready.next.arguments.confirm,undefined)
  assert.equal((await task('execute',ready.next.arguments)).status,'blocked')
  assert.deepEqual(calls,['status','policy_plan'])
})

test('an old fixed route, measurement, switching permission and a live test stay distinct',async()=>{
  assert.equal(routePhase({kind:'youtube',mode:'observe'}).phase,'fixed')
  assert.equal(routePhase({kind:'ps5',mode:'paused',event:'prepared'}).phase,'fixed')
  assert.equal(routePhase({kind:'ps5',mode:'observe'}).test_state,'scheduled')
  assert.equal(routePhase({kind:'ps5',mode:'observe'}).auto_enabled,false)
  const trial=routePhase({kind:'youtube',mode:'auto',testing:true})
  assert.equal(trial.phase,'testing')
  assert.equal(trial.auto_enabled,true)
  assert.equal(routePhase({mode:'auto',guard:'changed'}).phase,'unknown')
  const args={action:'test',kind:'ps5',connection_id}
  const backup=connection_id, digest='a'.repeat(64)
  const info={service,router_id,process:{binary_matches:true}}
  const query=async()=>({state:'healthy',digest,publication_current:true,source_version:null,measured_at:1,activity:[],scenes:[]})
  const invoke=async data=>{
    if (data.action==='status') return {status:'configured',state:'ready',backup,routes:[
      {kind:'ps5',mode:'observe',event:'test',nodes:[1,2],previous:0,current:1,expected:1,cooldown_seconds:0,changed_at:0}]}
    return data.revision?{status:'probing',backup}:{status:'ready',revision:connection_id,digest}
  }
  const pre=await policyRequest({args,operation:'policy_plan',info,query,invoke})
  assert.equal(pre.planned_phase,'testing')
  const result=await policyRequest({args:approved(pre),operation:'policy_apply',info,query,invoke,notify:()=>{}})
  assert.equal(result.status,'probing')
  assert.equal(result.phase,'testing')
  assert.equal(result.routes[0].auto_enabled,false)
})

test('an acknowledgement without a matching readback never counts as a pause',async()=>{
  const args={action:'pause',kind:'ps5',connection_id}
  const info={service,router_id,process:{binary_matches:true}}
  const backup=connection_id
  const invoke=async data=>{
    if (data.action==='status') return {status:'configured',state:'ready',backup,routes:[
      {kind:'ps5',event:'enable',mode:'auto',nodes:[1,2],previous:0,current:1,expected:1,cooldown_seconds:0,changed_at:0}]}
    return data.revision?{status:'paused',backup}:{status:'ready',revision:backup,backup}
  }
  const plan=await policyRequest({args,operation:'policy_plan',info,invoke})
  const result=await policyRequest({args:approved(plan),operation:'policy_apply',info,invoke,notify:()=>{}})
  assert.equal(result.status,'blocked')
  assert.equal(result.reason,'readback')
  assert.equal(result.next.kind,'stop')
  assert.equal(result.backup,backup)
})
