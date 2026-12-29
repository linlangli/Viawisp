import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { bundle, serverDigest } from '../agent/servers.mjs'

test('OpenClash uses only recent same-target samples and redacts router identities', () => {
  const script = fileURLToPath(new URL('../agent/openclash.rb', import.meta.url))
  const stdout = execFileSync('ruby', ['-rjson', '-r', script, '-e', `
    def Time.now
      Time.utc(2026, 1, 1, 0, 0, 0)
    end
    names = %w[private-a private-b private-c private-d private-e]
    url = 'private-url'
    config = {'proxies' => names.map { |n| {'name' => n, 'server' => 'private-server', 'port' => 443, 'type' => 'ss'} },
              'proxy-groups' => [{'name' => 'private-group', 'type' => 'url-test', 'proxies' => names}]}
    source = {'proxies' => config['proxies'].reverse}
    proxies = {'private-group' => {'all' => names, 'now' => names[1], 'testUrl' => url}}
    [[10, 15, 6], [4, 7, 0], [9, 7, 8, 5], [0, 0, 0], [1, 1, 1]].each_with_index do |values, i|
      history = values.map.with_index do |d, j|
        {'time' => (i == 4 ? '2025-12-31T23:45:00Z' : "2026-01-01T07:59:0#{j}.021+08:00"), 'delay' => d}
      end
      proxies[names[i]] = {'udp' => true, 'extra' => {url => {'history' => history}, 'private-other' => {'history' => []}}}
    end
    rules = [{'type' => 'RuleSet', 'payload' => 'youtube_domain', 'proxy' => 'private-group'},
             {'type' => 'SrcIPCIDR', 'payload' => 'private-ip', 'proxy' => 'DIRECT'}]
    report = [OpenClash.describe(config, proxies, rules, source), OpenClash.describe(config, nil, nil, source)]
    proxies['private-group']['now'] = names.first
    YAML.safe_load(YAML.dump(OpenClash.describe(config, proxies, rules, source)))
    puts JSON.generate(report)
  `], {encoding:'utf8'})
  assert.doesNotMatch(stdout, /private-/)
  const [live, offline] = JSON.parse(stdout)
  assert.equal(live.matches[0].target, 'group_1')
  assert.equal(live.matches[1].provider, null)
  assert.equal(live.matches[1].topic, 'source')
  const delays = live.groups[0].url_test
  assert.equal(delays.observed, 4)
  assert.equal(delays.qualified, 2)
  assert.deepEqual(delays.best.map(r => [r.source_index, r.median_ms]), [[3, 7.5], [5, 10]])
  assert.equal(delays.current.latest_ms, null)
  assert.equal(delays.current.success, 2)
  assert.equal(delays.lowest_latest.latest_ms, 5)
  assert.equal(delays.lowest_latest.max_ms, 9)
  assert.equal(delays.target, 'other')
  assert.equal(offline.rules, null)
  assert.equal(offline.udp_capable, null)
  assert.equal(offline.groups[0].url_test, null)
})

test('server fingerprint tracks runtime changes independently of local setup and npm version', () => {
  const files = bundle()
  assert.equal(files['agent/openclash.rb'], undefined)
  assert.equal(files['agent/openclash-observe.rb'], undefined)
  assert.equal(files['agent/openclash-trace.rb'], undefined)
  const digest = serverDigest(files)
  assert.equal(JSON.parse(files['package.json']).serverDigest, digest)
  assert.equal(serverDigest(Object.fromEntries(Object.entries(files).reverse())), digest)
  for (const path of ['lib/setup.rb', 'lib/menu.rb', 'package.json']) {
    assert.equal(serverDigest({ ...files, [path]: 'changed' }), digest)
  }
  for (const path of ['server/control.py', 'lib/engine.rb', 'server/measurements.py', 'server/device_metrics.py', 'server/router_metrics.py', 'server/router_diagnostics.py', 'server/router_scenes.py', 'server/home_priority.py', 'server/scene_priority.py', 'server/video_cost.py',
    'router/catalog.json', 'lib/core/extensions.rb', 'server/extensions.py', 'lib/core/probe_pipeline.rb', 'lib/core/metrics.rb', 'lib/capabilities/builtins.rb',
    'server/presets.py', 'server/presets.json', 'server/diagnosis.json', 'server/build_diagnostics.py',
    'server/build_diagnostics.json', 'server/admissions.py', 'server/subscription_health.py', 'lib/core/source_report.rb',
    'lib/core/candidate_validation.rb', 'templates/base.yaml', 'server/compose/Dockerfile']) {
    assert.ok(files[path])
    assert.notEqual(serverDigest({ ...files, [path]: 'changed' }), digest)
  }
})

