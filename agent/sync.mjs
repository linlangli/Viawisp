// The installer uses the same fixed SSH operations and TLS identity check as MCP.
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { bundle, remote } from './servers.mjs'
import { checkGateway, endpoint } from './onboarding.mjs'
import { ssh } from './ssh.mjs'

const identity = z.object({
  instance: z.string().regex(/^[a-f0-9]{32}$/),
  digest: z.string().regex(/^[a-f0-9]{64}$/).nullable()
})

async function verify(target) {
  const state = await remote('verify', target)
  const release = identity.parse(state)
  if (state.missing?.length !== 0) throw Error('missing_components')
  const tls = await checkGateway(target.domain, release.instance)
  if (!tls.verified) throw Error(tls.error)
  return release
}

async function run(input) {
  const files = bundle()
  const digest = JSON.parse(files['package.json']).serverDigest
  if (input.action === 'digest') return { digest }
  const target = z.object({ domain: endpoint, ssh }).parse(input)
  if (input.action === 'verify') return verify(target)
  if (input.action !== 'sync' || input.digest !== digest) throw Error('local_changed')
  const expected = identity.parse(input.expected)
  const current = await verify(target)
  if (current.instance !== expected.instance || current.digest !== expected.digest) throw Error('release_changed')
  const result = await remote('sync', { ...target, expected, files }, undefined, line => console.error(line))
  const backup = z.string().regex(/^[a-f0-9]{24}$/).parse(result.backup)
  console.error('viawisp:verify')
  const after = await verify(target)
  return { backup, verified: after.instance === expected.instance && after.digest === digest }
}

try {
  console.log(JSON.stringify(await run(JSON.parse(readFileSync(0, 'utf8')))))
} catch (error) {
  // Do not expose SSH output, raw remote responses or arguments.
  const known = ['unknown_host_key', 'host_key_changed', 'authentication_failed', 'sudo_required',
    'instance_mismatch', 'api_route_or_auth_failed', 'https_not_ready', 'missing_components',
    'release_changed', 'local_changed']
  console.log(JSON.stringify({ error: known.includes(error.message) ? error.message : 'check_ssh_or_deployment' }))
  process.exitCode = 1
}
