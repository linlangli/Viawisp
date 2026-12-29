import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { openClashWorkflow } from '../agent/openclash-setup.mjs'
import { history } from '../agent/openclash-history.mjs'
import { taskManager } from '../agent/tasks.mjs'

const ssh = { host: 'router.test', user: 'operator', port: 2222 }
const source = 'proxies:\n- name: private-node\n  password: private-key\n'
const fingerprint = createHash('sha256').update(source).digest('hex')
const report = {
  openclash: '0.46.0', core: 'v1.19.0', source_digest: fingerprint, source_modified: 1000,
  memory_kib: 1024000, available_kib: 100000, core_rss_kib: 50000, store_selected: true,
  flags: { enable: true, enable_udp_proxy: true, disable_udp_quic: false, ipv6_enable: null,
    router_self_proxy: false, enable_custom_clash_rules: null, auto_update: false, stream_auto_select: null },
  dns: 'fake-ip', tun: true, sniffer: null, mode: 'rule', source_nodes: 1, source_groups: 0, source_rules: 1,
  proxies_read: true, rules_read: true,
  runtime: { nodes: 1, aligned_nodes: 1, chained: 0, providers: 0, active_nodes: 1, udp_capable: 1,
    groups: [], rules: 1, matches: [], matches_total: 0 }
}
const subscription = { id: 'first', name: '家庭', paused: 0, pid: 'daily' }
const auth = { url: 'https://service.test', admin: true }
function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'viawisp-router-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}
function fixture(t) {
  const env = { home: sandbox(t), auth, rows: [subscription], health: { api: 2 }, report, fingerprint, requests: [] }
  env.flow = openClashWorkflow({ home: env.home,
    inspect: async () => {
      if (env.failure) throw new Error(env.failure)
      return env.report
    },
    run: async (command, {data}) => {
      const key = command.join(' ')
      env.requests.push(key)
      const results = { 'auth status': env.auth, doctor: env.health, 'subscription list': env.rows,
        'subscription probe': { digest: env.fingerprint, nodes: ['private-node'] } }
      assert.ok(Object.hasOwn(results, key))
      if (data) assert.equal(data.mode, 'list')
      return { structuredContent: { result: results[key] } }
    }
  })
  return env
}

test('read-only subscription diagnosis separates test download, file version, timer and runtime',async t=>{
  const env=fixture(t)
  const plan=await env.flow('plan',{ssh})
  const {connection_id}=await env.flow('save',{...plan.next.arguments,confirm:true})
  const now=Math.floor(Date.now()/1000)
  const updated_at=new Date((now-7200)*1000).toISOString()
  let live=report,publication=fingerprint,checked={download_digest:fingerprint}
  const task=taskManager({home:env.home,inspect:async()=>live,
    request:async goal=>{
      assert.equal(goal,'policy_plan')
      return {status:'absent',service:auth.url,subscription_id:subscription.id}
    },
    exchange:async (_ssh,[action])=>{assert.equal(action,'verify_download');return checked},
    run:async (cmd,{data})=>{
      const key=cmd.join(' ')
      const responses={'auth status':auth,doctor:{api:2,router_history:1},'subscription list':[{...subscription,updated_at}],
        'subscription probe':{digest:publication,nodes:['private-node']},
        'subscription router':{matched:true,digest:fingerprint,count:1,version:2},
        'subscription url first':{url:auth.url+'/subscriptions/'+'X'.repeat(43)+'.yaml'}}
      assert.ok(Object.hasOwn(responses,key),key)
      if(key==='subscription router')assert.equal(data.action,'match')
      return {structuredContent:{result:responses[key]}}
    }})
  const read=async state=>{
    const r=await task('diagnose',{connection_id,verify_subscription:true})
    assert.doesNotMatch(JSON.stringify(r),/private-node|\.yaml|download_digest|source_digest/)
    assert.equal(r.data?.sync?.state,state,JSON.stringify(r))
    return r
  }
  assert.equal((await read('current')).data.matches_source,true)
  for(const reason of ['download_failed','transformed']){
    checked={reason}
    assert.equal((await read(reason)).status,'blocked')
  }
  live={...report,runtime_modified:950,runtime:{...report.runtime,aligned_nodes:0}}
  await read('not_loaded')
  live.runtime_modified=1050
  await read('runtime_mismatch')
  live=report
  publication='b'.repeat(64)
  checked={download_digest:publication,enabled:true,scoped:true,minute:45,minutes:60,utc_offset:0,
    timer:{service_enabled:true,service_running:true,running:1,owner:true,tab_dir:true,pending:false,clock:now,since:now-10000}}
  const overdue=await read('overdue')
  assert.equal(overdue.data.matches_source,false)
  assert.ok(overdue.data.sync.next_refresh_at>now)
  checked.timer.pending=true
  assert.equal((await read('unknown')).data.sync.next_refresh_at,null)
})

