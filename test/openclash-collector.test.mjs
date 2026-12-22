import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openClashWorkflow } from '../agent/openclash-setup.mjs'
import { createCollector } from '../agent/openclash-collector.mjs'
import { rankWindows } from '../agent/openclash-history.mjs'
import { scheduler } from '../agent/openclash-scheduler.mjs'
import { monitor } from '../agent/openclash-worker.mjs'

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(),'viawisp & test-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  return dir
}

async function fixture(t) {
  const home = sandbox(t)
  const state = {time:1800000000, version:'e'.repeat(64), network:'c'.repeat(16), service:true, calls:[]}
  const run = async (parts,{data}) => {
    const route = parts.join(' ')
    assert.ok(['auth status','doctor','subscription list','subscription probe'].includes(route))
    if (data) assert.equal(data.mode,'list')
    return { structuredContent:{result:{
      'auth status':{url:'https://service.test',admin:true}, doctor:{api:2},
      'subscription list':[{id:'daily',pid:'plan',name:'test',paused:0}],
      'subscription probe':{digest:state.version,nodes:data?.identities
        ? ['v1_'+'a'.repeat(64),'v1_'+'b'.repeat(64)] : ['alpha','beta']}
    }[route]} }
  }
  const inspect = async (target, signal, options) => {
    if (state.error) throw Error(state.error)
    const {time, network} = state
    if (options) state.calls.push(options.seconds)
    return { core:'v1.19.0', openclash:'0.46.0', source_digest:'e'.repeat(64), available_kib:state.memory ?? 110000,
      flags:{enable:true,enable_udp_proxy:true}, mode:'rule', source_nodes:2, proxies_read:true, rules_read:true,
      runtime:{nodes:2,active_nodes:2,aligned_nodes:2,groups:[{name:'自动切换',type:'url-test',
        url_test:{observed:2,current:{source_index:1},target:'gstatic_204'}}]},
      observation:{arch:'mips',cores:2,runtime:'f'.repeat(64),network,started:time-1,finished:time,snapshots:2,
        state:state.window ?? 'ok',incomplete:false,points:[[0,1,time-1,state.delay ?? 15],[0,2,time-1,20]],
        traffic:[['1'.repeat(16),'game','udp',1,'RuleSet',2,512,120]], unsafe:'private-device'} }
  }
  const flow = openClashWorkflow({run,inspect,home})
  const plan = await flow('plan',{ssh:{host:'router.test'}})
  const {connection_id} = await flow('save',{...plan.next.arguments,confirm:true})
  const manager = {
    backend:'systemd', capabilities:() => ({backend:'systemd',missing:[],user_service:state.service}),
    job:() => ({installed:() => state.started, start() { if (state.failStart) throw Error('start_failed'); state.started = true },
      stop() { if (state.failStop) throw Error('stop_failed'); state.started = false }})
  }
  const collector = createCollector({home,run,manager,inspect,now:()=>state.time})
  const request = (action,params={}) => collector.request(action,{connection_id,...params})
  const apply = next => request('collector',{...next.arguments,confirm:true})
  return {home,connection_id,collector,request,apply,flow,state}
}

test('observer computes deltas and rejects untrusted, oversized and ambiguous connections', () => {
  const result = execFileSync('ruby',['-rjson','-r','./agent/openclash-observe.rb','-e',[
    'o = OpenClash::Observer.new',
    'def o.pseudonym(kind,value); "a"*16; end',
    "data = {'id'=>'private-id','metadata'=>{'sourceIP'=>'private-source','host'=>'cdn.googlevideo.com','network'=>'tcp'},",
    "'rule'=>'RuleSet','rulePayload'=>'private-rule','download'=>999,'upload'=>30,'chains'=>['private-node']}",
    "index = {'private-node'=>1}",
    'raise unless o.snapshot([data],index) == false',
    "data['download'] += 34; data['upload'] += 21",
    'raise unless o.snapshot([data],index) == false',
    "data['download'] = 1; data['upload'] = 2",
    'o.snapshot([data],index)',
    "data['metadata']['host'] = 'store.playstation.com'",
    "data['metadata']['network'] = 'udp'",
    'raise unless o.snapshot([data],index)',
    'raise unless o.snapshot(Array.new(513,data),index).nil?',
    'raise unless o.snapshot([data,data],index).nil?',
    'raise unless o.snapshot(nil,index).nil?',
    "raise unless o.category('notyoutube.com',nil) == 'other'",
    'puts JSON.generate(o.instance_variable_get(:@bins).map { |k,v| k+v })'
  ].join("\n")],{encoding:'utf8'})
  assert.doesNotMatch(result,/private|googlevideo|playstation/)
  const bins = JSON.parse(result)
  assert.deepEqual(bins[0].slice(1),['youtube','tcp',1,'RuleSet',3,34,21])
  assert.deepEqual(bins[1].slice(1),['psn','udp',1,'RuleSet',2,0,0])
})

