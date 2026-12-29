import { execute, ssh } from './ssh.mjs'
import { registerOpenClash } from './openclash-setup.mjs'
import { registerCollector } from './openclash-collector.mjs'
import { registerRouter } from './openclash-router.mjs'
import { createHash } from 'node:crypto'
import { endpoint as domain, hostname, registerOnboarding, checkGateway } from './onboarding.mjs'
import { readFileSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const root = new URL('../', import.meta.url)
const load = file => readFileSync(new URL(file, root), 'utf8')
const target = { ssh, domain }
const proxy = z.enum(['caddy', 'external']).optional().describe('external 复用现有 HTTPS 反向代理，仅监听回环端口 8765/8766/8767')
const legacy = z.object(Object.fromEntries(['subscriptions', 'bindings', 'profiles', 'sources', 'versions']
  .map(key => [key, z.number().int().nonnegative()])))
const confirm = z.literal(true).describe('向用户说明目标、影响并取得同意后设置')
const snapshot = z.string().regex(/^[0-9a-f]{24}$/)
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

// All server sources and shared engine code count, including when npm's version stays the same.
const clientOnly = new Set(['package.json', 'lib/setup.rb', 'lib/remote.rb', 'lib/menu.rb',
  'lib/navigation.rb', 'lib/workspace_menu.rb', 'lib/subscription_address_menu.rb', 'lib/schedule.rb', 'lib/device_probe.rb','lib/subscription_check.rb'])

export function serverDigest(files) {
  const hash = createHash('sha256')
  for (const path of Object.keys(files).sort()) {
    if (!clientOnly.has(path)) hash.update(JSON.stringify([path, files[path]]))
  }
  return hash.digest('hex')
}

export function bundle() {
  const files = JSON.parse(load('package.json')).files.filter(path => path.endsWith('.rb') && !path.startsWith('agent/'))
  files.push('package.json', 'bin/viawisp.rb', 'templates/base.yaml', 'router/catalog.json',
    'server/build_diagnostics.json', 'server/build_diagnostics.py', 'server/admissions.py', 'server/subscription_health.py', 'server/source_diagnosis.py',
    'server/requirements.txt', 'server/presets.json', 'server/diagnosis.json', ...['presets', 'control', 'emergency', 'changes', 'worker', 'subscriptions', 'web', 'maintenance', 'measurements', 'device_metrics', 'router_metrics', 'router_diagnostics', 'router_scenes', 'home_priority', 'scene_priority', 'video_cost', 'video_network', 'remote_mcp', 'extensions'].map(n => 'server/' + n + '.py'),
    ...['Dockerfile', 'compose.yaml', 'external.yaml', 'Caddyfile', 'Caddyfile.ip'].map(n => 'server/compose/' + n))
  const contents = Object.fromEntries(files.map(path => [path, load(path)]))
  const metadata = JSON.parse(contents['package.json'])
  metadata.serverDigest = serverDigest(contents)
  contents['package.json'] = JSON.stringify(metadata)
  return contents
}

// OpenSSH passes its final command through the remote shell. Only fixed code,
// enum operations, a validated DNS name and a hexadecimal snapshot ID go there.
export async function remote(action, { ssh, domain, backup, proxy, alias, expected, files }, signal, onProgress) {
  const program = Buffer.from(load('server/compose/manage.py')).toString('base64')
  const command = `python3 -c "import base64;exec(base64.b64decode('${program}'))" ${action} ${domain} ${proxy ? `'' ${proxy}` : (backup || alias || '')}`
  const input = action === 'sync' ? JSON.stringify({ expected, files })
    : ['deploy', 'migrate', 'upgrade'].includes(action) ? JSON.stringify(bundle()) : ''
  return JSON.parse(await execute(ssh, command, input, signal, onProgress))
}

function response(value, isError = false) {
  return { isError, content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: { result: value } }
}

export function registerServers(server, run, services = new Map()) {
  function register(action, description, fields, handler, prefix = 'server') {
    if (['server','ssh','dns','proxy'].includes(prefix)) {
      const schema = z.strictObject(fields)
      services.set(prefix + '_' + action, (args, signal, notify) => handler(schema.parse(args), signal, notify))
    }
    if (!server) return
    server.registerTool(prefix + '_' + action, {
      description, inputSchema: z.strictObject(fields),
      annotations: { readOnlyHint: ['inspect','plan','verify','check','capabilities','status','rank','scenes'].includes(action), destructiveHint: ['restore', 'upgrade', 'migrate', 'forget', 'revoke'].includes(action) || ['openclash_router','openclash_policy'].includes(prefix) && action === 'apply' }
    }, async (args, { signal, _meta, sendNotification }) => {
      let progress = 0
      const notify = message => {
        if (_meta?.progressToken === undefined) return
        return sendNotification({ method:'notifications/progress',
          params:{ progressToken:_meta.progressToken, progress:++progress, message } }).catch(()=>{})
      }
      try {
        return await handler(args, signal, notify)
      } catch (error) {
        if (prefix === 'openclash' && action !== 'inspect') {
          return response({ status: 'blocked', reason: 'local_error', next: { kind: 'stop',
            message: '无法确认本机接入记录或检查结果。请检查本机配置目录权限，再用 openclash_plan 复核。' } }, true)
        }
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
      maintenance_busy:z.boolean().optional(), image_ready:z.boolean().optional(),
      active_version:z.string().regex(/^[0-9]+(?:\.[0-9]+){2}(?:-[a-zA-Z0-9.-]+)?$/).optional(),
      active_digest:z.string().regex(/^[a-f0-9]{64}$/).optional(),
      staged_digest:z.string().regex(/^[0-9a-f]{64}$/).optional(),
      certificate: z.enum(['external', 'acme_shortlived', 'automatic']).optional(),
      action: z.enum(['deploy', 'migrate', 'upgrade']), proxy, legacy: legacy.optional(), snapshots: z.array(snapshot)
    }).parse(state)
  }

  register('inspect', '通过 SSH 检查目标、端口和快照，识别旧实例', { ...target, proxy },
    async (args, signal) => response(await inspect(args, signal)))
  registerOnboarding({ register, inspect, response, proxy, confirm })
  registerOpenClash({ register, response, run })
  registerCollector({ register, response, run })
  registerRouter({ register, response, run })

  // Internal only. Bind upgrades to the same authenticated SSH and HTTPS instance.
  services.set('identity',async (args,signal)=>{
    const input=z.strictObject(target).parse(args)
    const state=await remote('verify',input,signal)
    const instance=z.string().regex(/^[a-f0-9]{32}$/).parse(state.instance)
    if (state.missing?.length!==0 || !(await checkGateway(input.domain,instance,signal)).verified)
      throw Error('instance_mismatch')
    return instance
  })
  // Internal workflow only. A write must carry the exact site revision from the approved preview.
  services.set('emergency_gateway',async (args,signal)=>{
    const hash=z.string().regex(/^[a-f0-9]{64}$/)
    const base=z.strictObject({ssh,domain:hostname,destination:hostname.optional(),instance:z.string().regex(/^[a-f0-9]{32}$/)})
    const {ssh:host,confirm:apply,...input}=z.union([base,base.extend({revision:hash,confirm})]).parse(args)
    const code=Buffer.from(load('agent/proxy.py')).toString('base64')
    const manager=Buffer.from(load('server/compose/manage.py')).toString('base64')
    const command=`python3 -c "import base64,types;deployment=types.ModuleType('deployment');exec(base64.b64decode('${manager}'),deployment.__dict__);exec(base64.b64decode('${code}'))" emergency`
    const result=JSON.parse(await execute(host,command,JSON.stringify(input),signal))
    const state=z.enum(['binding_mismatch','listener_unavailable','local_ready','nginx_unavailable','local_identity_failed',
      'site_not_found','ambiguous_site','custom_layout','existing_route','site_changed'])
    const common=z.strictObject({state})
    const schema=apply?z.strictObject({state:z.enum(['configured','rolled_back','rollback_unverified']),backup:snapshot}):
      z.strictObject({state:z.literal('missing'),revision:hash})
    return response(z.union([common,schema]).parse(result))
  })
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
      async (args, signal, notify) => {
        const result = await remote(action, args, signal,notify)
        const schema = action === 'migrate' ? { installed: z.literal(true), legacy }
          : action === 'restore' ? { restored: snapshot, backup: snapshot }
          : action === 'backup' ? { backup: snapshot } : { installed: z.literal(true), backup: snapshot.nullable() }
        return response(z.object(schema).parse(result))
      })
  }

  register('connect', '验证并切换本机服务。SSH 接入 Viawisp 或复用该地址的本机凭证。密钥无需传入对话。',
    { domain, ssh: ssh.optional(), use_file: z.boolean().optional(), confirm }, (args, signal) => connectService(run,args,signal))
}

export async function connectService(run, args, signal) {
  const data = { url: 'https://' + args.domain }
  if (args.ssh) {
    if (args.use_file) throw new Error('conflicting sources')
    const result = await remote('connect', args, signal)
    const instance = z.string().regex(/^[a-f0-9]{32}$/).parse(result.instance)
    const probe = await checkGateway(args.domain, instance, signal)
    if (!probe.verified) return response(probe, true)
    data.token = token.parse(result.token)
    data.deployment = { instance, ssh: args.ssh }
  } else if (args.use_file) {
    const file = join(homedir(), '.config/viawisp/connect.json')
    const info = lstatSync(file)
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('permissions')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (saved.url !== data.url) throw new Error('wrong address')
    data.token = token.parse(saved.token)
  }
  return run(['server', 'connect'], { data }, signal)
}