test('live selections follow hidden groups to source positions and stop on cycles or broken snapshots', () => {
  const result = JSON.parse(execFileSync('ruby', ['-rjson', '-r./agent/openclash', '-e', `
    nodes = %w[private-A private-B].map { |n| {'type'=>'http','name'=>n,'server'=>'private.test','port'=>80} }
    original = {'proxies'=>nodes}
    edges = {'YouTube'=>'视频优选', '视频优选'=>'自动切换', '自动切换'=>'private-B', 'PS5'=>'private-A'}
    groups = edges.map { |name,child| {'name'=>name,'type'=>'select','proxies'=>[child]} }
    config = {'proxies'=>nodes.reverse.map(&:dup), 'proxy-groups'=>groups}
    live = edges.transform_values { |child| {'now'=>child,'all'=>[child]} }.merge('private-A'=>{},'private-B'=>{})
    read = -> {OpenClash.describe(config, live, [], original)['selections']}
    results = [read.call]
    groups[2]['proxies'] = ['视频优选']
    live['自动切换'] = {'now'=>'视频优选','all'=>['视频优选']}
    config['proxies'][1]['port'] = 81
    results << read.call
    groups.shift
    live['PS5']['now'] = 'REJECT'
    results << read.call
    groups.last['proxies'] = live['PS5']['all'] = ['REJECT']
    results << read.call
    puts JSON.generate(results)
  `], {encoding:'utf8'}))
  assert.deepEqual(result, [
    {youtube:{state:'node',source_index:2},ps5:{state:'node',source_index:1}},
    {youtube:{state:'unknown'},ps5:{state:'unknown'}},
    {youtube:{state:'missing'},ps5:{state:'unknown'}},
    {youtube:{state:'missing'},ps5:{state:'reject'}}
  ])
})

test('selection status resolves only the verified version and never sends live choices upstream', async t => {
  const env=fixture(t)
  const plan=await env.flow('plan',{ssh})
  const {connection_id}=await env.flow('save',{...plan.next.arguments,confirm:true})
  const selections={youtube:{state:'node',source_index:1},ps5:{state:'direct'}}
  const runtime={...report.runtime,checked_at:100,selections}
  let published=fingerprint, archived='KR04', match, names=true
  const task=taskManager({home:env.home,inspect:async()=>({...report,runtime}),run:async (cmd,{data})=>{
    const key=cmd.join(' ')
    const responses={'auth status':auth,doctor:{api:2,router_history:1,router_snapshot_names:names?1:undefined},
      'subscription list':[subscription],'subscription probe':{digest:published,nodes:['Fresh Node']}}
    if(key==='subscription router'){
      match=data
      assert.equal(data.action,'match')
      assert.doesNotMatch(JSON.stringify(data),/youtube|ps5|source_index|selections/)
      return {structuredContent:{result:{matched:true,digest:fingerprint,count:1,edition:true,
        ...(data.include_names && {nodes:[archived]})}}}
    }
    assert.ok(Object.hasOwn(responses,key))
    return {structuredContent:{result:responses[key]}}
  }})
  const read=(extra={})=>task('status',{view:'selection',connection_id,...extra})
  assert.equal((await read()).data.selections.youtube.name,'Fresh Node')
  assert.equal(match,undefined)
  published='f'.repeat(64)
  const old=await read()
  assert.equal(old.outcome,'selection')
  assert.equal(old.data.publication_current,false)
  assert.deepEqual(old.data.selections,{youtube:{...selections.youtube,name:'KR04'},ps5:{state:'direct'}})
  assert.equal(match.include_names,true)
  assert.doesNotMatch(JSON.stringify(old),/Fresh Node|private-|source_digest/)
  archived='https://private-node.test/key'
  assert.equal((await read()).data.selections.youtube.name,'名称已隐藏')
  assert.deepEqual((await read({include_names:false})).data.selections,selections)
  assert.equal(match.include_names,undefined)
  names=false
  assert.deepEqual((await read()).data.selections,selections)
  assert.equal((await read({router_id:'b'.repeat(32)})).status,'blocked')
  assert.equal((await read({hours:1})).status,'blocked')
})