test('capability preview, service confirmation, independent worker, status and shutdown', async t => {
  const {collector,request,flow,state,apply,connection_id,home} = await fixture(t)
  const preview = await request('capabilities',{intent:'enable'})
  assert.equal(preview.placement,'user_service')
  assert.deepEqual(state.calls,[-1])
  assert.equal(existsSync(join(home,'.config/viawisp/collectors')),false)
  assert.equal((await request('collector',preview.next.arguments)).reason,'confirmation_required')
  state.network = 'd'.repeat(16)
  assert.equal((await apply(preview.next)).reason,'plan_changed')
  const next = (await request('capabilities',{intent:'enable'})).next
  state.failStart = true
  assert.equal((await apply(next)).reason,'start_failed')
  assert.equal(collector.store(connection_id).enabled(),undefined)
  state.failStart = false
  assert.equal((await apply(next)).status,'scheduled')
  assert.equal((await request('status')).collectors[0].state,'starting')
  assert.equal((await flow('forget',{connection_id})).reason,'collector_enabled')
  const stop = new AbortController()
  let windows = 0
  await monitor(connection_id, collector, stop.signal, async () => {
    if (++windows === 4) stop.abort()
    else state.time += 300
  })
  assert.deepEqual(state.calls.slice(-4),[1,280,280,280])
  const status = (await request('status')).collectors[0]
  assert.equal(status.state,'healthy')
  assert.equal(status.activity.topics.game.download_bytes,512)
  const rank = await request('rank',{hours:1,limit:2})
  assert.equal(rank.status,'available')
  assert.equal(rank.groups[0].best[0].source_index,1)
  const named = await request('rank',{hours:1,limit:2,include_names:true})
  assert.equal(named.groups[0].best[0].name,'alpha')
  state.network = 'a'.repeat(16)
  assert.equal((await request('rank',{hours:1,limit:2,include_names:true})).reason,'context_changed')
  const summary = (await request('status',{hours:1})).collectors[0].history
  assert.equal(summary.rows[0].download_bytes,4 * 512)
  assert.equal(summary.rows[0].protocol,'udp')
  const path = join(home,'.config/viawisp/collectors',connection_id)
  for (const file of readdirSync(path)) {
    assert.equal(statSync(join(path,file)).mode & 0o777,0o600)
    assert.doesNotMatch(readFileSync(join(path,file),'utf8'),/private|router\.test|service\.test|alpha|v1_|eeeeeeee/)
  }
  state.time += 1000
  assert.equal((await request('status')).collectors[0].state,'stale')
  assert.equal((await request('rank',{hours:1,limit:2})).status,'stale')
  state.failStop = true
  const disable = () => request('collector',{action:'disable',confirm:true})
  assert.equal((await disable()).reason,'stop_failed')
  assert.ok(collector.store(connection_id).enabled())
  state.failStop = false
  assert.equal((await disable()).status,'disabled')
  assert.equal((await flow('forget',{connection_id})).status,'forgotten')
})

