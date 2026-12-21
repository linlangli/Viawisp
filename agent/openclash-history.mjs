import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { observationState, trafficBin } from './openclash.mjs'

export const connectionKey = z.string().regex(/^[a-f0-9]{24}$/)
export const clock = () => Math.floor(Date.now() / 1000)
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)
const positive = z.int().nonnegative()
const saltType = z.string().regex(/^[a-f0-9]{32}$/)
const task = z.strictObject({ generation: saltType, since: positive, backend: z.enum(['launchd','systemd']) })
const check = z.object({ at: positive, reason: z.string().regex(/^[a-z_]{1,50}$/).nullable() })
const groupName = z.string().regex(/^(?:Proxies|自动切换|家庭测速|视频优选|游戏优选|Ai|Final|You[Tt]ube|PS5|游戏|游戏加速|DIRECT|REJECT|GLOBAL|group_\d{1,6})$/)
const windowSchema = z.object({
  at: positive, duration: positive, scope: connectionKey, network_known: z.boolean(), publication: connectionKey,
  snapshots: positive, state: observationState, incomplete: z.boolean(), available_kib: positive.nullable(),
  groups: z.array(z.object({ name: groupName, current: positive.nullable(), target: z.enum(['other','gstatic_204']) })).max(256),
  points: z.array(z.tuple([positive, connectionKey, positive, positive, positive.max(65535)])).max(2048),
  traffic: z.array(trafficBin).max(128)
})

// Project only numeric measurements, opaque identifiers and fixed labels. Do not
// persist node names, target URLs, SSH parameters or raw controller responses.
export function projectWindow({ report, publication }, salt, now) {
  const obs = report.observation
  if (obs.state === 'network_changed' || !obs.runtime || obs.finished < obs.started ||
      Math.abs(obs.finished - now) > 120 || obs.finished - obs.started > 360) throw Error('invalid_window')
  const groups = []
  const mapping = new Map()
  report.runtime.groups.forEach((g, index) => {
    if (!g.url_test) return
    mapping.set(index, groups.length)
    groups.push({ name: g.name, current: g.url_test.current?.source_index ?? null, target: g.url_test.target })
  })
  const points = obs.points.map(([group, index, at, ms]) => {
    const identity = publication.nodes[index - 1]
    if (!/^v1_[a-f0-9]{64}$/.test(identity) || !mapping.has(group) || at > obs.finished || at < obs.started - 610) {
      throw Error('invalid_window')
    }
    return [mapping.get(group), hash([salt, identity]), index, at, ms]
  })
  return windowSchema.parse({
    at: now, duration: obs.finished - obs.started,
    scope: hash([salt, obs.network ?? randomBytes(16).toString('hex'), publication.digest, obs.runtime]),
    network_known: !!obs.network, publication: hash([salt, publication.digest]),
    available_kib: report.available_kib, groups, points, traffic: obs.traffic,
    state: obs.state, incomplete: obs.incomplete, snapshots: obs.snapshots
  })
}

function safe(path, directory = false) {
  const s = lstatSync(path, { throwIfNoEntry: false })
  if (!s) return false
  if (!(directory ? s.isDirectory() : s.isFile()) || s.uid !== process.getuid() ||
      (s.mode & 0o077) || (!directory && s.size > 512 * 1024)) throw Error('unsafe_file')
  return true
}
const root = home => join(home, '.config', 'viawisp', 'collectors')
export function collectorIds(home) {
  const folder = root(home)
  return safe(folder, true) ? readdirSync(folder).filter(s => connectionKey.safeParse(s).success) : []
}

export function history(home, id, time = clock) {
  const dir = join(root(home), connectionKey.parse(id))
  const present = () => safe(root(home), true) && safe(dir, true)
  function prepare() {
    for (const path of [root(home), dir]) {
      if (!safe(path, true)) mkdirSync(path, {recursive:true, mode:0o700})
      if (!safe(path, true)) throw Error('unsafe_file')
    }
  }
  const read = (file, schema) => {
    const path = join(dir, file)
    if (present() && safe(path)) return schema.parse(JSON.parse(readFileSync(path, 'utf8')))
  }
  const write = (file, value) => {
    prepare()
    const path = join(dir, file)
    const temp = path + '.' + randomBytes(8).toString('hex')
    writeFileSync(temp, JSON.stringify(value), { mode:0o600, flag:'wx' })
    try { renameSync(temp, path) } catch (err) { unlinkSync(temp); throw err }
  }
  const slots = () => present() ? readdirSync(dir).filter(f => /^\d{9,12}\.window$/.test(f)).sort((a,b) => parseInt(b) - parseInt(a)) : []
  return {
    enabled: () => read('enabled.json', task),
    enable: value => write('enabled.json', task.parse(value)),
    disable() {
      if (present() && safe(join(dir, 'enabled.json'))) unlinkSync(join(dir, 'enabled.json'))
    },
    salt(create = true) {
      let salt = read('salt.json', saltType)
      if (!salt && create) {
        salt = randomBytes(16).toString('hex')
        write('salt.json', salt)
      }
      return salt
    },
    // One writer per connection. A worker killed during logout may leave its PID.
    async exclusive(fn) {
      prepare()
      const lock = join(dir, 'writer.pid')
      if (safe(lock)) {
        const pid = z.int().positive().parse(Number(readFileSync(lock,'utf8')))
        try { process.kill(pid, 0); throw Error('busy') }
        catch (err) { if (err.code !== 'ESRCH') throw Error('busy') }
        unlinkSync(lock)
      }
      try { writeFileSync(lock, String(process.pid), {flag:'wx',mode:0o600}) }
      catch { throw Error('busy') }
      try { return await fn() } finally {
        if (safe(lock) && readFileSync(lock,'utf8') === String(process.pid)) unlinkSync(lock)
      }
    },
    last: () => read('last.json', check),
    result(reason, sample) {
      const at = time()
      if (sample) write(Math.floor(at / 300) * 300 + '.window', windowSchema.parse(sample))
      write('last.json', check.parse({ at, reason }))
      for (const file of slots()) {
        if (parseInt(file) < at - 7 * 86400 && safe(join(dir, file))) unlinkSync(join(dir, file))
      }
    },
    *windows(hours = 168) {
      const now = time()
      const cutoff = now - hours * 3600
      for (const file of slots()) {
        if (parseInt(file) + 300 < cutoff) break
        const sample = read(file, windowSchema)
        if (sample && sample.at >= cutoff && sample.at <= now) yield sample
      }
    }
  }
}