test('native subscription timer is scoped, private, revision guarded and verified on reload and restore', async t => {
  const env=fixture(t)
  const link=await env.flow('plan',{ssh})
  await env.flow('save',link.next.arguments)
  const {connection_id}=(await env.flow('plan',{})).next.connections[0]
  const secret='x'.repeat(43)
  const url=auth.url+'/subscriptions/'+secret+'.yaml'
  const original={enabled:false,minutes:null,record:'missing',others:0,reason:null,
    stamp:'a'.repeat(64),watchdog:true,backup:null}
  let native={...original}, changes=0, mode='observing'
  const task=taskManager({home:env.home,wait:async()=>{},inspect:async()=>env.report,
    run:async parts=>{
      const table={'auth status':auth,doctor:env.health,'subscription list':[subscription],
        'subscription probe':{digest:fingerprint,nodes:['private']},'subscription url first':{url}}
      return {structuredContent:{result:table[parts.join(' ')]}}
    },
    request:async()=>({status:mode,service:auth.url,subscription_id:'first'}),
    exchange:async (target,[action,source,expected,stamp,backup,address])=>{
      assert.deepEqual(target,ssh)
      assert.equal(source,fingerprint)
      assert.equal(expected,createHash('sha256').update(url).digest('hex'))
      if(action==='plan') {assert.equal(address,undefined);return native}
      assert.equal(stamp,native.stamp)
      changes++
      if(action==='sync'){
        assert.equal(address,url)
        native={...native,stamp:'c'.repeat(64),enabled:true,minutes:60,backup,record:'matching'}
      }else if (action==='refresh' || action==='reschedule'){
        assert.equal(backup,native.backup)
        assert.equal(address,'')
        if (action==='refresh') native={...native,refresh_stage:'updated',timer:{...native.timer,tab_dir:true}}
        if (action==='reschedule') native={...native,minute:5}
      }else{
        assert.equal(action,'unsync')
        assert.equal(address,'')
        assert.equal(backup,native.backup)
        native=original
      }
      env.report={...report,flags:{...report.flags,auto_update:native.enabled&&!native.scoped}}
      return native
    }})
  const plan=goal=>task('plan',{goal,connection_id})
  const apply=p=>task('execute',{...p.next.arguments,confirm:true})
  const preview=await plan('sync')
  assert.equal(preview.status,'ready')
  assert.doesNotMatch(JSON.stringify(preview),/xxxx|private|aaaaaaa{20}/)
  mode='configured'
  assert.equal((await apply(preview)).reason,'policy')
  mode='observing'
  native={...original,stamp:'b'.repeat(64)}
  assert.equal((await apply(preview)).reason,'plan_changed')
  native={...original,reason:'other_subscriptions',others:1}
  assert.equal((await plan('sync')).reason,'other_subscriptions')
  native=original
  assert.equal(changes,0)
  const installed=await apply(preview)
  assert.equal(installed.outcome,'synced')
  assert.doesNotMatch(JSON.stringify(installed),/xxxx|stamp|private/)
  assert.equal((await plan('sync')).outcome,'current')
  assert.equal((await apply(await plan('unsync'))).outcome,'restored')
  assert.equal(changes,2)
  native={...original,scoped:true,global:false,minute:3,others:1,guard:0,
    timer:{tab_dir:false,owner:true,service_running:true,service_enabled:true,running:1,since:1}}
  const noDaemon=await apply(await plan('sync'))
  assert.equal(noDaemon.reason,'timer_inactive')
  assert.equal((await plan('sync')).reason,'timer_inactive')
  const manual=await apply(await plan('refresh'))
  assert.equal(manual.outcome,'synced')
  assert.equal(manual.data.global,false)
  assert.equal(manual.data.backup,noDaemon.data.backup)
  const scheduled=await apply(await plan('reschedule'))
  assert.equal(scheduled.outcome,'scheduled')
  assert.equal(scheduled.data.minute,5)
  assert.equal((await plan('sync')).outcome,'current')
  assert.equal((await apply(await plan('unsync'))).outcome,'restored')
})