test('no manager, low memory, stale publications, network change, partial and failed reads', async t => {
  const {state,apply,request,collector,connection_id} = await fixture(t)
  state.service = false
  const preview = await request('capabilities',{intent:'enable'})
  assert.equal(preview.next.arguments.action,'run')
  state.memory = 12000
  assert.equal((await apply(preview.next)).reason,'memory_unknown_or_low')
  state.memory = 100000
  assert.equal((await apply(preview.next)).status,'collected')
  const tick = () => collector.collect(connection_id,1)
  state.time += 300
  state.window = 'network_changed'
  assert.equal((await tick()).reason,'invalid_window')
  state.version = '0'.repeat(64)
  assert.equal((await tick()).reason,'version_mismatch')
  state.version = 'e'.repeat(64)
  state.error = 'host_key_changed'
  assert.equal((await tick()).reason,'host_key_changed')
  assert.equal((await request('status')).collectors[0].last_error,'host_key_changed')
  assert.equal((await request('rank')).status,'last_attempt_failed')
  state.error = null
  state.network = null
  state.window = 'unavailable'
  assert.equal((await tick()).activity.state,'unavailable')
  assert.equal((await request('rank')).status,'network_unknown')
  const log = collector.store(connection_id)
  assert.equal([...log.windows()].length,2)
  state.time += 8*86400
  await tick()
  assert.equal([...log.windows()].length,1)
  await log.exclusive(async () => assert.rejects(tick,/busy/))
})

test('history isolates context and test groups, counts a repeated reading once and never ranks timeouts first', () => {
  const now = 1800000000
  const windows = [0,1,2,3,4].map(i => ({
    at:now-300*i, scope:i===4?'old':'current',network_known:true,
    groups:[{name:'a',target:'other',current:1},{name:'b',target:'other',current:2}],
    points:[[0,'x',1,now-i*300,i===0?0:1],[0,'y',2,now-Math.max(1,i)*300,30],
      [1,'x',1,now-300*i,100]]
  }))
  const result = rankWindows(windows,now,5)
  assert.equal(result.other_contexts,1)
  assert.equal(result.groups[0].current.success,3)
  assert.equal(result.groups[0].current.latest_ms,null)
  assert.deepEqual(result.groups[0].best.map(v=>v.source_index),[2])
  assert.equal(result.groups[0].best[0].attempts,3)
  assert.equal(result.groups[1].best[0].p95_ms,100)
})

test('capability discovery finds the optional ClashX Meta core without running it', t => {
  const home = sandbox(t)
  const folder = join(home,'Library/Application Support/com.metacubex.ClashX.meta/.private_core')
  const host = scheduler({home,platform:'darwin',env:{PATH:''},run:() => false})
  assert.equal(host.capabilities().mihomo_found,false)
  mkdirSync(folder,{recursive:true})
  writeFileSync(join(folder,'com.metacubex.ClashX.ProxyConfigHelper.meta'),'not-a-program',{mode:0o700})
  assert.equal(host.capabilities().mihomo_found,true)
})

for (const platform of ['darwin','linux']) {
  test(platform + ' service definition, verified activation, teardown, rollback and conflict protection', t => {
    const home = sandbox(t)
    const id = 'f'.repeat(24)
    let active = false
    let reject = false
    const run = (file,args) => {
      if (file.endsWith('ruby')) return true
      if (args.includes('show') || (args[0]==='print' && !args[1].includes('viawisp'))) return true
      if (args.includes('print') || args.includes('is-active') || args.includes('is-enabled')) return active
      if (args.includes('enable') || args.includes('bootstrap')) return active = !reject
      if (args.includes('disable') || args.includes('bootout')) active = false
      return true
    }
    const manager = scheduler({home, platform,env:{PATH:process.env.PATH},run})
    assert.equal(manager.capabilities().user_service,true)
    const job = manager.job(id)
    const file = join(home,platform === 'darwin' ? 'Library/LaunchAgents':'.config/systemd/user',
      'io.viawisp.openclash.'+id+(platform === 'darwin'?'.plist':'.service'))
    job.start()
    assert.equal(job.installed(),true)
    assert.match(readFileSync(file,'utf8'), /openclash-worker\.mjs/)
    if (platform==='darwin' && process.platform==='darwin') execFileSync('/usr/bin/plutil',['-lint',file])
    assert.throws(()=>job.start(),/unit_conflict/)
    job.stop()
    assert.equal(existsSync(file),false)
    reject = true
    assert.throws(()=>job.start(),/start_failed/)
    assert.equal(existsSync(file),false)
    writeFileSync(file,'unrelated')
    assert.throws(()=>job.stop(),/unit_conflict/)
    assert.equal(readFileSync(file,'utf8'),'unrelated')
  })
}

test('local collector defaults to one shot even with a working service manager',async t=>{
  const {request}=await fixture(t)
  assert.equal((await request('capabilities')).next.arguments.action,'run')
})
