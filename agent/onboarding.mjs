import { readFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { BlockList, isIPv4 } from 'node:net'
import https from 'node:https'
import { z } from 'zod'
import { execute, requestPair, ssh } from './ssh.mjs'

const bootstrap = readFileSync(new URL('./bootstrap.sh', import.meta.url), 'utf8')
const reserved = new BlockList()
for (const [ip, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]
]) reserved.addSubnet(ip, prefix)

export const hostname = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
export const endpoint = z.union([hostname, z.ipv4().refine(ip => !reserved.check(ip))])
  .describe('HTTPS 域名或稳定公网 IPv4，省略协议、路径和端口')

async function facts(target, action, signal) {
  const output = await execute(target, 'sh -s -- ' + action, bootstrap, signal)
  const values = Object.fromEntries(output.trim().split('\n').map(line => line.split('=')))
  const flag = z.enum(['true','false']).transform(v => v === 'true')
  return z.object({
    os: z.string().regex(/^[a-z0-9_-]+$/), arch: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    root: flag, python: flag, docker: flag, daemon: flag, compose: flag, nginx: flag, caddy: flag, ufw: flag,
    listening_80: flag.optional(), listening_443: flag.optional(),
    memory_kib: z.coerce.number().int().nonnegative(), disk_kib: z.coerce.number().int().nonnegative()
  }).parse(values)
}

async function addresses(domain, host) {
  const ip = isIPv4(domain)
  const found = ip ? [domain] : await lookup(domain, { all: true }).then(
    records => [...new Set(records.map(record => record.address))], () => [])
  return { type: ip ? 'ipv4' : 'dns', addresses: found,
    matches_ssh_ip: isIPv4(host) ? found.includes(host) : null }
}

// Only probe the two fixed, unauthenticated HTTPS routes. No redirects or token URLs.
function probe(domain, path, signal) {
  return new Promise((resolve, reject) => {
    const req = https.get({ hostname: domain, path, signal, agent: false, rejectUnauthorized: true }, res => {
      const expires = new Date(res.socket.getPeerCertificate().valid_to).toISOString()
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => {
        if (body.length + chunk.length > 4096) return res.destroy(new Error('large_response'))
        body += chunk
      })
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, expires, body }))
    })
    const timer = setTimeout(() => req.destroy(new Error('timeout')), 10000)
    req.on('close', () => clearTimeout(timer))
    req.on('error', reject)
  })
}

export async function checkGateway(domain, instance, signal) {
  try {
    const info = await probe(domain, '/.well-known/viawisp', signal)
    if (info.status !== 200 || info.body !== instance) return { verified: false, error: 'instance_mismatch' }
    const api = await probe(domain, '/api/v2/health', signal)
    if (api.status !== 401) return { verified: false, error: 'api_route_or_auth_failed' }
    return { verified: true, certificate_expires: info.expires }
  } catch {
    return { verified: false, error: 'https_not_ready' }
  }
}

export function registerOnboarding({ register, inspect, response, proxy, confirm }) {
  register('inspect', '确认 SSH 免密连接、权限、系统和依赖，不要求 Python', { ssh },
    async ({ssh}, signal) => response(await facts(ssh, 'inspect', signal)), 'ssh')
  register('setup', '生成一次性本机配对请求。仅用户本人在本机终端核对指纹、输入 SSH 密码并安装专用公钥',
    { ssh, confirm }, ({ssh}) => response(requestPair(ssh)), 'ssh')
  register('check', '查询域名解析。公网 IPv4 免 DNS', { domain: endpoint },
    async ({domain}) => response(await addresses(domain)), 'dns')
  register('check', '从本机验证目标公众 HTTPS，检查证书与管理接口是否要求授权', { domain: endpoint },
    async ({domain}, signal) => {
      try {
        const api = await probe(domain, '/api/v2/health', signal)
        return response({ https: true, certificate_expires: api.expires, unauthorized_status: api.status })
      } catch {
        return response({ https: false, error: 'check_dns_tls_firewall_and_cloud_rules' }, true)
      }
    }, 'network')
  register('configure', '为新 external 实例新增独立域名站点，禁止改写旧站点。签发证书需要明确同意 CA 条款',
    { ssh, domain: hostname, service: z.enum(['nginx', 'caddy']), confirm,
      accept_acme_terms: z.boolean().default(false) }, async (args, signal) => {
      const code = readFileSync(new URL('./proxy.py', import.meta.url)).toString('base64')
      const command = `python3 -c "import base64;exec(base64.b64decode('${code}'))" ${args.service} ${args.domain} ${args.accept_acme_terms ? 'issue' : 'existing'}`
      try {
        const result = await execute(args.ssh, command, '', signal)
        return response(z.object({ configured: z.literal(true) }).parse(JSON.parse(result)))
      } catch {
        return response({ error: 'proxy_not_confirmed', check: '检查站点冲突、权限、反代加载目录、证书与续期服务。' }, true)
      }
    }, 'proxy')
  register('plan', '首次部署前检查系统、权限、DNS、代理与依赖。无域名可直接使用 SSH 公网 IPv4',
    { ssh, domain: endpoint.optional(), proxy }, async (args, signal) => {
      const env = await facts(args.ssh, 'inspect', signal)
      const blockers = []
      const domain = args.domain || (isIPv4(args.ssh.host) && endpoint.safeParse(args.ssh.host).success ? args.ssh.host : null)
      if (!domain) blockers.push('domain_or_public_ipv4_required')
      const dns = domain ? await addresses(domain, args.ssh.host) : null
      if (dns && !dns.addresses.length) blockers.push('dns_unresolved')
      if (dns?.matches_ssh_ip === false) blockers.push('verify_dns_target')
      const missing = ['python','docker','daemon','compose'].filter(name => !env[name])
      if (missing.length) {
        blockers.push('dependencies_missing')
        if (!env.root) blockers.push('prepare_requires_root')
        if (!['ubuntu','debian'].includes(env.os)) blockers.push('unsupported_auto_install')
      }
      const plan = domain && !missing.length ? await inspect({ ...args, domain }, signal) : null
      if (plan) blockers.push(...plan.blockers)
      return response({ domain, dns, environment: env, missing, plan, blockers,
        external_proxy_detected: env.nginx || env.caddy,
        https: domain ? (plan?.proxy === 'external' || args.proxy === 'external' ? 'external'
          : isIPv4(domain) ? 'acme_shortlived' : 'automatic') : null })
    })
  register('prepare', '仅限获准的全新 Ubuntu/Debian 系统。安装 Python 3 及 Docker 官方源、Engine、Compose，启用 Docker 服务',
    { ssh, confirm }, async ({ssh}, signal) => {
      try { return response(await facts(ssh, 'prepare', signal)) }
      catch { return response({ error: 'prepare_incomplete', next: 'ssh_inspect' }, true) }
    })
}
