import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const cli = fileURLToPath(new URL('../bin/viawisp.rb', import.meta.url))

// Keep the Ruby client responsible for settings, credentials and v1 compatibility.
export function run([resource, ...args], { flags = [], data, request_id } = {}, signal) {
  // Some stdio clients omit the locale. Ruby still needs UTF-8 for Chinese names.
  const env = { ...process.env, LC_ALL: 'en_US.UTF-8' }
  delete env.PILOT_REQUEST_ID
  if (request_id) env.PILOT_REQUEST_ID = request_id
  if (data) flags.push('--file', '-')
  return new Promise(resolve => {
    const child = execFile(cli, [resource, ...flags, '--', ...args],
      { env, signal, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        let value
        try {
          value = JSON.parse(stdout)
        } catch {
          // Never forward stderr, raw output or an exception containing argv.
          value = { error: 'CLI 未返回有效结果，请检查 Ruby 环境和任务状态。' }
        }
        resolve({
          isError: Boolean(error || value?.error),
          content: [{ type: 'text', text: JSON.stringify(value) }],
          structuredContent: { result: value }
        })
      })
    child.stdin.on('error', () => {}) // An early CLI exit is reported above.
    child.stdin.end(data && JSON.stringify(data))
  })
}