const cli = fileURLToPath(new URL('../bin/viawisp', import.meta.url))
const skillTool = fileURLToPath(new URL('../agent/skill.mjs', import.meta.url))
function sandbox(t) {
  const HOME = mkdtempSync(join(tmpdir(), 'pilot agent '))
  t.after(() => rmSync(HOME, { recursive: true, force: true }))
  return { HOME, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: join(HOME, '.claude') }
}

test('repeated install and conflict protection', t => {
  const env = sandbox(t)
  const skill = action => execFileSync('node', [skillTool, action, 'all'], { env, stdio: 'pipe' })
  const dest = join(env.HOME, '.agents/skills/viawisp')
  mkdirSync(env.CLAUDE_CONFIG_DIR)
  skill('install')
  assert.ok(existsSync(join(dest, 'SKILL.md')))
  assert.ok(existsSync(join(dest, 'references/openclash.md')))
  assert.ok(existsSync(join(dest, 'references/router.md')))
  assert.ok(existsSync(join(dest, 'references/tasks.md')))
  for(const file of ['intents.md','legacy.md','guides.md']){
    assert.ok(existsSync(join(dest,'references',file)))
    assert.ok(existsSync(join(env.CLAUDE_CONFIG_DIR,'skills/viawisp/references',file)))
  }
  assert.ok(existsSync(join(dest, 'references/routing.md')))
  assert.ok(existsSync(join(dest, 'references/collector.md')))
  assert.ok(existsSync(join(env.CLAUDE_CONFIG_DIR, 'skills/viawisp/SKILL.md')))
  assert.ok(existsSync(join(env.CLAUDE_CONFIG_DIR, 'skills/viawisp/references/openclash.md')))
  assert.ok(existsSync(join(env.CLAUDE_CONFIG_DIR, 'skills/viawisp/references/collector.md')))
  assert.ok(existsSync(join(env.CLAUDE_CONFIG_DIR, 'skills/viawisp/references/tasks.md')))
  skill('install')
  skill('remove')
  writeFileSync(dest, 'private')
  for (const action of ['install', 'remove']) assert.throws(() => skill(action))
  assert.equal(readFileSync(dest, 'utf8'), 'private')
})

