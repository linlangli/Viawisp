import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { promisify } from 'node:util'

const run = promisify(execFile)
const routine = new Set([
  'subscription.refresh', 'subscription.create', 'profile.create', 'monitor.patch',
  'source.import', 'device.probe', 'device.run', 'device.disable', 'server.backup',
  'router.test', 'router.collection', 'router.reschedule', 'router.pause'
])

// Use the actual operation of a wizard/sequence, never the outer request name.
export function requiresApproval(action, preview, input) {
  if (preview?.clears_device_history || preview?.clears_home_priority ||
      preview?.router_enrollments_removed?.length || preview?.replaces || preview?.clone) return true
  switch (action) {
    case 'subscription.edit':
      return input.values?.paused !== undefined || preview?.changed?.includes('paused') === true
    case 'source.add':
      return preview?.preflight !== true
    case 'source.detach':
      return preview?.remaining_online !== true || !Array.isArray(preview?.after?.sources) || preview.after.sources.length === 0
    case 'profile.patch': {
      const fields = [...Object.keys(input.values ?? {}), ...(preview?.changed ?? [])]
      return !fields.length || fields.some(field => !['interval_hours', 'name', 'quota_label'].includes(field))
    }
    default:
      return !routine.has(action)
  }
}

const script = `on run argv
  set response to display dialog (item 1 of argv) with title "Viawisp · 确认变更" buttons {"取消", "同意执行"} default button "取消" cancel button "取消" with icon caution giving up after 120
  if (not (gave up of response)) and (button returned of response) is "同意执行" then return "approved"
end run`

async function desktopDialog(message, signal) {
  const options = {signal, timeout: 125000}
  try {
    if (process.platform === 'darwin') {
      const {stdout} = await run('/usr/bin/osascript', ['-e', script, message], options)
      return stdout.trim() === 'approved'
    }
    if (process.platform === 'linux' && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
      await run('/usr/bin/zenity', ['--question', '--no-markup', '--default-cancel', '--timeout=120',
        '--title=Viawisp · 确认变更', '--ok-label=同意执行', '--cancel-label=取消', '--text=' + message], options)
      return true
    }
  } catch (error) {
    if (signal?.aborted || error.killed || error.stderr?.includes('(-128)') ||
        process.platform === 'linux' && [1, 5].includes(error.code)) return false
  }
  throw Error('approval_unavailable')
}

export function interactionStatus(client) {
  const cap = client?.getClientCapabilities()?.elicitation
  let desktop = null
  try {
    const mac = process.platform === 'darwin'
    if (mac || process.platform === 'linux' && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
      accessSync(mac ? '/usr/bin/osascript' : '/usr/bin/zenity', constants.X_OK)
      desktop = mac ? 'macOS' : 'zenity'
    }
  } catch { /* No desktop helper */ }
  return {client_form: !!(cap && (cap.form || !Object.keys(cap).length)), desktop,
    private_input: !!desktop, display_verified: false}
}

export function interactiveApproval(client, fallback = desktopDialog) {
  return async (message, signal) => {
    if (signal?.aborted) return false
    const cap = client.getClientCapabilities()?.elicitation
    if (cap && (cap.form || !Object.keys(cap).length)) {
      try {
        const reply = await client.elicitInput({message, requestedSchema: {
          type: 'object', properties: {approve: {type: 'boolean', title: '同意此计划', default: false}},
          required: ['approve']
        }}, {signal})
        return reply.action === 'accept' && reply.content?.approve === true
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError' || error?.code === -32800) return false
      }
    }
    return fallback(message, signal)
  }
}
