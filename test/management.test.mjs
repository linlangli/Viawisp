import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,cpSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {management} from '../agent/management.mjs'

test('tasks only: environment and strict management inputs, no privileged legacy tools',async t=>{
  const home=mkdtempSync(join(tmpdir(),'viawisp-tasks-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const skills=join(home,'.agents/skills/viawisp')
  cpSync(resolve('skills/viawisp'),skills,{recursive:true})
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
  assert.equal(env.components.skills.agents,'matched')
  writeFileSync(join(skills,'references/tasks.md'),'stale reference')
  const check=(await call('discover',{environment:true,local_only:true})).structuredContent.result.data
  assert.equal(check.components.skills.agents,'different')
  assert.equal(check.server_check,'skipped')
  assert.ok(check.recommendations.includes('check_skill_installation'))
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
    case 'doctor':return reply({api:2,task_protocol:state.revision,remote_clients:1,device_metrics:1,router_metrics:1,...state.health})
    case 'subscription router':
      if(state.broken)throw Error('unavailable')
      if(data.action==='status')return reply(state.routers??[])
      if(data.action==='rank')return reply(state.rank??{status:'stale',groups:[],activity:[],quality:{downloads:[],youtube:[],playback_verified:false}})
      throw Error('unexpected')
    case 'capability catalog':return reply({capabilities:[],scenes:[]})
    case 'subscription probe':
      if(data.mode==='list')return reply({nodes:['A','B'],digest:(state.digest??'b').repeat(64)})
      state.writes.push(data)
      return reply({node:data.node,origin:'device'})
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
  const manager=management({run,clock:()=>state.time,versions:()=>({version:state.version,server:'package',router:{amd64:'f'.repeat(64)},mcp:state.mcp}),
    dependencies:()=>({mihomo_found:true}),services:state.services})
  state.manage=manager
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

test('network reads by subscription, never switches to a computer on missing, offline or ambiguous data',async()=>{
  const s=fixture()
  const report=(router_id)=>s.manage('diagnose',{task:{action:'network',id:'one',router_id}})
  const router={router_id:'a'.repeat(32),subscription_id:'one',state:'stale',last_sample:1,
    available_kib:null,rss_kib:null,snapshots:null,delay_nodes:0,
    collection:{link:'offline',heartbeat:1,applied:false,health:null,desired:{generation:1,mode:'standard',seconds:300,report_choices:false}}}
  s.routers=[{...router,state:'revoked'},{...router,subscription_id:'two',router_id:'b'.repeat(32)}]
  assert.equal((await report()).data.collection.mode,'basic')
  s.routers[0]=router
  const env=await s.manage('discover',{environment:true})
  assert.equal(env.data.subscriptions[0].collection.mode,'home')
  assert.equal(env.data.local_background_required,false)
  assert.ok((await report()).data.issues.includes('router_offline'))
  assert.equal((await s.plan({action:'device.enable',id:'one'})).reason,'router_registered')
  s.routers.push({...router,router_id:'c'.repeat(32)})
  assert.equal((await report()).next.field,'router_id')
  assert.equal((await report('b'.repeat(32))).next.field,'router_id')
  assert.equal((await report(router.router_id)).data.measurement.quality.playback_verified,false)
  s.broken=true
  assert.equal((await report()).status,'blocked')
  assert.equal((await s.manage('discover',{environment:true})).data.inventory_incomplete,true)
  assert.equal(s.writes.length,0)
})

test('single device probe needs a unique node, matching publication and explicit execution',async()=>{
  const s=fixture(),task={action:'device.probe',id:'one',mode:'download'}
  assert.equal((await s.plan(task)).next.field,'node')
  task.node='A'
  const plan=await s.plan(task)
  s.digest='c'
  assert.equal((await s.execute(plan)).reason,'subscription_changed')
  assert.equal(s.writes.length,0)
  assert.equal((await s.execute(await s.plan(task))).status,'done')
  assert.equal(s.writes.length,1)
  assert.equal(s.writes[0].confirm,true)
  assert.equal(s.writes[0].upload,undefined)
})

test('same-version builds, missing heartbeat metadata and network failures remain separate',async()=>{
  const s=fixture()
  const build={arch:'amd64',version:'0.1.0-beta.7',digest:'a'.repeat(64)}
  s.health={server_version:s.version,server_digest:'other',router_diagnostics:1,router_download:1,extension_catalog:1}
  const health={build,protocol:1,applied:0,queued:0,dropped:0,recovered:0,failures:0,error:'none',last_error:0,last_ack:100}
  s.routers=[{router_id:'c'.repeat(32),subscription_id:'one',state:'healthy',last_sample:100,
    available_kib:50000,rss_kib:9000,snapshots:21,delay_nodes:86,
    collection:{link:'online',heartbeat:100,applied:true,health,desired:{generation:0,mode:'standard',seconds:300,report_choices:false}}}]
  const check=async()=>(await s.manage('discover',{environment:true})).data
  const env=await check()
  assert.equal(env.components.server.state,'different')
  assert.equal(env.components.collectors[0].state,'different')
  assert.deepEqual(env.components.collectors[0].missing,['home_download'])
  assert.equal(env.restart_required,false)
  health.download_supported=true
  build.digest='f'.repeat(64)
  assert.equal((await check()).components.collectors[0].state,'matched')
  delete health.build
  assert.equal((await check()).components.collectors[0].state,'unknown')
  const codes=['mass_failure','single_candidate']
  s.rank={status:'available',groups:[],activity:[],publication_current:false,
    network_health:{level:'critical',issues:codes,windows:5,excluded:2,
      groups:[{group:2,expected:86,tested:86,failed:85,eligible:1,success_pct:1.16,coverage_pct:100,issues:codes}]},
    sync:{state:'derived',observed:'c'.repeat(12),base:'b'.repeat(12),delivered:'a'.repeat(12),
      archived:null,published_at:'2026-12-22T10:00:00Z',last_match_at:null,changes:null}}
  const diagnose=()=>s.manage('diagnose',{task:{action:'network',id:'one'}})
  const result=await diagnose()
  assert.deepEqual(result.data.issues,codes)
  assert.match(result.next.message,/大量测速失败/)
  assert.equal(result.data.capabilities.home_download.supported,true)
  assert.equal(result.data.capabilities.home_download.enabled,false)
  s.rank.sync.state='older_base'
  assert.ok((await diagnose()).data.issues.includes('sync_older_base'))
  s.mcp='replacement'
  assert.deepEqual((await check()).components.mcp.changed,['mcp'])
  assert.ok((await check()).restart_required)
  assert.equal(s.writes.length,0)
})
