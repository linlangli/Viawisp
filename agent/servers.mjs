import { execute, ssh } from './ssh.mjs'
import { endpoint as domain, hostname, registerOnboarding, checkGateway } from './onboarding.mjs'
import { readFileSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const root = new URL('../', import.meta.url)
const load = file => readFileSync(new URL(file, root), 'utf8')
const target = { ssh, domain }
const proxy = z.enum(['caddy', 'external']).optional().describe('external 复用现有 HTTPS 反向代理，仅监听回环端口 8765/8766')
const legacy = z.object(Object.fromEntries(['subscriptions', 'bindings', 'profiles', 'sources', 'versions']
  .map(key => [key, z.number().int().nonnegative()])))
const confirm = z.literal(true).describe('向用户说明目标、影响并取得同意后设置')
const snapshot = z.string().regex(/^[0-9a-f]{24}$/)
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

export function bundle() {
  const files = JSON.parse(load('package.json')).files.filter(path => path.endsWith('.rb'))
  files.push('package.json', 'bin/viawisp.rb', 'templates/base.yaml',
    'server/requirements.txt', ...['control', 'worker', 'subscriptions', 'web', 'maintenance', 'measurements'].map(n => 'server/' + n + '.py'),
    ...['Dockerfile', 'compose.yaml', 'external.yaml', 'Caddyfile', 'Caddyfile.ip'].map(n => 'server/compose/' + n))
  return Object.fromEntries(files.map(path => [path, load(path)]))
}

// OpenSSH passes its final command through the remote shell. Only fixed code,
// enum operations, a validated DNS name and a hexadecimal snapshot ID go there.
async function remote(action, { ssh, domain, backup, proxy, alias }, signal) {
  const program = Buffer.from(load('server/compose/manage.py')).toString('base64')
  const command = `python3 -c "import base64;exec(base64.b64decode('${program}'))" ${action} ${domain} ${proxy ? `'' ${proxy}` : (backup || alias || '')}`
  const input = ['deploy', 'migrate', 'upgrade'].includes(action) ? JSON.stringify(bundle()) : ''
  return JSON.parse(await execute(ssh, command, input, signal))
}

function response(value, isError = false) {
  return { isError, content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: { result: value } }
}

export function registerServers(server, run) {
  function register(action, description, fields, handler, prefix = 'server') {
    server.registerTool(prefix + '_' + action, {
      description, inputSchema: z.strictObject(fields),
      annotations: { readOnlyHint: ['inspect','plan','verify','check'].includes(action), destructiveHint: ['restore', 'upgrade', 'migrate'].includes(action) }
    }, async (args, { signal }) => {
      try {
        return await handler(args, signal)
      } catch (error) {
        if (['unknown_host_key', 'host_key_changed', 'authentication_failed', 'sudo_required'].includes(error.message)) {
          return response({ error: error.message }, true)
        }
        // Never forward process output, exceptions, paths or secrets to the Agent.
        return response({ error: action === 'connect'
          ? '连接失败。请核对授权地址、本机凭证、SSH 主机及 HTTPS 实例。新部署可等待证书就绪再连接。'
          : '操作未确认。请检查 SSH 信任与权限、Linux Python 3、Docker Compose、端口及实例状态。先检查再重试。' }, true)
      }
    })
  }

  async function inspect(args, signal) {
    const state = await remote('inspect', args, signal)
    return z.object({
      domain, managed: z.boolean(), resume: z.boolean(), blockers: z.array(z.string().regex(/^[a-z0-9_]+$/)),
      certificate: z.enum(['external', 'acme_shortlived', 'automatic']).optional(),
      action: z.enum(['deploy', 'migrate', 'upgrade']), proxy, legacy: legacy.optional(), snapshots: z.array(snapshot)
    }).parse(state)
  }

  register('inspect', '通过 SSH 检查目标、端口和快照，识别旧实例', { ...target, proxy },
    async (args, signal) => response(await inspect(args, signal)))
  registerOnboarding({ register, inspect, response, proxy, confirm })

  register('verify', '核对运行组件、HTTPS 证书、实例身份与管理接口', target, async (args, signal) => {
    const state = z.object({ instance: z.string().regex(/^[a-f0-9]{32}$/),
      missing: z.array(z.enum(['api','gateway','worker','scheduler'])) }).parse(await remote('verify', args, signal))
    const tls = await checkGateway(args.domain, state.instance, signal)
    return response({ missing: state.missing, ...tls }, Boolean(state.missing.length || !tls.verified))
  })
  register('add_domain', '给内置 Caddy 公网 IPv4 实例添加一个域名。domain 填原 IP，alias 填新域名，旧地址继续保留',
    { ...target, alias: hostname, confirm }, async (args, signal) =>
      response(z.object({ added: hostname }).parse(await remote('add_domain', args, signal))))
  register('repair', '重启未运行的托管组件，保留数据和当前版本。完成后重新验证',
    { ...target, confirm }, async (args, signal) =>
      response(z.object({ started: z.literal(true) }).parse(await remote('repair', args, signal))))

  for (const [action, description] of Object.entries({
    deploy: '部署新实例。可选 external 使用已有反代。已有旧实例请改用 server_migrate',
    migrate: '将已停用的同域名 systemd v2 服务 复制到新卷，复用 Nginx，保留密钥、订阅地址和任务计划',
    upgrade: '备份后升级当前 Viawisp Compose 实例，保留数据卷和密钥',
    backup: '在当前 Viawisp 主机生成私有数据库快照',
    restore: '短暂停服并恢复指定快照，拒绝改变订阅令牌集合'
  })) {
    register(action, description, { ...target, confirm, ...(action === 'deploy' ? { proxy } : {}), ...(action === 'restore' ? { backup: snapshot } : {}) },
      async (args, signal) => {
        const result = await remote(action, args, signal)
        const schema = action === 'migrate' ? { installed: z.literal(true), legacy }
          : action === 'restore' ? { restored: snapshot, backup: snapshot }
          : action === 'backup' ? { backup: snapshot } : { installed: z.literal(true), backup: snapshot.nullable() }
        return response(z.object(schema).parse(result))
      })
  }

  register('connect', '验证并切换本机服务。SSH 接入 Viawisp 或复用该地址的本机凭证。密钥无需传入对话。',
    { domain, ssh: ssh.optional(), use_file: z.boolean().optional(), confirm }, async (args, signal) => {
      const data = { url: 'https://' + args.domain }
      if (args.ssh) {
        if (args.use_file) throw new Error('conflicting sources')
        const result = await remote('connect', args, signal)
        const instance = z.string().regex(/^[a-f0-9]{32}$/).parse(result.instance)
        const probe = await checkGateway(args.domain, instance, signal)
        if (!probe.verified) return response(probe, true)
        data.token = token.parse(result.token)
      } else if (args.use_file) {
        const file = join(homedir(), '.config/viawisp/connect.json')
        const info = lstatSync(file)
        if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('permissions')
        const saved = JSON.parse(readFileSync(file, 'utf8'))
        if (saved.url !== data.url) throw new Error('wrong address')
        data.token = token.parse(saved.token)
      }
      return run(['server', 'connect'], { data }, signal)
    })
}