test('stdio MCP → bundled CLI → loopback management API', async t => {
  const env = sandbox(t)
  env.RUBYOPT = '-r./test/keychain_stub'
  const key = 'a'.repeat(43)
  const token = 'b'.repeat(43)
  const publication = 'proxies:\n  - name: 示例\n    password: private-value\n' +
    'proxy-groups:\n- name: Proxies\n- name: 家庭测速\n  hidden: true\n- name: 自定义\n  hidden: false\n' +
    '- {name: YouTube, type: fallback, proxies: [示例]}\n- {name: PS5, type: select, proxies: [DIRECT, 示例]}\n'
  let migrating = true
  const calls = []
  const api = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/subscriptions/' + token + '.yaml') {
      assert.equal(req.headers.authorization, undefined)
      return res.end(publication)
    }
    assert.equal(req.headers.authorization, 'Bearer ' + key)
    if (migrating) {
      if (req.url === '/api/v2/health') return res.end('{"api":2}')
      assert.equal(req.url, '/api/v2/sources')
      migrating = false
      return res.end('[]')
    }
    calls.push([req.method, req.url, body && JSON.parse(body), req.headers['idempotency-key']])
    const receipt = 'e'.repeat(32)
    const failed = {receipt, action:'subscription.refresh', job:'abc', state:'failed'}
    if (req.url === '/api/v2/tasks/receipts') return res.end(JSON.stringify([failed]))
    if (req.url === '/api/v2/tasks/receipts/' + receipt) return res.end(JSON.stringify({
      ...failed, error:'build_failed', diagnostic:{code:'source_format', source_index:1, message:'private-value'}
    }))
    if (req.url === '/api/v2/subscriptions' && req.method === 'GET') {
      return res.end(JSON.stringify([{ id: 's', pid: 'p', paused: 0 }]))
    }
    if (req.url === '/api/v2/subscriptions/s' && req.method === 'GET') return res.end(JSON.stringify({token}))
    if(req.url==='/api/v2/extensions') return res.writeHead(404).end('{"detail":"not_found"}')
    if(req.url==='/api/v2/capabilities') return res.end('[{"id":"network"}]')
    if (req.url.endsWith('/missing')) res.writeHead(404)
    res.end(JSON.stringify(req.url.endsWith('/missing') ? { detail: 'not_found', key } : { job: 'abc' }))
  })
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StdioClientTransport({ command: cli, args: ['mcp', '--full'], env, stderr: 'ignore' }))
  t.after(() => client.close())
  const call = (name, args = {}) => client.callTool({ name, arguments: args })
  const { tools } = await client.listTools()
  const exportTool = tools.find(tool => tool.name === 'subscription_export')
  assert.deepEqual(exportTool.inputSchema.required, ['id'])
  for (const name of ['server_inspect','server_deploy','server_migrate','server_connect','server_upgrade','server_backup','server_restore']) {
    assert.ok(tools.some(tool => tool.name === name))
  }
  for (const args of [{ssh:{host:'-oProxyCommand=x'},domain:'a.test',confirm:true},
    {ssh:{host:'host'},domain:'a.test;echo',confirm:true}, {ssh:{host:'host'},domain:'a.test'}]) {
    assert.equal((await call('server_deploy', args)).isError, true)
  }
  assert.equal((await call('subscription_remove', {id:'s'})).isError, true)
  assert.equal((await call('auth_status')).structuredContent.result.admin, false)
  assert.equal((await call('doctor')).isError, true)
  const dir = join(env.HOME, '.config/viawisp')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'subscription-server.json'), JSON.stringify({ key, url: 'http://127.0.0.1:' + api.address().port }))
  const profile = { id: 'p', name: '测试', sources: ['a'], ranking: { countries: ['JP'] } }
  const source = { id: 'a', name: '机场', url: 'https://example.org/secret' }
  for (const [tool, args, method, path, data = '', request] of [
    ['doctor', {}, 'GET', 'health'],
    ['subscription_device', {id:'s', action:'list'}, 'GET', 'subscriptions/s/devices'],
    ['subscription_device', {id:'s', action:'ranking', device:'phone', network:'wifi'}, 'GET', 'subscriptions/s/devices/phone/wifi'],
    ['source_apply', source, 'PUT', 'sources/a', source],
    ['profile_validate', { profile }, 'POST', 'profiles/validate', profile],
    ['profile_apply', { profile }, 'PUT', 'profiles/p', profile],
    ['profile_preview', { id: 'p' }, 'POST', 'profiles/p/preview'],
    ['subscription_create', { name: '--help', profile: 'p', request_id: 'retry' }, 'POST', 'subscriptions', { name: '--help', profile: 'p' }, 'retry'],
    ['subscription_bind', { id: 's', profile: 'p' }, 'PUT', 'subscriptions/s/binding', { profile: 'p' }],
    ['subscription_unbind', { id: 's' }, 'DELETE', 'subscriptions/s/binding'],
    ['subscription_edit', { id: 's', paused: false }, 'PATCH', 'subscriptions/s', { paused: false }],
    ['subscription_remove', { id: 's', confirm: true }, 'DELETE', 'subscriptions/s'],
    ['profile_remove', { id: 'p', confirm: true }, 'DELETE', 'profiles/p'],
    ['source_remove', { id: 'unused' }, 'DELETE', 'sources/unused'],
    ['source_list', {}, 'GET', 'sources'],
    ['profile_list', {}, 'GET', 'profiles'],
    ['profile_get', { id: 'p' }, 'GET', 'profiles/p'],
    ['history_list', { id: 's' }, 'GET', 'subscriptions/s/versions'],
    ['job_status', { id: 'abc' }, 'GET', 'jobs/abc'],
    ['rollback', { id: 's', version: 2 }, 'POST', 'subscriptions/s/rollback', { version: 2 }]
  ]) {
    const response = await call(tool, args)
    assert.equal(response.isError, false, tool + JSON.stringify(response))
    assert.deepEqual(response.structuredContent, { result: { job: 'abc' } })
    assert.deepEqual(calls.pop(), [method, '/api/v2/' + path, data, request])
  }
  assert.deepEqual((await call('capability_list',{origin:'server'})).structuredContent.result,[{id:'network'}])
  assert.equal(calls.pop()[1],'/api/v2/capabilities')
  assert.equal(calls.pop()[1],'/api/v2/extensions')
  const youtube = (await call('capability_scene', {id:'youtube'})).structuredContent.result
  assert.deepEqual(youtube.requires, ['playback'])
  assert.equal(youtube.capabilities.find(c => c.id === 'playback').types['playback.quality_pct'], 'number')
  assert.ok(!youtube.capabilities.some(c => c.id === 'youtube'))
  assert.equal((await call('capability_scene', {id:'unknown'})).isError, true)
  const catalog = (await call('capability_list')).structuredContent.result
  assert.ok(catalog.some(entry => entry.id === 'chatgpt' && entry.on_demand))
  const description = (await call('capability_describe', {id: 'download'})).structuredContent.result
  assert.deepEqual(description.origins, ['device'])
  assert.equal(description.types['download.mbps'], 'number')
  assert.equal((await call('capability_describe', {id: 'unknown'})).isError, true)
  const status = (await call('auth_status')).structuredContent.result
  assert.ok(status.admin && !status.operator && !status.migration_pending)
  assert.ok(!JSON.stringify(status).includes(key))
  assert.ok(!JSON.parse(readFileSync(join(dir, 'subscription-server.json'))).key)
  const update = await call('subscription_update', { id: 's', request_id: 'again' })
  assert.equal(update.isError, false)
  assert.deepEqual(calls.splice(0), [
    ['GET', '/api/v2/subscriptions', '', undefined],
    ['POST', '/api/v2/subscriptions/s/refresh', '', 'again']
  ])
  for (const args of [{ id: '../x' }, { id: 'a', extra: true }]) {
    assert.equal((await call('profile_get', args)).isError, true)
  }
  assert.equal(calls.length, 0)
  const listed = await call('subscription_probe', {id:'s', mode:'list'})
  assert.deepEqual(listed.structuredContent.result, { nodes: ['示例'], digest: createHash('sha256').update(publication).digest('hex'),
    visible_groups: ['Proxies', '自定义', 'YouTube', 'PS5'], hidden_group_count: 1, service_groups:{
      youtube:{type:'fallback',members:1,nodes_only:true,direct:false,first_index:1,node_indices:[1]},
      ps5:{type:'select',members:2,nodes_only:false,direct:true,first_index:null}
    } })
  assert.doesNotMatch(JSON.stringify(listed), /private-value|bbbbbbbb/)
  const failure = await call('profile_get', { id: 'missing' })
  assert.equal(failure.isError, true)
  assert.match(failure.content[0].text, /not_found/)
  assert.ok(!JSON.stringify(failure).includes(key))

  const workflow = new Client({name:'receipt-check', version:'1'})
  await workflow.connect(new StdioClientTransport({command:cli,args:['mcp'],env,stderr:'ignore'}))
  t.after(()=>workflow.close())
  const statusOf = async args => (await workflow.callTool({name:'viawisp_status',arguments:args})).structuredContent.result
  const recent = await statusOf({intent:'receipts'})
  assert.equal(recent.status,'succeeded')
  const checked = await statusOf({intent:'receipt',input:{id:recent.data.receipts[0].receipt}})
  assert.equal(checked.status,'failed')
  assert.equal(checked.data.diagnostic.code,'source_format')
  assert.doesNotMatch(JSON.stringify(checked),/private-value/)
})