export function activity(sample) {
  const topics = {}
  if (!sample) return null
  for (const [device, topic, protocol, exit, rule, seen, down, up] of sample.traffic) {
    const group = topics[topic] ??= { devices:new Set(), download_bytes:0, upload_bytes:0, observations:0, exits:new Set() }
    if (device !== 'unknown') group.devices.add(device)
    group.download_bytes += down
    group.upload_bytes += up
    group.observations += seen
    group.exits.add(exit === 0 ? 'DIRECT' : exit < 0 ? 'unknown' : 'source_' + exit)
  }
  return { state:sample.state, snapshots:sample.snapshots, seconds:sample.duration,
    topics:Object.fromEntries(Object.entries(topics).map(([key,v]) => [key,
      {...v,devices:v.devices.size,exits:[...v.exits]}])) }
}

export function trafficHistory(windows) {
  let scope
  let covered = 0
  let incomplete = 0
  let otherContexts = 0
  const bins = new Map()
  for (const window of windows) {
    scope ??= window.scope
    if (scope !== window.scope) { otherContexts++; continue }
    if (window.state !== 'ok') { incomplete++; continue }
    covered += window.duration
    for (const [device, topic, protocol, exit, rule, seen, down, up] of window.traffic) {
      const key = [device,topic,protocol,exit,rule].join('/')
      const bin = bins.get(key) ?? {device,topic,protocol,rule,source_index:exit > 0 ? exit : null,
        route:exit === 0 ? 'DIRECT' : exit < 0 ? 'unknown' : 'proxy',observations:0, download_bytes:0, upload_bytes:0}
      bin.observations += seen
      bin.download_bytes += down
      bin.upload_bytes += up
      bins.set(key,bin)
    }
  }
  const rows = [...bins.values()].sort((a,b) => b.download_bytes - a.download_bytes)
  return { covered_seconds:covered, incomplete_windows:incomplete, other_contexts:otherContexts,
    omitted:Math.max(0,rows.length - 40), rows:rows.slice(0,40) }
}

function stats(row, now) {
  const values = [...row.samples.values()].filter(v => v > 0).sort((a,b) => a - b)
  const n = values.length
  const latest_at = Math.max(...row.samples.keys())
  const attempts = row.samples.size
  const latest_ms = row.samples.get(latest_at) || null
  return { source_index:row.index, attempts, success:n, latest_at, latest_ms,
    median_ms:n ? (values[Math.floor((n-1)/2)] + values[Math.floor(n/2)]) / 2 : null,
    p95_ms:n ? values[Math.ceil(n * 0.95) - 1] : null,
    eligible: !!latest_ms && n >= 3 && now - latest_at <= 900 && now >= latest_at }
}

export function rankWindows(windows, now, limit) {
  let latest
  let used = 0
  let excluded = 0
  let partial = 0
  let groups
  for (const window of windows) {
    if (!latest) {
      latest = window
      groups = window.groups.map(info => ({ ...info, nodes:new Map() }))
    }
    if (window.scope !== latest.scope) { excluded++; continue }
    if (window.incomplete) partial++
    used++
    for (const [g, node, index, at, ms] of window.points) {
      const group = groups[g]
      if (!group || group.name !== window.groups[g]?.name || group.target !== window.groups[g]?.target) continue
      if (!group.nodes.has(node)) group.nodes.set(node, {index, samples:new Map()})
      const row = group.nodes.get(node)
      if (!row.samples.has(at)) row.samples.set(at, ms)
    }
  }
  if (!latest) return { status:'missing', groups:[] }
  const output = groups.map(({nodes, current, ...info}) => {
    const rows = [...nodes.values()].map(row => stats(row, now))
    const eligible = rows.filter(r => r.eligible).sort((a,b) =>
      b.success / b.attempts - a.success / a.attempts || a.p95_ms - b.p95_ms ||
      a.median_ms - b.median_ms || a.source_index - b.source_index)
    return { ...info, observed:rows.length, eligible:eligible.length, failed_latest:rows.filter(r => !r.latest_ms).length,
      current:rows.find(row => row.source_index === current) ?? null, best:eligible.slice(0,limit) }
  })
  return { status:!latest.network_known ? 'network_unknown' : now - latest.at > 900 ? 'stale'
    : output.some(g => g.best.length) ? 'available' : 'insufficient',
    measured_at:latest.at, windows:used, other_contexts:excluded, partial, groups:output }
}
