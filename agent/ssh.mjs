import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createInterface } from 'node:readline'

export const ssh = z.strictObject({
  host: z.string().max(253).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).describe('SSH 别名、主机名或 IPv4'),
  user: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  sudo: z.boolean().optional().describe('仅获授权后以 sudo -n -H 管理系统及 root 实例')
})

const folder = join(homedir(), '.config/viawisp/ssh')
function identity({ host, user, port }) {
  return join(folder, createHash('sha256').update(JSON.stringify([host, user, port])).digest('hex'))
}

function options(target, interactive = false) {
  const args = ['-T', '-oConnectTimeout=10', '-oClearAllForwardings=yes', '-oForwardAgent=no',
    '-oControlMaster=no', '-oControlPath=none', '-oUpdateHostKeys=no', '-oPermitLocalCommand=no',
    ...(interactive ? ['-oStrictHostKeyChecking=ask'] : ['-oBatchMode=yes', '-oStrictHostKeyChecking=yes'])]
  if (target.user) args.push('-l', target.user)
  if (target.port) args.push('-p', String(target.port))
  if (existsSync(identity(target))) args.push('-oIdentitiesOnly=yes', '-i', identity(target))
  return [...args, '--', target.host]
}

// Only package-defined commands are passed here. No shell text in tool inputs.
export function execute(target, command, input, signal, onProgress) {
  const prefix = target.sudo ? 'sudo -n -H ' : ''
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', [...options(target), prefix + command],
      { signal, timeout: 900000, maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout)
        const reason = /REMOTE HOST IDENTIFICATION HAS CHANGED/.test(stderr) ? 'host_key_changed'
          : /Host key verification failed/.test(stderr) ? 'unknown_host_key'
          : /Permission denied/.test(stderr) ? 'authentication_failed'
          : /sudo:/.test(stderr) ? 'sudo_required' : 'ssh_or_command_failed'
        reject(new Error(reason))
      })
    if (onProgress) {
      createInterface({ input: child.stderr }).on('line', line => {
        if (/^viawisp:(build|backup|restart|rollback|snapshot:[a-f0-9]{24})$/.test(line)) onProgress(line)
      })
    }
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

export function requestPair(target) {
  mkdirSync(folder, { mode: 0o700, recursive: true })
  const ticket = randomBytes(16).toString('hex')
  writeFileSync(join(folder, ticket), JSON.stringify({ target, expires: Date.now() + 600000 }),
    { mode: 0o600, flag: 'wx' })
  return { local_command: 'viawisp pair ' + ticket, expires_minutes: 10,
    instructions: '请用户本人在本地终端执行，向云平台核对主机指纹。不要让 Agent 代输密码。' }
}

export function pair(ticket) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !/^[a-f0-9]{32}$/.test(ticket)) throw Error()
  const path = join(folder, ticket)
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error()
  const { target, expires } = JSON.parse(readFileSync(path))
  unlinkSync(path)
  const server = ssh.parse(target)
  if (!Number.isSafeInteger(expires) || expires < Date.now()) throw Error()
  const key = identity(server)
  console.log('Viawisp · 添加专用 SSH 公钥', server.user || 'SSH 默认用户', server.host, server.port || 'SSH 默认端口')
  console.log('请与服务器控制台核对 SSH 指纹。密码只输入到本机 OpenSSH 提示中。')
  if (!existsSync(key)) {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key, '-C', 'viawisp'])
  }
  const pub = execFileSync('ssh-keygen', ['-y', '-f', key], { encoding: 'utf8' }).trim()
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( viawisp)?$/.test(pub)) throw Error()
  const install = `set -eu; umask 077; mkdir -p "$HOME/.ssh"; cd "$HOME/.ssh"
test ! -L authorized_keys
IFS= read -r pub
grep -Fqx -- "$pub" authorized_keys 2>/dev/null || printf '\\n%s\\n' "$pub" >>authorized_keys`
  execFileSync('ssh', [...options(server, true), install],
    { input: pub + '\n', stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' } })
  execFileSync('ssh', [...options(server), 'true'], { stdio: 'ignore' })
  console.log('连接验证通过，请回到 Agent 继续。')
}