test('public entry point cannot dispatch legacy management or deployment', t => {
  const env = { ...sandbox(t), PILOT_MENU: 'advanced' }
  for (const args of [['advanced'], ['setup', '--server', 'https://example.org'],
    ['subscription', 'update'], ['deploy'], ['auth', 'login'], ['sync']]) {
    assert.throws(() => execFileSync(cli, args, { env, stdio: 'pipe' }), { status: 2 })
  }
  assert.match(execFileSync(cli, ['--help'], { env }).toString(), /Viawisp/)
})

test('npm setup forwards only supported installer options to the wizard', t => {
  const env = sandbox(t)
  env.PATH = env.HOME + ':' + env.PATH
  writeFileSync(join(env.HOME, 'ruby'), `#!/usr/bin/env node
const { VIAWISP_SETUP_SSH: ssh, VIAWISP_SETUP_LOCAL: local, VIAWISP_SETUP_ASK: ask } = process.env
console.log(JSON.stringify({ args: process.argv.slice(3), ssh, local, ask }))
`, { mode: 0o700 })
  const run = (...args) => JSON.parse(execFileSync(cli, ['setup', ...args], { env, stdio: 'pipe' }))
  assert.deepEqual(run('--ssh', 'user@host'), { args: ['setup'], ssh: 'user@host' })
  assert.deepEqual(run('--local-only'), { args: ['setup'], local: '1' })
  assert.deepEqual(run('--ask'), { args: ['setup'], ask: '1' })
  assert.throws(() => run('--ssh'), { status: 2 })
  assert.throws(() => run('--ssh', '--ask'), { status: 2 })
  assert.throws(() => run('--local-only', '--ask'), { status: 2 })
})