test('setup blocks incomplete, stale or ambiguous evidence and never exposes raw errors', async t => {
  const env = fixture(t)
  const base = { ...env }
  for (const [patch, reason] of [
    [{ auth: {} }, 'service_required'], [{ auth: { ...auth, migration_pending: true } }, 'migration_pending'],
    [{ auth: { ...auth, admin: false } }, 'service_access'], [{ health: null }, 'service_unavailable'],
    [{ rows: [] }, 'no_subscriptions'], [{ rows: [{ ...subscription, paused: 1 }] }, 'subscription_inactive'],
    [{ rows: [{ ...subscription, pid: null }] }, 'subscription_unbound'],
    [{ failure: 'host_key_changed' }, 'host_key_changed'], [{ failure: 'unknown_host_key' }, 'unknown_host_key'],
    [{ failure: 'authentication_failed' }, 'authentication_failed'], [{ failure: 'private-error' }, 'ssh_or_command_failed'],
    [{ report: {error: 'runtime_changed'} }, 'runtime_changed'],
    [{ report: { ...report, rules_read: false } }, 'controller_unavailable'],
    [{ report: { ...report, source_digest: null } }, 'missing_digest'],
    [{ report: { ...report, runtime: { ...report.runtime, aligned_nodes: 0 } } }, 'runtime_unverified'],
    [{ report: { ...report, mode: 'global' } }, 'runtime_unverified'],
    [{ fingerprint: 'e'.repeat(64) }, 'version_mismatch']
  ]) {
    Object.assign(env, base, { failure: null }, patch)
    const result = await env.flow('plan', { ssh })
    assert.equal(result.reason, reason)
    assert.equal(result.next.kind, reason === 'service_required' ? 'ask' : 'stop')
    assert.doesNotMatch(JSON.stringify(result), /private-|revision/)
    assert.equal(existsSync(join(env.home, '.config')), false)
  }
})

test('approval is scoped to host, service, subscription and checked publication', async t => {
  const env = fixture(t)
  const plan = await env.flow('plan', { ssh })
  const save = { ...plan.next.arguments, confirm: true }
  const second = fixture(t)
  assert.equal((await second.flow('save', save)).reason, 'plan_changed')
  assert.equal((await env.flow('save', { ...save, ssh: {host:'other.test'} })).reason, 'plan_changed')
  env.rows = [{...subscription, id:'different'}]
  assert.equal((await env.flow('save', save)).reason, 'plan_changed')
  env.rows = [subscription]
  env.auth = { ...auth, url: 'https://different.test' }
  assert.equal((await env.flow('save', save)).reason, 'plan_changed')
  env.auth = auth
  env.fingerprint = 'b'.repeat(64)
  assert.equal((await env.flow('save', save)).reason, 'version_mismatch')
  env.report = { ...report, source_digest: env.fingerprint }
  assert.equal((await env.flow('save', save)).reason, 'plan_changed')
  assert.equal(existsSync(join(env.home, '.config')), false)
  env.fingerprint = fingerprint
  env.report = report
  const { connection_id } = await env.flow('save', save)
  env.rows = [subscription, { ...subscription, id: 'second' }]
  assert.equal((await env.flow('plan', { ssh, subscription_id: 'second' })).reason, 'association_conflict')
  assert.equal((await env.flow('plan', { connection_id, ssh })).reason, 'ambiguous_target')
  env.auth = { ...auth, url: 'https://different.test' }
  assert.deepEqual((await env.flow('plan', {})).next.connections, [])
  assert.equal((await env.flow('forget', { connection_id, confirm: true })).reason, 'unknown_connection')
})

