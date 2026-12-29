import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { execute } from './ssh.mjs'

const script = readFileSync(new URL('./openclash.rb', import.meta.url), 'utf8')
const observer = readFileSync(new URL('./openclash-observe.rb', import.meta.url), 'utf8')
const count = z.int().nonnegative()
const flag = z.boolean().nullable()
const version = z.string().regex(/^v?\d+(?:\.\d+)+(?:[-+]\d+)?$/).max(40).nullable()
const label = z.string().regex(/^(?:Proxies|自动切换|家庭测速|视频优选|游戏优选|Ai|Final|You[Tt]ube|PS5|游戏|游戏加速|DIRECT|REJECT|GLOBAL|(?:group|node)_\d{1,6}|other)$/)
const delay = z.object({
  node: label, source_index: z.int().positive().nullable(), samples: count.max(5), success: count.max(5),
  median_ms: z.number().positive().max(65535).nullable(), max_ms: z.int().positive().max(65535).nullable(),
  latest_ms: z.int().positive().max(65535).nullable(),
  latest_at: count
})
const group = z.object({
  name: label, type: z.enum(['select', 'url-test', 'fallback', 'load-balance', 'relay', 'smart']),
  config_hidden: z.boolean().optional(), hidden: flag.optional(),
  members: count, active_members: count.nullable(), now: label.nullable(),
  interval: count.nullable(), tolerance: count.nullable(),
  url_test: z.object({
    checked_at: count, target: z.enum(['gstatic_204', 'other']), observed: count, qualified: count,
    best: z.array(delay).max(5), current: delay.nullable(), lowest_latest: delay.nullable()
  }).nullable()
})
const match = z.object({
  order: count, topic: z.enum(['video', 'playstation', 'game', 'google', 'source', 'udp', 'final']),
  target: label.nullable(),
  provider: z.enum(['youtube_domain', 'google_domain', 'google-cn_domain', 'google_ip', 'game_cn']).nullable()
})
const hex = z.string().regex(/^[0-9a-f]{16}$/)
export const trafficBin = z.tuple([
  z.union([hex, z.literal('unknown')]), z.enum(['youtube','psn','game','other']),
  z.enum(['tcp','udp','unknown']), z.int().min(-1).max(2000),
  z.enum(['RuleSet','Domain','DomainSuffix','GeoIP','Match','SrcIPCIDR','other']), count, count, count
])
export const observationState = z.enum(['not_requested','ok','unavailable','memory_unknown_or_low','unknown_device','network_changed'])
const observation = z.object({
  path_digest: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  started: count, finished: count, network: hex.nullable(), runtime: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  arch: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/).nullable(), cores: count.nullable(),
  snapshots: count, state: observationState, incomplete: z.boolean(),
  points: z.array(z.tuple([count.max(255), count.min(1).max(2000), count, count.max(65535)])).max(2048),
  traffic: z.array(trafficBin).max(128)
})
const selection = z.discriminatedUnion('state', [
  z.object({state:z.literal('node'),source_index:count.positive()}),
  z.object({state:z.enum(['direct','reject','missing','unknown'])})
])
const codes = z.array(z.int().min(0).max(599)).length(2)
const samples = z.array(z.int().positive().max(65535).nullable()).length(2)
const reasons = ['dns','refused','unreachable','reset','tls','dial_timeout','timeout','eof','other']
const evidence = z.partialRecord(z.enum([...reasons,'final','direct','match','proxy_host','service_host','no_ip','no_such_host','dns_timeout',
  'proxy_resolve_failed','all_dns_failed','doh_error','udp_error','tcp_error']),count)
const trace = z.object({
  socket_seen:z.boolean(),checked_at:count,
  route:z.object({rule:z.enum(['Domain','DomainSuffix','RuleSet','GeoIP','Match','SrcIPCIDR','other']),
    direct:z.boolean(),final:z.boolean(),source_index:z.int().positive().nullable(),received:z.boolean()}).nullable(),
  resolver:z.object({unique_servers:count,domain_nodes:count,nameservers:count,proxy_nameservers:count,respect_rules:z.boolean(),
    fallback:count,protocols:z.partialRecord(z.enum(['udp','tcp','https','tls','quic','dhcp','system','other']),count)}),
  service_errors:z.object({earliest:count.nullable(),latest:count,proxy_hosts:count,counts:z.partialRecord(z.enum(reasons),count),
    evidence,collector:evidence}).nullable()
})
const resolvers = z.array(z.enum(['223.5.5.5','223.6.6.6','119.29.29.29','180.76.76.76','114.114.114.114','1.1.1.1','8.8.8.8',
  'system','local','ipv4','https','tls','tcp','udp','dhcp','quic','other']))
