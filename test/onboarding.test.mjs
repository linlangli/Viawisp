import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { endpoint } from '../agent/onboarding.mjs'

const cli = fileURLToPath(new URL('../bin/viawisp', import.meta.url))
test('endpoint accepts only DNS names and globally routable IPv4 literals', () => {
  for (const value of ['sub.example.org', '8.8.8.8']) assert.ok(endpoint.safeParse(value).success)
  for (const value of ['127.0.0.1','10.1.1.1','169.254.169.254','0.0.0.0','224.1.2.3',
    '192.0.2.5','100.64.1.2','8.8.8.8;id','example.com/xyz','https://example.org','8.8.8.8:80']) {
    assert.equal(endpoint.safeParse(value).success, false, value)
  }
})

test('first-run MCP plans without Python, no password field or implicit installs', async t => {
  const HOME = mkdtempSync(join(tmpdir(), 'viawisp-onboarding-'))
  t.after(() => rmSync(HOME, {recursive:true, force:true}))
  const env = { HOME, PATH: HOME + ':' + process.env.PATH }
  writeFileSync(join(HOME, 'ssh'), `#!/bin/sh
for cmd do :; done
case "$cmd" in
  'sh -s -- inspect') ready=false ;;
  'ruby -') cat >/dev/null; case "$*" in
    *-oStrictHostKeyChecking=yes*-oHostKeyAlias=lan.test*) echo 'error: runtime_changed'; exit ;;
    *) echo 'error: missing_config'; echo 'secret: hidden-router-value'; exit ;;
    esac ;;
  'sudo -n -H sh -s -- prepare') ready=true ;;
  *' repair 8.8.8.8 ') echo '{"started":true}'; exit ;;
  *) echo 'untrusted-output'; exit 1 ;;
esac
cat >/dev/null
printf '%s\\n' os=ubuntu arch=x86_64 root=$ready python=$ready docker=$ready daemon=$ready compose=$ready nginx=false caddy=false ufw=true memory_kib=1000000 disk_kib=10000000
`, { mode: 0o700 })
  const client = new Client({name:'fixture',version:'1'})
  await client.connect(new StdioClientTransport({command:cli,args:['mcp','--full'],env,stderr:'ignore'}))
  t.after(() => client.close())
  const ssh = {host:'8.8.8.8', user:'demo'}
  const call = (name, fields = {}) => client.callTool({name, arguments:{ssh, ...fields}})
  const plan = (await call('server_plan')).structuredContent.result
  const router = await call('openclash_inspect')
  assert.equal(router.isError, true)
  assert.deepEqual(router.structuredContent.result, {error:'missing_config'})
  assert.doesNotMatch(JSON.stringify(router), /hidden-router-value/)
  const alias = await call('openclash_inspect', {ssh:{...ssh,host_key_alias:'lan.test'}})
  assert.equal(alias.structuredContent.result.error,'runtime_changed')
  assert.equal((await call('openclash_inspect',{ssh:{...ssh,host_key_alias:'x -oStrictHostKeyChecking=no'}})).isError,true)
  assert.equal((await call('openclash_inspect', {command:'anything'})).isError, true)
  assert.equal(plan.domain, ssh.host)
  assert.equal(plan.https, 'acme_shortlived')
  assert.equal(plan.environment.ufw, true)
  assert.ok(plan.blockers.includes('dependencies_missing'))
  assert.ok(plan.blockers.includes('prepare_requires_root'))
  for (const name of ['server_prepare','ssh_setup','server_repair','proxy_configure']) {
    assert.equal((await call(name)).isError, true)
  }
  assert.equal((await call('ssh_setup', {confirm:true, password:'dummy'})).isError, true)
  const ticket = (await call('ssh_setup', {confirm:true})).structuredContent.result.local_command.split(' ')[2]
  const path = join(HOME,'.config/viawisp/ssh',ticket)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(path)).target, ssh)
  assert.equal((await call('server_prepare', {confirm:true, ssh:{...ssh,sudo:true}})).structuredContent.result.compose, true)
  assert.equal((await call('server_repair', {confirm:true, domain:ssh.host})).structuredContent.result.started, true)
})
