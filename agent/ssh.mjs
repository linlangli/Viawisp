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
  if (target.host_key_alias) args.push('-oHostKeyAlias=' + ssh.shape.host.parse(target.host_key_alias))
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

// Open only a fixed, loopback-only video listener. Use a private SSH master to
// share authentication across Chrome's concurrent connections. No generic -L,
// shell command, user-supplied port, or changes to the user's SSH config.
export async function mediaBridge(target,index,budget,signal,work) {
  if (!Number.isInteger(index) || index<0 || index>3 || target.sudo || signal?.aborted) throw Error('unavailable')
  const { spawn } = await import('node:child_process')
  const { createServer } = await import('node:net')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { setTimeout: sleep } = await import('node:timers/promises')
  const root=mkdtempSync('/tmp/vw-')
  const control=join(root,'master')
  const shared=options(target).filter(arg=>!['-oControlPath=none','-oControlMaster=no'].includes(arg))
  const master=spawn('ssh',['-M','-S',control,'-N',...shared],{stdio:'ignore'})
  const children=new Set()
  const sockets=new Set()
  let failed=false
  const stop=()=>{
    failed=true
    for (const socket of sockets) socket.destroy()
    for (const child of children) child.kill()
    master.kill()
  }
  master.once('error',stop)
  master.once('exit',stop)
  const server=createServer(socket=>{
    if (failed || sockets.size>=12 || !existsSync(control)) return socket.destroy()
    const proc=spawn('ssh',['-S',control,'-oControlMaster=no','-W','127.0.0.1:'+(39820+index),...shared],{stdio:['pipe','pipe','ignore']})
    sockets.add(socket)
    children.add(proc)
    proc.on('exit',()=>{children.delete(proc);socket.end()})
    proc.on('error',()=>socket.destroy())
    socket.on('close',()=>{sockets.delete(socket);proc.kill()})
    socket.on('error',()=>socket.destroy())
    proc.stdin.on('error',()=>socket.destroy())
    proc.stdout.on('error',()=>socket.destroy())
    proc.stdout.on('data',data=>{
      budget.remaining-=data.length
      if (budget.remaining<=0) stop()
    })
    socket.pipe(proc.stdin)
    proc.stdout.pipe(socket)
  })
  signal?.addEventListener('abort',stop,{once:true})
  try {
    for(let n=0;!failed && !existsSync(control) && n<120;n++) await sleep(100)
    if (failed || !existsSync(control)) throw Error('forwarding_unavailable')
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
    const result=await work('http://127.0.0.1:'+server.address().port)
    if (failed) throw Error('probe_failed')
    return result
  } finally {
    signal?.removeEventListener('abort',stop)
    server.close()
    stop()
    rmSync(root,{recursive:true,force:true})
  }
}
