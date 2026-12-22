import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {management} from '../agent/management.mjs'

test('tasks only: environment and strict management inputs, no privileged legacy tools',async t=>{
  const home=mkdtempSync(join(tmpdir(),'viawisp-tasks-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const client=new Client({name:'test',version:'1'})
  await client.connect(new StdioClientTransport({command:resolve('bin/viawisp'),args:['mcp','--tasks'],env:{HOME:home},stderr:'ignore'}))
  t.after(()=>client.close())
  const tools=(await client.listTools()).tools
  assert.equal(tools.length,6)
  assert.ok(tools.every(t=>t.name.startsWith('viawisp_')))
  const call=(tool,args={})=>client.callTool({name:'viawisp_'+tool,arguments:args})
  const env=(await call('discover')).structuredContent.result.data
  assert.equal(env.server_check,'not_connected')
  assert.equal(env.restart_required,false)
  assert.ok(env.capabilities.includes('download'))
  assert.ok(env.scenes.includes('ps5'))
  for(const task of [
    {action:'source.import',id:'s',values:{name:'test',url:'https://example.invalid'}},
    {action:'client.enable',id:'x',role:'owner'},
    {action:'client.enable',id:'x',days:366},
    {action:'server.deploy',domain:'example.test',ssh:{host:'server',password:'invalid'}},
    {action:'subscription.edit',id:'s',values:{profile:'p'}}
  ]) assert.ok((await call('plan',{goal:'manage',task})).isError)
  assert.ok((await call('execute',{goal:'manage',revision:'a'.repeat(24)})).isError)
  assert.ok((await call('plan',{goal:'link',task:{action:'source.remove',id:'s'}})).isError)
})

function fixture() {
  let state={time:0,origin:'https://service.test',revision:1,writes:[],clients:[],version:'v1',
    list:[{id:'one',name:'same',pid:'p'},{id:'two',name:'same',pid:'p'}]}
  const reply=result=>({structuredContent:{result}})
  const run=async(cmd,{data})=>{
    switch(cmd.join(' ')){
    case 'auth status':return reply({url:state.origin,admin:true})
    case 'doctor':return reply({api:2,task_protocol:state.revision,remote_clients:1,device_metrics:1})
    case 'subscription list':return reply(state.list)
    case 'subscription device':
      if(data.action==='status')return reply({configured:!!state.configured})
      state.configured=true
      state.writes.push(data)
      return reply({configured:true})
    case 'server clients':
      if(!data)return reply(state.clients)
      state.writes.push(data)
      return reply({copied:true})
    case 'server task_plan':return reply({preview:{id:data.body.id,action:data.body.action},ticket:'9999999999.'+'f'.repeat(32)+'.'+'e'.repeat(64),expires:9999999999})
    case 'server task_execute':
      state.writes.push(data.body)
      return reply({receipt:'f'.repeat(32)})
    case 'server receipt '+'f'.repeat(32):
      return reply({receipt:'f'.repeat(32),state:'failed',error:'node_count_guard',can_undo:true})
    default:throw Error('unexpected')
    }
  }
  state.services=new Map()
  const manager=management({run,clock:()=>state.time,versions:()=>({version:state.version,server:'package'}),
    dependencies:()=>({mihomo_found:true}),services:state.services})
  state.plan=task=>manager('plan',{goal:'manage',task})
  state.execute=plan=>manager('execute',{...plan.next.arguments,confirm:true})
  return state
}
test('plans bind id, origin, lifetime and loaded version, failed publication never counts as success',async()=>{
  const s=fixture()
  const byName={action:'profile.patch',subscription_name:'same',values:{minimum_purity:70}}
  assert.equal((await s.plan(byName)).status,'input')
  const task={action:'profile.patch',id:'two',values:byName.values}
  s.revision=0
  assert.equal((await s.plan(task)).reason,'upgrade_required')
  s.revision=1
  let plan=await s.plan(task)
  s.origin='https://other.test'
  assert.equal((await s.execute(plan)).status,'blocked')
  plan=await s.plan(task)
  s.time+=300001
  assert.equal((await s.execute(plan)).status,'blocked')
  assert.equal(s.writes.length,0)
  plan=await s.plan(task)
  task.values.minimum_purity=40
  assert.equal((await s.execute(plan)).reason,'publication_unverified')
  assert.equal(s.writes[0].change.values.minimum_purity,70)
  assert.equal((await s.execute(plan)).status,'blocked')
  assert.equal(s.writes.length,1)
  s.version='v2'
  assert.equal((await s.plan(task)).reason,'restart_required')
})
test('clients recheck revisions and device tasks verify changes',async()=>{
  const s=fixture()
  const plan=await s.plan({action:'client.enable',id:'phone',role:'read',days:7})
  s.clients=[{id:'phone',revision:'v1'}]
  assert.equal((await s.execute(plan)).status,'blocked')
  const remove=await s.plan({action:'client.revoke',id:'phone'})
  s.clients[0].revision='v2'
  assert.equal((await s.execute(remove)).status,'blocked')
  assert.equal(s.writes.length,0)
  const device=await s.plan({action:'device.enable',id:'one',minutes:30})
  assert.equal((await s.execute(device)).status,'done')
  assert.equal(s.writes[0].origin,s.origin)
})
test('service tasks check drift, backup and installed digest before success',async()=>{
  const s=fixture()
  let active_digest='old'
  const task={action:'server.upgrade',ssh:{host:'server.test'},domain:'service.test'}
  const mock=(name,fn)=>s.services.set('server_'+name,async args=>({structuredContent:{result:fn(args)}}))
  mock('inspect',()=>({managed:true,active_digest,snapshots:['snapshot'],blockers:[]}))
  mock('upgrade',args=>{s.writes.push(args);active_digest='package';return {backup:'snapshot'}})
  mock('verify',()=>({verified:true}))
  const plan=await s.plan(task)
  active_digest='other'
  assert.equal((await s.execute(plan)).reason,'server_changed')
  assert.equal(s.writes.length,0)
  assert.equal((await s.execute(await s.plan(task))).status,'done')
  assert.equal(s.writes.length,1)
  assert.equal((await s.plan(task)).status,'done')
})
