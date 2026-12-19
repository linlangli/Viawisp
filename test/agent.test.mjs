import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { bundle, serverDigest } from '../agent/servers.mjs'

test('server fingerprint tracks runtime changes independently of local setup and npm version', () => {
  const files = bundle()
  const digest = serverDigest(files)
  assert.equal(JSON.parse(files['package.json']).serverDigest, digest)
  assert.equal(serverDigest(Object.fromEntries(Object.entries(files).reverse())), digest)
  for (const path of ['lib/setup.rb', 'lib/menu.rb', 'package.json']) {
    assert.equal(serverDigest({ ...files, [path]: 'changed' }), digest)
  }
  for (const path of ['server/control.py', 'lib/engine.rb', 'server/measurements.py', 'server/device_metrics.py',
    'lib/core/probe_pipeline.rb', 'lib/core/metrics.rb', 'lib/capabilities/builtins.rb',
    'templates/base.yaml', 'server/compose/Dockerfile']) {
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
  assert.ok(existsSync(join(env.CLAUDE_CONFIG_DIR, 'skills/viawisp/SKILL.md')))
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
  let migrating = true
  const calls = []
  const api = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    assert.equal(req.headers.authorization, 'Bearer ' + key)
    if (migrating) {
      if (req.url === '/api/v2/health') return res.end('{"api":2}')
      assert.equal(req.url, '/api/v2/sources')
      migrating = false
      return res.end('[]')
    }
    calls.push([req.method, req.url, body && JSON.parse(body), req.headers['idempotency-key']])
    if (req.url === '/api/v2/subscriptions' && req.method === 'GET') {
      return res.end(JSON.stringify([{ id: 's', pid: 'p', paused: 0 }]))
    }
    if (req.url.endsWith('/missing')) res.writeHead(404)
    res.end(JSON.stringify(req.url.endsWith('/missing') ? { detail: 'not_found', key } : { job: 'abc' }))
  })
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StdioClientTransport({ command: cli, args: ['mcp'], env, stderr: 'ignore' }))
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
    ['capability_list', {origin:'server'}, 'GET', 'capabilities'],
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
  const failure = await call('profile_get', { id: 'missing' })
  assert.equal(failure.isError, true)
  assert.match(failure.content[0].text, /not_found/)
  assert.ok(!JSON.stringify(failure).includes(key))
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
  await client.connect(new StdioClientTransport({ command: cli, args: ['mcp'], env, stderr: 'ignore' }))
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