const summary = z.object({
  resolver_test:z.object({reason:z.enum(['uid','scope','failed','ArgumentError','TypeError','Errno::ENOENT','Errno::EPERM']).optional(),
    hosts:count.optional(),uid:z.boolean().optional(),rows:z.array(z.object({index:count,resolved:count,tcp:z.boolean(),service:z.boolean(),node:z.boolean(),direct:z.boolean()})).max(8).optional()}).optional(),
  network_support:z.object({tools:z.array(z.enum(['curl','nslookup','dig','timeout','su','runuser','setpriv','busybox','sha256sum'])),
    core_path:z.boolean(),ends_exit:z.boolean(),bypass:z.boolean(),socket:z.boolean(),uid:count,root:z.boolean(),hook:z.boolean(),temp:z.boolean(),exit_lines:count,active_lines:count,
    exists:z.boolean(),managed:z.boolean(),nameservers:resolvers,proxy_resolvers:resolvers.optional(),fallback:resolvers,policy_count:count,direct_count:count,
    overwrite:z.object({argument:count,executable:z.boolean(),layout:z.enum(['prefixed','basename','unknown']),
      overlay:z.enum(['unmanaged','present','missing'])}).optional(),
    proxy_count:count,dns_enabled:z.boolean(),filter:z.enum(['blacklist','whitelist']),core_standard:z.boolean()}).optional(),
  trace:trace.optional(),
  comparison:z.object({group:z.enum(['Final','Proxies','自动切换']),source_index:z.int().positive(),
    direct_ms:samples,proxy_ms:samples,direct_controller:codes,proxy_controller:codes}).optional(),
  router_collector: z.boolean().optional(),
  observation: observation.optional(),
  openclash: version, core: version, memory_kib: count, available_kib: count.nullable(), core_rss_kib: count.nullable(),
  source_digest: z.string().regex(/^[a-f0-9]{64}$/).nullable(), source_modified: count, runtime_modified: count.optional(), store_selected: flag,
  flags: z.object({
    enable: flag, enable_udp_proxy: flag, disable_udp_quic: flag, ipv6_enable: flag, router_self_proxy: flag,
    enable_custom_clash_rules: flag, auto_update: flag, stream_auto_select: flag
  }),
  dns: z.enum(['fake-ip', 'redir-host', 'normal']).nullable(), tun: flag, sniffer: flag,
  mode: z.enum(['rule', 'global', 'direct']).nullable(), source_nodes: count, source_groups: count,
  source_rules: count, proxies_read: z.boolean(), rules_read: z.boolean(),
  runtime: z.object({
    selections: z.object({youtube:selection, ps5:selection}).optional(), checked_at:count.optional(),
    nodes: count, aligned_nodes: count, chained: count, providers: count, active_nodes: count.nullable(), udp_capable: count.nullable(),
    groups: z.array(group).max(256), rules: count.nullable(), matches: z.array(match).max(60), matches_total: count.nullable()
  })
})
const result = z.union([z.object({
  error: z.enum(['missing_config', 'runtime_not_matched', 'runtime_changed', 'inspect_failed'])
}), summary])

export async function inspectOpenClash(ssh, signal, settings) {
  let output
  let input = script
  if (settings?.testOrigin) {
    const origin=new URL(settings.testOrigin)
    if (origin.protocol!=='https:' || origin.port || origin.origin!==settings.testOrigin || !/^[a-zA-Z0-9.-]+$/.test(origin.hostname)) throw Error()
    const reader=readFileSync(new URL('./openclash-network.rb',import.meta.url),'utf8')
    input = `TEST_ORIGIN = '${origin.hostname}'\n${reader}\n${script}`
  } else if (settings?.traceOrigin) {
    const origin=new URL(settings.traceOrigin)
    if (origin.protocol!=='https:' || origin.origin!==settings.traceOrigin || !/^[a-zA-Z0-9.-]+$/.test(origin.hostname)) throw Error()
    const pid=z.int().positive().parse(settings.pid)
    const reader=readFileSync(new URL('./openclash-trace.rb',import.meta.url),'utf8')
    input = `TRACE_TARGET = [${pid}, '${origin.hostname}', ${Number(origin.port||443)}]\n${reader}\n${script}`
  } else if (settings?.compareOrigin) {
    const origin=new URL(settings.compareOrigin)
    if (origin.protocol!=='https:' || origin.origin!==settings.compareOrigin) throw Error()
    const encoded=encodeURIComponent(origin.origin+'/.well-known/viawisp')
    if (!/^[a-zA-Z0-9%._-]+$/.test(encoded)) throw Error()
    input = `COMPARE_URL = '${encoded}'\n${script}`
  } else if (settings) {
    const salt = z.string().regex(/^[a-f0-9]{32}$/).parse(settings.salt)
    const seconds = z.union([z.literal(-1), z.literal(1), z.literal(280)]).parse(settings.seconds)
    input = `OBSERVATION_SALT = '${salt}'\nOBSERVATION_SECONDS = ${seconds}\n${observer}\n${script}`
  }
  try {
    const timeout = AbortSignal.timeout((45 + (settings?.traceOrigin || settings?.testOrigin ? 70 : Math.max(0, settings?.seconds ?? 0))) * 1000)
    output = await execute(ssh, 'ruby -', input, signal ? AbortSignal.any([signal, timeout]) : timeout)
  } catch (error) {
    if (error.message !== 'ssh_or_command_failed') throw error
    return { error: 'ssh_or_command_failed', message: '检查 SSH 连接及路由器上的 Ruby、ruby-yaml 和 OpenClash 安装。' }
  }
  // Decode with the local Ruby runtime. Do not forward parser errors or SSH output.
  const data = spawnSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read))'],
    { input: output, encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024 })
  try {
    const report = result.parse(JSON.parse(data.stdout))
    if (settings?.seconds!==undefined && !report.error && !report.observation) return { error: 'invalid_report' }
    return report
  } catch {
    return { error: 'invalid_report', message: 'OpenClash 检查结果格式异常，请核对插件和内核版本。' }
  }
}
