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

const cli = fileURLToPath(new URL('../bin/mihomo-pilot', import.meta.url))
function sandbox(t) {
  const HOME = mkdtempSync(join(tmpdir(), 'pilot agent '))
  t.after(() => rmSync(HOME, { recursive: true, force: true }))
  return { HOME, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: join(HOME, '.claude') }
}

test('repeated install and conflict protection', t => {
  const env = sandbox(t)
  const skill = action => execFileSync(cli, ['skill', action, 'all'], { env, stdio: 'pipe' })
  const dest = join(env.HOME, '.agents/skills/mihomo-pilot')
  mkdirSync(env.CLAUDE_CONFIG_DIR)
  skill('install')
  assert.ok(existsSync(join(dest, 'SKILL.md')))
  assert.ok(existsSync(join(env.CLAUDE_CONFIG_DIR, 'skills/mihomo-pilot/SKILL.md')))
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
  assert.equal(tools.length, 21)
  assert.equal((await call('auth_status')).structuredContent.result.admin, false)
  assert.equal((await call('doctor')).isError, true)
  const dir = join(env.HOME, '.config/mihomo-pilot')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'subscription-server.json'), JSON.stringify({ key, url: 'http://127.0.0.1:' + api.address().port }))
  const profile = { id: 'p', name: '测试', sources: ['a'], ranking: { countries: ['JP'] } }
  const source = { id: 'a', name: '机场', url: 'https://example.org/secret' }
  for (const [tool, args, method, path, data = '', request] of [
    ['doctor', {}, 'GET', 'health'],
    ['source_apply', source, 'PUT', 'sources/a', source],
    ['profile_validate', { profile }, 'POST', 'profiles/validate', profile],
    ['profile_apply', { profile }, 'PUT', 'profiles/p', profile],
    ['profile_preview', { id: 'p' }, 'POST', 'profiles/p/preview'],
    ['subscription_create', { name: '--help', profile: 'p', request_id: 'retry' }, 'POST', 'subscriptions', { name: '--help', profile: 'p' }, 'retry'],
    ['subscription_bind', { id: 's', profile: 'p' }, 'PUT', 'subscriptions/s/binding', { profile: 'p' }],
    ['subscription_unbind', { id: 's' }, 'DELETE', 'subscriptions/s/binding'],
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