test('MCP uses a fixed SSH operation, bundles only server files and redacts errors', async t => {
  const env = sandbox(t)
  env.PATH = env.HOME + ':' + env.PATH
  writeFileSync(join(env.HOME, 'ssh'), `#!/usr/bin/env node
    const args = process.argv.slice(2)
    const command = args.at(-1)
    if (!args.includes('-oStrictHostKeyChecking=yes') || args.at(-2) !== 'example') process.exit(2)
    if (command.endsWith(' inspect sub.example.org ')) {
      console.log(JSON.stringify({ domain:'sub.example.org', managed:false, blockers:[], resume:false, action:'deploy', snapshots:[] }))
    } else if (command.endsWith(" inspect sub.example.org '' external")) {
      console.log(JSON.stringify({ domain:'sub.example.org', managed:false, blockers:[], resume:false,
        action:'migrate', proxy:'external', legacy:{subscriptions:1, bindings:1, profiles:1, sources:2, versions:4}, snapshots:[] }))
    } else if (command.endsWith(' migrate sub.example.org ')) {
      const files = JSON.parse(require('node:fs').readFileSync(0))
      if (!files['server/compose/external.yaml']) process.exit(2)
      console.log(JSON.stringify({ installed:true, legacy:{subscriptions:1, bindings:1, profiles:1, sources:2, versions:4} }))
    } else if (command.endsWith(' deploy sub.example.org ')) {
      const files = JSON.parse(require('node:fs').readFileSync(0))
      if (!files['server/compose/Dockerfile'] || !files['server/web.py'] ||
          Object.keys(files).some(name => name.includes('env') || name.startsWith('agent/'))) process.exit(2)
      console.log(JSON.stringify({installed:true, backup:null}))
    } else {
      console.error('sensitive-error')
      console.log('sensitive-output')
      process.exit(2)
    }`, { mode: 0o700 })
  const client = new Client({ name: 'fixture', version: '1' })
  await client.connect(new StdioClientTransport({ command: cli, args: ['mcp', '--full'], env, stderr: 'ignore' }))
  t.after(() => client.close())
  const target = { ssh: { host: 'example' }, domain: 'sub.example.org' }
  const call = (name, fields = {}) => client.callTool({ name, arguments: { ...target, ...fields } })
  assert.equal((await call('server_inspect')).structuredContent.result.action, 'deploy')
  assert.equal((await call('server_deploy', { confirm: true })).structuredContent.result.installed, true)
  const plan = (await call('server_inspect', {proxy:'external'})).structuredContent.result
  assert.equal(plan.action, 'migrate')
  assert.equal(plan.proxy, 'external')
  assert.equal((await call('server_migrate')).isError, true)
  assert.deepEqual((await call('server_migrate', {confirm:true})).structuredContent.result.legacy, plan.legacy)
  const error = await call('server_connect', { confirm: true })
  assert.equal(error.isError, true)
  assert.doesNotMatch(JSON.stringify(error), /sensitive/)
})

