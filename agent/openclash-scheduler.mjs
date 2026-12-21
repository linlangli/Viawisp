import { spawnSync } from 'node:child_process'
import { constants, accessSync, statSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { arch, availableParallelism, freemem, homedir, totalmem } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectionKey } from './openclash-history.mjs'

const worker = fileURLToPath(new URL('./openclash-worker.mjs', import.meta.url))
const xml = v => v.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const unitArg = v => JSON.stringify(v.replaceAll('%','%%').replaceAll('$', () => '$$'))
const command = (file, args) => spawnSync(file, args, { stdio:'ignore', timeout:8000 }).status === 0

export function scheduler({ platform = process.platform, env = process.env, home = homedir(),
  uid = process.getuid(), run = command } = {}) {
  const executable = (...names) => {
    for (const name of names.filter(Boolean)) {
      const candidates = isAbsolute(name) ? [name] : (env.PATH || '').split(':').filter(isAbsolute).map(p => join(p, name))
      for (const path of candidates) {
        try {
          accessSync(path, constants.X_OK)
          if (statSync(path).isFile() && !/[\x00-\x1f]/.test(path)) return path
        } catch { /* continue search */ }
      }
    }
  }
  const mac = platform === 'darwin'
  const backend = mac ? 'launchd' : platform === 'linux' ? 'systemd' : 'none'
  const domain = 'gui/' + uid
  const ctl = (...args) => backend !== 'none' && (mac ? run('/bin/launchctl', args) : run('systemctl', ['--user', ...args]))
  const ready = () => mac ? ctl('print', domain) : ctl('show', '--property=Version', '--value')
  const ruby = executable('ruby')
  const ssh = executable('ssh')
  const root = mac ? join(home, 'Library/LaunchAgents') :
    join(isAbsolute(env.XDG_CONFIG_HOME || '') ? env.XDG_CONFIG_HOME : join(home,'.config'), 'systemd/user')
  function capabilities() {
    const deps = { ruby_yaml_json: !!ruby && run(ruby, ['-ryaml', '-rjson', '-e', 'exit(RUBY_VERSION.to_f >= 2.6 ? 0 : 1)']),
      ssh: !!ssh, node: Number(process.versions.node.split('.')[0]) >= 20 }
    return { platform, arch:arch(), cpu_threads:availableParallelism(), memory_mib:Math.floor(totalmem()/1048576),
      free_mib:Math.floor(freemem()/1048576), backend, user_service:ready(), dependencies:deps,
      missing:Object.keys(deps).filter(k => !deps[k]),
      browser_found:!!executable(env.VIAWISP_CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        'google-chrome','chromium','chromium-browser'),
      mihomo_found:!!executable(env.VIAWISP_MIHOMO,
        mac && join(home, 'Library/Application Support/com.metacubex.ClashX.meta/.private_core/com.metacubex.ClashX.ProxyConfigHelper.meta'),
        'mihomo') }
  }
  function job(id) {
    const label = 'io.viawisp.openclash.' + connectionKey.parse(id)
    const name = mac ? label : label + '.service'
    const file = join(root, mac ? label + '.plist' : name)
    const marker = 'Viawisp OpenClash ' + id
    const active = () => mac ? ctl('print', domain + '/' + label) : ctl('is-active', '--quiet', name)
    const installed = () => active() && (mac || ctl('is-enabled','--quiet',name))
    function owned() {
      const stat = lstatSync(file,{ throwIfNoEntry:false })
      if (!stat) return false
      if (!stat.isFile() || stat.uid !== uid || stat.size > 16384 || !readFileSync(file,'utf8').includes(marker)) {
        throw Error('unit_conflict')
      }
      return true
    }
    function definition() {
      if (!ruby || !ssh || !isAbsolute(worker)) throw Error('dependencies_missing')
      const path = [...new Set([dirname(ruby),dirname(ssh),'/usr/bin','/bin','/usr/sbin','/sbin'])].join(':')
      const argv = [process.execPath, worker, id]
      if ([...argv,path].some(v => /[\x00-\x1f]/.test(v))) throw Error('invalid_install_path')
      if (mac) return [
        '<?xml version="1.0" encoding="UTF-8"?>','<!-- ' + marker + ' -->',
        '<plist version="1.0"><dict>', '<key>Label</key><string>' + label + '</string>',
        '<key>ProgramArguments</key><array>' + argv.map(v => '<string>'+xml(v)+'</string>').join('') + '</array>',
        '<key>EnvironmentVariables</key><dict><key>PATH</key><string>' + xml(path) + '</string></dict>',
        '<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
        '<key>ThrottleInterval</key><integer>30</integer></dict></plist>',''
      ].join('\n')
      return ['[Unit]', 'Description=' + marker, '[Service]', 'Type=simple', 'Restart=on-failure', 'RestartSec=30',
        'Environment=' + JSON.stringify('PATH=' + path.replaceAll('%','%%')),
        'ExecStart=' + argv.map(unitArg).join(' '), '[Install]', 'WantedBy=default.target', ''].join('\n')
    }
    function stop() {
      if (!ready()) throw Error('manager_unavailable')
      if (!owned()) {
        if (active()) throw Error('unit_conflict')
        return
      }
      if (mac) {
        if (active() && !ctl('bootout', domain + '/' + label)) throw Error('stop_failed')
      } else if (!ctl('disable','--now',name)) throw Error('stop_failed')
      if (active()) throw Error('stop_failed')
      unlinkSync(file)
      if (!mac && !ctl('daemon-reload')) throw Error('reload_failed')
    }
    function start() {
      if (!ready()) throw Error('manager_unavailable')
      if (owned() || active()) throw Error('unit_conflict')
      mkdirSync(root,{recursive:true,mode:0o700})
      writeFileSync(file, definition(), {mode:0o600,flag:'wx'})
      if (!(mac ? ctl('bootstrap',domain,file) : ctl('daemon-reload') && ctl('enable','--now',name)) || !installed()) {
        try { stop() } catch { throw Error('rollback_failed') }
        throw Error('start_failed')
      }
    }
    return { installed, start, stop, definition }
  }
  return { backend, ready, capabilities, job }
}
