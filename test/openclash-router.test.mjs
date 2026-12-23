import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openClashWorkflow } from '../agent/openclash-setup.mjs'
import { routerManager, routerScript } from '../agent/openclash-router.mjs'
import { history } from '../agent/openclash-history.mjs'
import { taskManager } from '../agent/tasks.mjs'

const sha = v=>createHash('sha256').update(v).digest('hex')
const service='https://cloud.test'
const digest='a'.repeat(64)
const ssh={host:'router.test'}
const subscription_id='s'
const artifact=Buffer.alloc(1024)
artifact.writeUInt32BE(0x7f454c46)
artifact.writeUInt16LE(183,18)

function sandbox(t) {
  const home=mkdtempSync(join(tmpdir(),'viawisp-test-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  return home
}

async function fixture(t) {
  const home=sandbox(t)
  const state={home,probe:'empty aarch64 30000',health:1,memory:90000,requests:[],effects:[]}
  const report={
    flags:{enable:true},core:'1.19.0',mode:'rule',proxies_read:true,rules_read:true,
    source_nodes:1,source_groups:1,source_digest:digest,
    runtime:{nodes:1,active_nodes:1,aligned_nodes:1,groups:[{type:'url-test'}]},
    observation:{runtime:'f'.repeat(64),network:'1'.repeat(16),path_digest:'c'.repeat(64)}
  }
  const inspect=async(target,signal,settings)=>{
    if(settings?.traceOrigin) {
      assert.deepEqual(settings,{traceOrigin:service,pid:42})
      assert.deepEqual(target,ssh)
      return {...report,trace:state.trace}
    }
    return {...report,available_kib:state.memory}
  }
  const run=async (cmd,{data})=>{
    const key=cmd.join(' ')
    if (state.networkDown && key!=='auth status') {
      state.networkCalls++
      throw Error('no cloud')
    }
    const responses={'auth status':{admin:true,url:service},doctor:{api:2,router_metrics:state.health,router_download:state.download,router_collection:1,router_scenes:1,router_observe:1,home_priority:1},
      'subscription list':[{id:'s',pid:'daily',paused:0,name:'test'}],
      'subscription probe':{digest,nodes:['Node A']}}
    let result=responses[key]
    if (key==='subscription router') {
      state.requests.push(data)
      if (data.action==='enroll') {
        state.hash=data.token_hash
        state.id=data.router_id
        result={state:'registered',router_id:state.id}
      }
      if (data.action==='status') result=state.offline?[]:[{state:state.cloudState??'healthy',router_id:state.id,subscription_id,last_sample:state.latest??100,
          collection:state.collection,rss_kib:12000,available_kib:60000,delay_nodes:1,snapshots:2,secret:'private-secret'}]
      if (data.action==='revoke') result={state:'revoked',router_id:data.router_id}
      if (data.action==='rank') result={status:'available',groups:[{group:1,observed:1,failed_latest:0,current:null,
          best:[{source_index:1,attempts:4,success:4,latest_at:100,latest_ms:52,p95_ms:52,median_ms:50,eligible:true}]}],
        digest,activity:[],secret:'private-raw'}
    }
    return {structuredContent:{result}}
  }
  const remote=async (target,op,input)=>{
    if (op==='probe') return state.probe
    if (op==='link-check') {
      assert.equal(input,state.probe.substring(8)+'\n'+service+'\n')
      return state.link
    }
    if (op==='recover' && state.recover) {
      const [owner,prior,digest,body]=input.toString().split('\n',4)
      assert.ok(state.probe.endsWith(' '+owner))
      assert.equal(prior,state.binary)
      assert.equal(digest,sha(artifact))
      assert.deepEqual(input.subarray(input.length-artifact.length),artifact)
      return JSON.stringify(state.recover(JSON.parse(body)))
    }
    if (op==='resources') return 'aarch64 '+(state.binary??sha(artifact))+' 42 10240 12288 98234 123 24 30000 80000'
    if (op==='upgrade') {
      state.backup=state.binary
      state.binary=sha(artifact)
      if (!state.stale) state.latest=500
      return 'started'
    }
    if (op==='commit-upgrade') {
      if (input.split('\n')[3]===state.marker) state.probe=state.probe.replace('running-policy ','running ')
      return 'verified'
    }
    if (op==='undo-upgrade') {state.binary=state.backup;return 'restored'}
    state.effects.push(op)
    if (op==='install') {
      const [owner,checksum,config]=input.toString().split('\n',3)
      state.config=JSON.parse(config)
      state.checksum=checksum
      state.probe='running '+owner
      if (state.fail) throw Error('private-ssh-error')
      return 'started'
    }
    if (op==='remove' && state.probe==='running '+input.trim()) {
      if (state.cleanupFailure) throw Error('private-cleanup-error')
      state.probe='empty aarch64 30000'
      return 'removed'
    }
    throw Error('private-unknown')
  }
  const flow=openClashWorkflow({home,inspect,run})
  const preview=await flow('plan',{ssh,subscription_id})
  const saved=await flow('save',{...preview.next.arguments,confirm:true})
  state.idArgs={connection_id:saved.connection_id}
  state.manager=routerManager({home,inspect,run,remote,artifact:()=>artifact,wait:async()=>{}})
  state.task=taskManager({home,run,inspect,workflow:flow,request:state.manager.request})
  return state
}

test('offline recovery on another build cannot enable probes, replay approvals or cross owners',async t=>{
  const f=await fixture(t)
  const call=f.task
  const execute=plan=>call('execute',JSON.parse(JSON.stringify({...plan.next.arguments,confirm:true})))
  const install=await call('plan',{goal:'install',...f.idArgs})
  assert.equal(install.next.tool,'viawisp_execute')
  assert.equal((await execute(install)).outcome,'installed')
  f.probe=f.probe.replace('running ','running-policy ')
  f.binary='f'.repeat(64)
  const plan=goal=>call('recover',{goal,...f.idArgs,...(goal==='pause'||goal==='rollback'?{kind:'youtube'}:{})})
  const backup='b'.repeat(24)
  const route={kind:'youtube',mode:'auto',nodes:[1,2],current:2,previous:1,expected:2,changed_at:1,cooldown_seconds:0,event:'enable'}
  let changes=0
  f.recover=input=>{
    assert.ok(['status','pause','rollback','remove'].includes(input.action))
    if(input.action==='status')return {status:'configured',state:'ready',backup,routes:[route],secret:'private-data'}
    if(!input.revision)return {status:'ready',revision:'e'.repeat(24),backup,previous:1,current:2}
    changes++
    route.mode='paused'
    route.event='pause'
    return {status:'paused',backup}
  }
  const upgrade=()=>call('plan',{goal:'upgrade',...f.idArgs})
  assert.equal((await upgrade()).reason,'policy_installed')
  for(const goal of ['observe','prepare','enable','test']){
    const args={...f.idArgs,goal,...(goal==='prepare'?{options:{youtube:{nodes:[1,2],height:1080,streams:1}}}:{}),
      ...(['test','enable'].includes(goal)?{kind:'ps5'}:{}),...(goal==='enable'?{verified:true}:{})}
    assert.equal((await call('plan',args)).reason,'collector_version')
  }
  f.networkDown=true
  f.networkCalls=0
  assert.equal((await call('discover',{local_only:true})).data.connections.length,1)
  const status=await plan('status')
  assert.equal(status.phase,'auto')
  assert.equal(status.data.compatibility_recovery,true)
  assert.doesNotMatch(JSON.stringify(status),/private-data|digest|checksum/)
  const old=await plan('pause')
  assert.equal(old.status,'ready')
  assert.equal(old.planned_phase,'fixed')
  assert.equal((await plan('rollback')).data.previous,1)
  assert.equal(changes,0)
  f.binary='a'.repeat(64)
  assert.equal((await execute(old)).reason,'plan_changed')
  assert.equal(changes,0)
  const result=await execute(await plan('pause'))
  assert.equal(result.outcome,'paused')
  assert.equal(result.phase,'fixed')
  assert.equal(result.data.routes[0].auto_enabled,false)
  assert.equal(changes,1)
  let present=true
  f.recover=input=>{
    if(input.action==='status') return present?{status:'observing',mode:'observe',passive:true,since:1}:{status:'absent'}
    if(input.action==='remove' && !input.revision) return {status:'ready',passive:true,revision:'a'.repeat(24)}
    assert.equal(input.action,'remove')
    present=false
    f.probe=f.probe.replace('running-policy ','running ')
    return {status:'removed',passive:true}
  }
  assert.equal((await plan('status')).phase,'passive')
  assert.equal((await execute(await plan('remove'))).phase,'none')
  const previous=f.probe
  f.probe=previous+'different'
  assert.equal((await plan('status')).reason,'conflict')
  assert.equal(f.networkCalls,0)
  f.probe=previous
  f.networkDown=false
  assert.equal((await upgrade()).status,'ready')
})

test('router lifecycle verifies the first upload, scopes credentials and avoids reinstalling',async t=>{
  const f=await fixture(t)
  const {request}=f.manager
  const plan=await request('plan',f.idArgs)
  assert.equal(plan.status,'ready')
  assert.equal(plan.next.tool,'openclash_router_apply')
  assert.deepEqual(f.requests,[])
  assert.equal((await request('apply',plan.next.arguments)).reason,'confirmation_required')
  assert.equal((await request('apply',{...plan.next.arguments,revision:'b'.repeat(24),confirm:true})).reason,'plan_changed')
  assert.deepEqual(f.effects,[])
  const steps=[]
  const installed=await request('apply',{...plan.next.arguments,confirm:true},undefined,message=>steps.push(message))
  assert.equal(installed.status,'installed')
  assert.equal(steps.length,4)
  assert.match(steps.at(-1),/核对云端首条样本/)
  assert.equal(f.checksum,sha(artifact))
  assert.equal(f.config.origin,service)
  assert.equal(sha(f.config.token),f.hash)
  assert.match(f.config.salt,/^[a-f0-9]{64}$/)
  assert.deepEqual(Object.keys(f.config).sort(),['origin','path_digest','salt','token'])
  assert.ok(f.requests.every(r=>r.service===service))
  assert.ok(!JSON.stringify(f.requests).includes(f.config.token))
  const repeat=await request('plan',f.idArgs)
  assert.equal(repeat.status,'configured')
  assert.equal(repeat.process.binary_matches,true)
  assert.equal(repeat.process.rss_kib,10240)
  assert.equal(repeat.process.system_ticks,30000)
  const ranking=await request('rank',{router_id:f.id,include_names:true})
  assert.equal(ranking.groups[0].best[0].name,'Node A')
  const remove=await request('plan',{...f.idArgs,action:'remove'})
  assert.equal(remove.next.arguments.action,'remove')
  const stopped=await request('apply',{...remove.next.arguments,confirm:true})
  assert.equal(stopped.status,'removed')
  assert.equal(f.requests.at(-1).action,'revoke')
  assert.deepEqual(f.effects,['install','remove'])
  const out=JSON.stringify({installed,repeat,ranking,remove,stopped})
  for (const text of [f.config.token,f.config.salt,f.hash,'private-']) assert.ok(!out.includes(text))
})

test('router preflight preserves conflicts, older servers and control-host tasks',async t=>{
  const f=await fixture(t)
  const {request}=f.manager
  for (const [probe,reason] of [['unsupported','unsupported'],['conflict','conflict'],
      ['empty mips 80000','unsupported_arch'],['empty aarch64 1','low_storage'],
      ['running '+'1'.repeat(32)+':'+'1'.repeat(24)+':s','conflict']]) {
    f.probe=probe
    assert.equal((await request('plan',f.idArgs)).reason,reason)
  }
  f.probe='empty aarch64 80000'
  f.memory=12
  assert.equal((await request('plan',f.idArgs)).reason,'low_memory')
  f.health=0
  assert.equal((await request('plan',f.idArgs)).reason,'server_upgrade_required')
  f.health=1
  history(f.home,f.idArgs.connection_id).enable({generation:'f'.repeat(32),backend:'systemd',since:1})
  assert.equal((await request('plan',f.idArgs)).reason,'local_enabled')
  assert.deepEqual(f.requests,[])
  assert.deepEqual(f.effects,[])
})

test('failed transfer, no receipt or incomplete rollback never report success',async t=>{
  for (const flags of [{fail:true},{offline:true},{cleanupFailure:true,offline:true}]) {
    const f=Object.assign(await fixture(t),flags)
    const {request}=f.manager
    const plan=await request('plan',f.idArgs)
    const result=await request('apply',{...plan.next.arguments,confirm:true})
    assert.equal(result.reason,flags.cleanupFailure?'cleanup_unverified':'install_unverified')
    assert.equal(f.requests.at(-1).action,'revoke')
    assert.deepEqual(f.effects,['install','remove'])
    assert.doesNotMatch(JSON.stringify(result),/private-/)
  }
})

test('installer verifies binary and ownership, removes only its own files and rolls back failed starts',t=>{
  const home=sandbox(t)
  const init=`#!/bin/sh
case "$1" in
enable) touch "$HOME/enabled";;
start) [ -z "$BAD_START" ] && touch "$HOME/running";;
enabled|running) test -f "$HOME/$1";;
stop) rm -f "$HOME/running";;
disable) rm -f "$HOME/enabled";;
esac
`
  const script=readFileSync(new URL('../agent/openclash-router.sh',import.meta.url),'utf8')
    .replace('__INIT_SCRIPT__',init.trimEnd()).replace('__INIT_HASH__',sha(init))
    .replace(/supported\(\) \{[^}]+\}/,'supported() { return 0; }')
    .replace(/^dir=.+$/m,'dir="$HOME/dir"').replace(/^init=.+$/m,'init="$HOME/init"')
    .replace(/^enabled=.+$/m,'enabled="$HOME/enabled"').replace(/^stop=.+$/m,'stop="$HOME/stop"')
    .replace('df -k /etc','df -k "$HOME"')
  assert.ok(!script.includes('/etc/'))
  writeFileSync(join(home,'sha256sum'),'#!/bin/sh\nexec shasum -a 256 "$@"\n',{mode:0o700})
  const invoke=(op,input='',extra={})=>spawnSync('sh',['-c',script,'test',op],{input,
    env:{HOME:home,PATH:home+':'+process.env.PATH,...extra},encoding:'utf8'})
  const input=Buffer.concat([Buffer.from('test-owner\n'+sha(artifact)+'\n{}\n'),artifact])
  for (const [bytes,flags] of [[input.subarray(0,input.length-3),{}],[input,{BAD_START:'1'}]]) {
    assert.notEqual(invoke('install',bytes,flags).status,0)
    assert.equal(existsSync(join(home,'dir')),false)
    assert.equal(existsSync(join(home,'init')),false)
  }
  const first=invoke('install',input)
  assert.equal(first.status,0,first.stderr)
  assert.equal(statSync(join(home,'dir/config.json')).mode & 0o777,0o600)
  assert.deepEqual(readFileSync(join(home,'dir/collector')),artifact)
  assert.equal(invoke('probe').stdout.trim(),'running test-owner')
  writeFileSync(join(home,'curl'),`#!/bin/sh
case "$*" in
  *"https://service.example/.well-known/viawisp") ;;
  *) exit 2 ;;
esac
if [ "$2" = -4 ]; then echo '200 0.1 0.2 0.3 192.0.2.1'; exit 0; fi
echo '000 0.002 0.004 0.000 198.18.0.1'
exit 28
`,{mode:0o700})
  const link='test-owner\nhttps://service.example\n'
  const checked=invoke('link-check',link)
  assert.equal(checked.status,0,checked.stderr)
  assert.equal(checked.stdout.trim(),'tls_timeout 000 benchmark\nok 200 ipv4')
  assert.notEqual(invoke('link-check',link.replace('test-owner','other')).status,0)
  const recovery=Buffer.from('#!/bin/sh\n[ "$1" = recover ] || exit 1\ncat\n')
  const header='test-owner\n'+sha(artifact)+'\n'+sha(recovery)+'\n{"action":"status"}\n'
  assert.equal(invoke('recover',Buffer.concat([Buffer.from(header),recovery])).stdout.trim(),'{"action":"status"}')
  assert.notEqual(invoke('recover',header+'not-the-helper').status,0)
  assert.notEqual(invoke('recover',header.replace('test-owner','foreign')+recovery).status,0)
  assert.notEqual(invoke('recover',header.replace(sha(artifact),'a'.repeat(64))+recovery).status,0)
  assert.deepEqual(readFileSync(join(home,'dir/collector')),artifact)
  assert.notEqual(invoke('install',input).status,0)
  const marker=join(home,'dir/routing.json')
  const update='test-owner\n'+sha(artifact)+'\n'+sha(recovery)+'\n'+sha('passive')+'\n'
  writeFileSync(marker,'changed')
  assert.notEqual(invoke('upgrade',update+recovery).status,0)
  writeFileSync(marker,'passive')
  assert.equal(invoke('upgrade',update+recovery).stdout.trim(),'started')
  assert.equal(invoke('undo-upgrade',update).stdout.trim(),'restored')
  assert.equal(readFileSync(marker,'utf8'),'passive')
  assert.equal(invoke('upgrade',update+recovery).stdout.trim(),'started')
  writeFileSync(marker,'changed')
  assert.notEqual(invoke('commit-upgrade',update).status,0)
  assert.equal(readFileSync(marker,'utf8'),'changed')
  writeFileSync(marker,'passive')
  assert.equal(invoke('commit-upgrade',update).stdout.trim(),'verified')
  assert.equal(existsSync(marker),false)
  assert.notEqual(invoke('remove','other-owner\n').status,0)
  assert.equal(existsSync(join(home,'dir')),true)
  assert.equal(invoke('remove','test-owner\n').stdout.trim(),'removed')
  assert.match(invoke('probe').stdout,/^empty /)
  writeFileSync(join(home,'init'),'foreign')
  assert.equal(invoke('probe').stdout.trim(),'conflict')
  assert.notEqual(invoke('install',input).status,0)
  assert.equal(readFileSync(join(home,'init'),'utf8'),'foreign')
})

test('updating a collector preserves its enrollment and verifies a newer receipt or restores the prior program',async t=>{
  const f=await fixture(t)
  const {request}=f.manager
  const plan=await request('plan',f.idArgs)
  const installed=await request('apply',{...plan.next.arguments,confirm:true})
  assert.equal(installed.status,'installed')
  const preview=()=>request('plan',{...f.idArgs,action:'upgrade'})
  assert.equal((await preview()).status,'current')
  f.binary='f'.repeat(64)
  f.cloudState='stale'
  assert.equal((await preview()).status,'ready')
  f.cloudState='healthy'
  const candidate=await preview()
  assert.equal(candidate.status,'ready')
  f.stale=true
  const apply=()=>request('apply',{...candidate.next.arguments,confirm:true})
  assert.equal((await apply()).reason,'upgrade_restored')
  assert.equal(f.binary,'f'.repeat(64))
  f.stale=false
  const upgrade=await apply()
  assert.equal(upgrade.status,'upgraded')
  assert.equal(upgrade.router_id,installed.router_id)
  assert.equal(f.requests.filter(r=>r.action==='enroll').length,1)
  assert.equal((await preview()).status,'current')
})

test('a legacy home server never receives a business change or a generic write as a substitute',async t=>{
  const f=await fixture(t)
  f.id='b'.repeat(32)
  const old=await f.task('plan',{goal:'prioritize',router_id:f.id,kind:'youtube'})
  assert.equal(old.reason,'server_upgrade_required')
  const flat=await f.task('plan',{goal:'prioritize',router_id:f.id,layout:'flat'})
  assert.equal(flat.reason,'server_upgrade_required')
  assert.equal(f.requests.some(input=>input.action==='priority'),false)
})

test('download diagnostic requires compatible cloud and collector, cost preview and unchanged consent',async t=>{
  const s=await fixture(t)
  s.id='a'.repeat(32)
  s.collection={heartbeat:123,link:'online',applied:true,desired:{generation:1,mode:'standard',seconds:300,report_choices:false},
    health:{protocol:1,applied:1,queued:0,dropped:0,recovered:0,failures:0,error:'none',last_error:0,last_ack:100}}
  const task={goal:'collection',mode:'standard',seconds:300,router_id:s.id,download_probe:true}
  assert.equal((await s.task('plan',task)).reason,'server_upgrade_required')
  s.download=1
  assert.equal((await s.task('plan',task)).reason,'collector_upgrade_required')
  s.collection.health.download_supported=true
  const plan=await s.task('plan',task)
  assert.match(plan.next.message,/2 MiB/)
  assert.equal((await s.task('execute',{...plan.next.arguments,download_probe:false,confirm:true})).reason,'plan_changed')
  assert.ok(!s.requests.some(x=>x.action==='collection'))
})

test('upgrade binds legacy passive marker, rejects changes, preserves it on rollback',async t=>{
  const f=await fixture(t)
  const {request}=f.manager
  const install=await request('plan',f.idArgs)
  await request('apply',{...install.next.arguments,confirm:true})
  f.probe=f.probe.replace('running ','running-policy ')
  f.binary='f'.repeat(64)
  f.recover=({action})=>{
    assert.equal(action,'status')
    return {status:'observing',mode:'observe',passive:true,since:1,marker_sha256:f.marker}
  }
  const plan=()=>request('plan',{...f.idArgs,action:'upgrade'})
  assert.equal((await plan()).reason,'policy_installed')
  f.marker='1'.repeat(64)
  const approval=(await plan()).next.arguments
  const apply=()=>request('apply',{...approval,confirm:true})
  f.marker='2'.repeat(64)
  assert.equal((await apply()).reason,'plan_changed')
  f.marker='1'.repeat(64)
  f.stale=true
  assert.equal((await apply()).reason,'upgrade_restored')
  assert.ok(f.probe.startsWith('running-policy '))
  f.stale=false
  assert.equal((await apply()).status,'upgraded')
  assert.ok(f.probe.startsWith('running '))
})

test('router HTTPS diagnosis uses only the installed service and rejects raw output', async t=>{
  const f=await fixture(t)
  const input={...f.idArgs,check_service:true}
  const check=()=>f.task('diagnose',input)
  assert.equal((await check()).reason,'collector_required')
  const plan=await f.manager.request('plan',f.idArgs)
  await f.manager.request('apply',{...plan.next.arguments,confirm:true})
  f.link='connect_timeout 000 unknown\nok 200 ipv4'
  const result=await check()
  assert.equal(result.data.stage,'connect_timeout')
  assert.equal(result.data.ipv4.stage,'ok')
  f.link='ok 200 ipv4'
  assert.equal((await check()).data.verified,true)
  f.link='raw key material'
  assert.equal((await check()).reason,'unverified')
})

test('router commands fit small SSH servers and contain valid shell syntax',()=>{
  for (const op of ['probe','resources','link-check','install','remove','policy','recover','upgrade','commit-upgrade','undo-upgrade']) {
    const cmd=routerScript(op)
    assert.ok(Buffer.byteLength(cmd)<8192)
    const syntax=spawnSync('sh',['-c',cmd.replace(/^sh -c /,'sh -n -c ')])
    assert.equal(syntax.status,0,op)
  }
  assert.throws(()=>routerScript('other'))
})

test('passive service trace requires an owned collector and excludes concurrent checks',async t=>{
  const f=await fixture(t)
  const input={...f.idArgs,trace_service:true}
  assert.equal((await f.task('diagnose',input)).reason,'collector_required')
  const p=await f.manager.request('plan',f.idArgs)
  await f.manager.request('apply',{...p.next.arguments,confirm:true})
  assert.equal((await f.task('diagnose',{...input,check_service:true})).status,'blocked')
  assert.equal((await f.task('diagnose',input)).reason,'trace_unavailable')
  f.trace={route:null,socket_seen:true,service_errors:{collector:{dns:1}}}
  const reply=await f.task('diagnose',input)
  assert.deepEqual(reply.data.service_errors.collector,{dns:1})
  assert.deepEqual(f.effects,['install'])
})