test('full local MCP manages instance access without disclosing the bearer', async t => {
  const env = sandbox(t)
  env.RUBYOPT = '-r./test/remote_access_stub'
  const dir = join(env.HOME, '.config/viawisp')
  mkdirSync(dir, { recursive: true })
  const settings = join(dir, 'subscription-server.json')
  const url = 'https://service.test'
  const endpoint = url + '/api/v2/mcp'
  const access = join(env.HOME, 'access')
  const clipboard = join(env.HOME, 'clipboard')
  const unavailable = join(env.HOME, 'no-clipboard')
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StdioClientTransport({ command: cli, args: ['mcp', '--full'], env, stderr: 'ignore' }))
  t.after(() => client.close())
  const status = () => client.callTool({ name: 'server_remote_mcp_status', arguments: {} })
  const change = (action, extra = {}) => client.callTool({
    name: 'server_remote_mcp_configure', arguments: { endpoint, action, confirm: true, ...extra }
  })
  writeFileSync(settings, JSON.stringify({ url: 'http://127.0.0.1' }))
  assert.match((await status()).structuredContent.result.error, /HTTPS/)
  writeFileSync(settings, JSON.stringify({ url }))
  assert.deepEqual((await status()).structuredContent.result, { endpoint, enabled: false })
  for (const args of [{ confirm: false }, { endpoint: 'https://other.test/api/v2/mcp' }, { token: 'fake' }]) {
    assert.equal((await change('enable', args)).isError, true)
  }
  assert.equal((await change('rotate')).isError, true)
  assert.ok(!existsSync(clipboard))
  writeFileSync(unavailable, '')
  assert.equal((await change('enable')).isError, true)
  assert.ok(!existsSync(access))
  rmSync(unavailable)
  let previous = ''
  for (const action of ['enable', 'rotate']) {
    const reply = await change(action)
    assert.deepEqual(reply.structuredContent.result, { endpoint, enabled: true, copied: true, action })
    const secret = readFileSync(clipboard, 'utf8')
    assert.ok(secret.length === 43 && secret !== previous)
    previous = secret
    const digest = createHash('sha256').update(secret).digest('hex')
    assert.ok(readFileSync(access, 'utf8') === digest)
    assert.ok(![secret, digest, 'a'.repeat(43)].some(value => JSON.stringify(reply).includes(value)))
    assert.equal((await change('enable')).isError, true)
    assert.ok(readFileSync(clipboard, 'utf8') === secret)
  }
  writeFileSync(unavailable, '')
  assert.deepEqual((await change('revoke')).structuredContent.result,
    { endpoint, enabled: false, copied: false, action: 'revoke' })
  assert.deepEqual((await status()).structuredContent.result, { endpoint, enabled: false })
  rmSync(unavailable)
  const plan = (await client.callTool({ name: 'viawisp_plan', arguments: {
    goal: 'manage', task: { action: 'client.enable', id: 'phone' }
  } })).structuredContent.result
  assert.equal(plan.status, 'ready')
  assert.equal(plan.data.preview.role, 'read')
  const result = await client.callTool({name: 'viawisp_execute', arguments: {...plan.next.arguments, confirm: true}})
  assert.equal(result.structuredContent.result.status, 'done')
  assert.equal(result.structuredContent.result.data.copied, true)
  assert.ok(!JSON.stringify(result).includes(readFileSync(clipboard, 'utf8')))
})

