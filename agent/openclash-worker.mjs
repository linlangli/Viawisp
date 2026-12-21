import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { run } from './client.mjs'
import { createCollector } from './openclash-collector.mjs'
import { connectionKey } from './openclash-history.mjs'

// Standalone process owned by the user's service manager, not by the MCP session.
export async function monitor(id, collector, signal, wait = sleep) {
  const log = collector.store(connectionKey.parse(id))
  const generation = log.enabled()?.generation
  if (!generation) return
  let first = true
  while (!signal.aborted && log.enabled()?.generation === generation) {
    const started = Date.now()
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(400000)])
    let result
    try { result = await collector.collect(id, first ? 1 : 280, deadline, generation) }
    catch (err) {
      if (err.message !== 'busy') throw err
      await wait(2000, null, {signal})
      continue
    }
    if (signal.aborted || log.enabled()?.generation !== generation) break
    const blocked = ['host_key_changed','unknown_host_key','authentication_failed','unknown_connection',
      'service_access','migration_pending','service_required'].includes(result.reason)
    if (blocked) return
    const delay = first && result.status === 'collected' ? 1000 : Math.max(15000, 300000 - (Date.now() - started))
    first = false
    await wait(delay,null,{signal})
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = new AbortController()
  for (const event of ['SIGTERM','SIGINT']) process.once(event, () => stop.abort())
  try { await monitor(process.argv[2], createCollector({run}), stop.signal) }
  catch { if (!stop.signal.aborted) process.exitCode = 1 }
}