test('fresh Agent can onboard from next.arguments alone, recheck after restart, and forget only its local record', async t => {
  const home = sandbox(t)
  const state = join(home, '.config/viawisp')
  const token = 'b'.repeat(43)
  const key = 'a'.repeat(43)
  const router_id = 'd'.repeat(32)
  const api = createServer((req, res) => {
    if (req.method === 'DELETE') {
      assert.equal(req.headers.authorization, 'Bearer ' + key)
      assert.equal(req.url, '/api/v2/routers/' + router_id)
      return res.end(JSON.stringify({router_id,state:'revoked'}))
    }
    assert.equal(req.method, 'GET')
    if (req.url === '/subscriptions/' + token + '.yaml') {
      assert.equal(req.headers.authorization, undefined)
      return res.end(source)
    }
    assert.equal(req.headers.authorization, 'Bearer ' + key)
    const routes = { '/api/v2/health': {api:2,router_metrics:1}, '/api/v2/sources': [],
      '/api/v2/routers': [{router_id,subscription_id:'second',state:'waiting',last_sample:null,
        rss_kib:null,available_kib:null,snapshots:null,delay_nodes:0,secret:'private-data'}],
      ['/api/v2/routers/'+router_id+'/analysis?hours=24&limit=5']: {status:'missing',groups:[],activity:[],raw:'private-data'},
      '/api/v2/subscriptions': [subscription, { ...subscription, id:'second' }],
      '/api/v2/subscriptions/second': { token } }
    assert.ok(Object.hasOwn(routes, req.url))
    res.end(JSON.stringify(routes[req.url]))
  })
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  writeFileSync(join(home, 'router.json'), JSON.stringify({ ...report, secret:'private-secret' }))
  writeFileSync(join(home, 'ssh'), '#!/bin/sh\nfor cmd do :; done\n[ "$cmd" = "ruby -" ] || exit 1\ncat >/dev/null\ncat "$HOME/router.json"\n', { mode:0o700 })
  async function start() {
    const client = new Client({name:'fixture', version:'1'})
    await client.connect(new StdioClientTransport({
      command: fileURLToPath(new URL('../bin/viawisp', import.meta.url)), args:['mcp','--full'], stderr:'ignore',
      env:{ HOME:home, PATH:home + ':' + process.env.PATH, RUBYOPT:'-r./test/keychain_stub' }
    }))
    t.after(() => client.close())
    return client
  }
  let client = await start()
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments:args })
    assert.doesNotMatch(JSON.stringify(r), /private-|bbbbbbbb|aaaaaaaa/)
    return r.structuredContent?.result ?? { invalid: r.isError }
  }
  // Feed the router script's real summary through MCP. A missing API flag
  // must remain distinguishable from a core reporting hidden=false.
  const groups = JSON.parse(execFileSync('ruby', ['-rjson', '-r./agent/openclash', '-e', `
    groups = %w[YouTube 视频优选 游戏优选 private-group].map do |name|
      {'name'=>name, 'type'=>'fallback', 'hidden'=>name.end_with?('优选'), 'proxies'=>['DIRECT']}
    end
    live = {'YouTube'=>{'now'=>'视频优选','hidden'=>false}, '视频优选'=>{'hidden'=>true}}
    puts JSON.generate(OpenClash.describe({'proxy-groups'=>groups}, live, [], {})['groups'])
  `], {encoding:'utf8'}))
  writeFileSync(join(home, 'router.json'), JSON.stringify({...report, runtime:{...report.runtime,groups}}))
  const diagnostic = await call('viawisp_diagnose', {ssh})
  assert.deepEqual(diagnostic.data.report.runtime.groups.map(g=>[g.name,g.config_hidden,g.hidden,g.now]), [
    ['YouTube',false,false,'视频优选'], ['视频优选',true,true,null],
    ['游戏优选',true,null,null], ['group_4',false,null,null]
  ])
  writeFileSync(join(home, 'router.json'), JSON.stringify({...report, secret:'private-secret'}))
  assert.equal((await call('openclash_plan')).reason, 'service_required')
  mkdirSync(state, {recursive:true})
  writeFileSync(join(state, 'subscription-server.json'), JSON.stringify({ key, url:'http://127.0.0.1:' + api.address().port }))
  assert.equal((await call('openclash_plan')).reason, 'migration_pending')
  assert.equal((await call('auth_migrate')).admin, true)
  assert.equal((await call('openclash_router_status')).routers[0].state,'waiting')
  assert.equal((await call('openclash_router_rank',{router_id})).status,'missing')
  assert.equal((await call('openclash_router_revoke',{router_id})).invalid,true)
  assert.equal((await call('openclash_router_revoke',{router_id,confirm:true})).status,'revoked')
  assert.equal((await call('openclash_router_apply',{action:'install',confirm:true})).invalid,true)
  const router = await call('openclash_plan', {subscription_name:'家庭'})
  assert.equal(router.reason, 'router_required')
  for (const extra of [{ password:'dummy' }, { command:'test' }, {sudo:true}, { host:'-oForwardAgent=yes' }]) {
    assert.equal((await call('openclash_plan', {ssh:{...ssh,...extra}})).invalid, true)
  }
  const choice = await call(router.next.tool, {...router.next.arguments, ssh})
  assert.equal(choice.reason, 'choose_subscription')
  assert.equal(choice.next.choices.length, 2)
  const plan = await call(choice.next.tool, {...choice.next.arguments, subscription_id:choice.next.choices[1].id})
  assert.equal(plan.status, 'ready')
  assert.equal(plan.next.kind, 'confirm')
  assert.equal(plan.facts.viawisp_auto_routing_supported, false)
  assert.equal(existsSync(join(state, 'openclash')), false)
  assert.equal((await call(plan.next.tool, plan.next.arguments)).invalid, true)
  await client.close()
  client = await start()
  const saved = await call(plan.next.tool, {...plan.next.arguments, confirm:true})
  assert.equal(saved.status, 'saved')
  const record = join(state, 'openclash', saved.connection_id + '.json')
  assert.equal(statSync(record).mode & 0o777, 0o600)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(record))).sort(), ['service','ssh','subscription_id','version'])
  const { connections } = (await call('openclash_plan')).next
  assert.deepEqual(connections, [{connection_id:saved.connection_id, ssh, subscription_id:'second'}])
  const which = { connection_id:saved.connection_id }
  assert.equal((await call('openclash_plan', which)).status, 'verified')
  assert.equal((await call(plan.next.tool, {...plan.next.arguments, confirm:true})).status, 'verified')
  const stamp = Math.floor(Date.now()/1000)
  const mock = { ...report, observation:{ started:stamp-1,finished:stamp,network:'3'.repeat(16),runtime:'4'.repeat(64),
    arch:'arm64', cores:4, state:'ok', snapshots:2, incomplete:false, points:[],
    traffic:[['5'.repeat(16),'youtube','tcp',1,'RuleSet',2,3000,10]], raw:'private-address' } }
  writeFileSync(join(home, 'router.json'), JSON.stringify(mock))
  const caps = await call('openclash_capabilities', {...which,intent:'run'})
  assert.equal(caps.status, 'ready')
  assert.equal(caps.placement, 'one_shot')
  assert.equal(caps.next.arguments.action, 'run')
  assert.equal(existsSync(join(state,'collectors')),false)
  assert.equal((await call(caps.next.tool, caps.next.arguments)).invalid, true)
  const single = await call(caps.next.tool, {...caps.next.arguments,confirm:true})
  assert.equal(single.status, 'collected')
  assert.equal(single.activity.topics.youtube.download_bytes,3000)
  const status = await call('openclash_status', which)
  assert.equal(status.collectors[0].configured, false)
  assert.equal(status.collectors[0].activity.snapshots,2)
  assert.equal((await call('openclash_rank', which)).status,'insufficient')
  assert.equal((await call('openclash_rank', {...which,hours:169})).invalid,true)
  // Simulate the user service independently from MCP, with no real service registration.
  const log = history(home,saved.connection_id)
  log.enable({generation:'3'.repeat(32),since:stamp,backend:'systemd'})
  log.result('waiting')
  assert.equal((await call('openclash_forget',{...which,confirm:true})).reason,'collector_enabled')
  const worker = spawn(process.execPath, ['agent/openclash-worker.mjs', saved.connection_id], {
    env:{ HOME:home, PATH:home + ':' + process.env.PATH, RUBYOPT:'-r./test/keychain_stub' }, stdio:'ignore'
  })
  const closed = once(worker,'close')
  try {
    for (let n=0; n<120 && log.last().reason==='waiting' && worker.exitCode===null; n++) await sleep(100)
    assert.equal(log.last().reason,null)
  } finally {
    worker.kill('SIGTERM')
    await closed
    log.disable()
  }
  assert.equal(worker.exitCode,0)
  assert.equal((await call('openclash_forget', which)).invalid, true)
  assert.equal((await call('openclash_forget', {...which,confirm:true})).status, 'forgotten')
  assert.equal(existsSync(record), false)
  assert.equal(existsSync(join(state, 'subscription-server.json')), true)
})