test('service comparison pins a live proxy, alternates paths and omits identities',()=>{
  const script=fileURLToPath(new URL('../agent/openclash.rb', import.meta.url))
  const output=execFileSync('ruby',['-rjson','-r',script,'-e',`
    def OpenClash.controller(config, endpoint, limit, timeout)
      expected = ['DIRECT','%61%26%62','%61%26%62','DIRECT'][config['calls']]
      raise unless endpoint == "proxies/#{expected}/delay?timeout=6000&url=encoded"
      config['calls'] += 1
      [{'delay'=>100},{'controller_status'=>504},{'controller_status'=>503},{'delay'=>120}][config['calls']-1]
    end
    node={'type'=>'ss','server'=>'private','port'=>443,'name'=>'a&b'}
    config={'calls'=>0,'proxies'=>[node],'proxy-groups'=>[{'name'=>'Final','type'=>'select','proxies'=>['a&b']}]}
    live={'Final'=>{'now'=>'a&b','all'=>['a&b']},'DIRECT'=>{'type'=>'Direct'},'a&b'=>{}}
    result=OpenClash.compare_paths(config,config,live,'encoded')
    live['Final']['now']='DIRECT'
    raise if OpenClash.compare_paths(config,config,live,'encoded')
    puts JSON.generate(result)
  `],{encoding:'utf8'})
  assert.deepEqual(JSON.parse(output),{group:'Final',source_index:1,direct_ms:[100,120],proxy_ms:[null,null],direct_controller:[200,200],proxy_controller:[504,503]})
})

test('collector trace only matches owned sockets and exports bounded service error classes',()=>{
  const code=`
    meta={'network'=>'tcp','sourcePort'=>'1000','sourceIP'=>'192.0.2.1','host'=>'test.invalid','destinationPort'=>'443'}
    row={'rule'=>'Match','metadata'=>meta,'chains'=>['private-node','Final'],'download'=>0}
    trace=OpenClash::ServiceTrace
    nodes=[{'name'=>'private-node'}]
    args=[{'1000'=>'192.0.2.1'},'test.invalid',443,nodes]
    raise if trace.match([row],{},*args.drop(1))
    raise if trace.match([row],{'1000'=>'192.0.2.2'},*args.drop(1))
    result=trace.match([row],*args)
    log='time="2026-01-01T12:00:00+08:00" msg="[TCP] dial Final 192.0.2.1:1000 --> test.invalid:443 error: private-node dial tcp private-ip:443: i/o timeout"'
    lines=[log,log.sub('12:00','09:00'),log.sub('test.invalid','other.test.invalid'),log.sub('443 error','4430 error')].join("\\n")
    errors=trace.summarize(lines,'test.invalid',443,Time.utc(2026,1,1,4,1).to_i)
    stamp=Time.utc(2026,1,1,4,0).to_i
    dns=log.sub('private-node dial tcp private-ip:443: i/o timeout','private.invalid:443 connect error: dns resolve failed')
    fail1=trace.summarize(dns,'test.invalid',443,stamp,['private.invalid'],{'192.0.2.1:1000'=>[stamp,stamp+1]})
    fail2=trace.summarize(dns,'test.invalid',443,stamp,['other.invalid'],{'192.0.2.1:1000'=>[stamp-60,stamp-51]})
    puts JSON.generate([result,errors,fail1,fail2])
  `
  const output=execFileSync('ruby',['-rjson','-r','./agent/openclash.rb','-r','./agent/openclash-trace.rb','-e',code],{encoding:'utf8'})
  assert.doesNotMatch(output,/private|192\.0|invalid/)
  const [route,errors,fail1,fail2]=JSON.parse(output)
  assert.deepEqual(route,{rule:'Match',direct:false,final:true,source_index:1,received:false})
  assert.deepEqual(errors.counts,{dial_timeout:1})
  assert.deepEqual(fail1.collector,{dns:1,final:1,proxy_host:1,proxy_resolve_failed:1})
  assert.deepEqual(fail2.collector,{})
  assert.deepEqual(fail2.evidence,{dns:1,final:1})
})
