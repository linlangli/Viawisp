"""Run an installed npm package against an isolated server and real Mihomo."""
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import plistlib
import secrets
import socket
import subprocess
import sys
import time

import uvicorn
from cryptography.fernet import Fernet

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
from control import Store
from web import application


class Target(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(204)
        self.end_headers()

    def log_message(self, *args):
        pass


def check(folder, address, sid, probe_url):
    archive = subprocess.check_output(["npm", "pack", "--ignore-scripts", "--silent",
                                       "--pack-destination", folder], cwd=ROOT, text=True).strip()
    prefix = folder / 'npm install'
    subprocess.run(["npm", "install", "--global", "--prefix", prefix, "--prefer-offline", "--no-audit",
                    "--no-fund", "--ignore-scripts", folder / archive], cwd=folder, check=True)
    package = prefix / 'lib/node_modules/viawisp'
    settings = folder / '.config/viawisp'
    settings.mkdir(parents=True)
    (settings / 'subscription-server.json').write_text(json.dumps(dict(url=address, key=admin)))
    # Capture the task definition without registering anything on the host.
    stub = folder / 'timer_stub.rb'
    stub.write_text("""module Kernel
  def system(*args, **opts)
    raise 'unexpected process' unless %w[/bin/launchctl systemctl].include?(args.first)
    args[1] != 'print'
  end
end
""")
    env = dict(os.environ, HOME=str(folder), XDG_CONFIG_HOME=str(folder / '.config'),
               VIAWISP_MIHOMO=os.environ['MIHOMO_CORE'], OFFERPILOT_TEST_URL=probe_url,
               RUBYOPT=f"-r{ROOT}/test/keychain_stub -r{stub}")
    test = """
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
const c = new Client({name:'device-test', version:'1'})
await c.connect(new StdioClientTransport({command:process.argv[1], args:['mcp','--full'], env:process.env}))
try {
  const args=JSON.parse(process.argv[2])
  if (args.action === 'enable') {
    const r = await c.callTool({name:'capability_describe',arguments:{origin:'server',id:'network'}})
    if (r.structuredContent.result.types['network.available'] !== 'boolean') throw Error('capability discovery')
    const profile = {id:'daily',name:'Daily',sources:['demo'],groups:'basic'}
    const validated = await c.callTool({name:'profile_validate',arguments:{profile}})
    const auto = validated.structuredContent.result.groups[1]
    if (auto.type !== 'url-test' || auto.check.tolerance !== 50) throw Error('basic group preset')
  }
  if (args.action==='probe' && !args.upload) {
    const denied=await c.callTool({name:'subscription_probe',arguments:{id:args.id,node:args.node,mode:args.mode}})
    if (!denied.isError) throw Error('unconfirmed probe')
    const plan=await c.callTool({name:'viawisp_plan',arguments:{goal:'manage',task:{action:'device.probe',id:args.id,node:args.node,mode:args.mode}}})
    const next=plan.structuredContent.result.next
    if(next.kind!=='confirm') throw Error(JSON.stringify(next))
    const checked=await c.callTool({name:'viawisp_execute',arguments:{...next.arguments,confirm:true}})
    if(checked.structuredContent.result.data.sample?.node!==args.node) throw Error(JSON.stringify(checked.structuredContent.result.next))
  }
  const tool=({probe:'subscription_probe',history:'subscription_measurements'})[args.action] || 'subscription_device'
  if (tool !== 'subscription_device') delete args.action
  const r=await c.callTool({name:tool,arguments:args})
  console.log(JSON.stringify(r.structuredContent.result))
} finally {await c.close()}
"""
    def call(action, **args):
        raw = subprocess.check_output(["node", "--input-type=module", "-e", test, prefix / 'bin/viawisp',
                                       json.dumps(dict(id=sid, action=action, **args))], env=env, cwd=package)
        value = json.loads(raw)
        assert 'error' not in value, value
        return value

    setup = call('enable', network='home', confirm=True)
    assert setup['configured']
    config = next(settings.glob("device-probes/*/*.json"))
    assert admin not in config.read_text()
    if sys.platform == 'darwin':
        plist = next(folder.glob('Library/LaunchAgents/io.viawisp.probe.*.plist'))
        argv = plistlib.loads(plist.read_bytes())['ProgramArguments']
    else:
        import shlex
        unit = next(folder.glob('.config/systemd/user/*.service'))
        argv = shlex.split(unit.read_text().split('ExecStart=')[1])
    status = json.loads(subprocess.check_output(argv, env=env, cwd=folder))
    assert status['count'] == 2, status
    report = call('ranking', device=setup['device'], network='home')
    assert report['current'] and report['nodes'][0]['successes'] == 3, report
    assert report['nodes'][1]['successes'] == 0
    local = call('probe', mode='network', node='offline', network='office', confirm=True)
    assert 'uploaded' not in local
    assert call('history')[0]['freshness']['network'] == 'fresh'
    assert call('metrics', device=setup['device'], network='office')['status'] == 'missing'
    single = call('probe', mode='network', node='offline', network='office', upload=True, confirm=True)
    assert single['uploaded']['device'] == setup['device']
    metrics = call('metrics', device=setup['device'], network='office')
    assert metrics['nodes'][0]['metrics']['network']['values']['available'] is False
    assert metrics['nodes'][1]['metrics']['network']['status'] == 'missing'
    assert call('ranking', device=setup['device'], network='office')['nodes'] == []
    assert call('status')['last']['count'] == 2
    assert not call('disable', confirm=True)['configured']
    assert not config.exists()
    print('Installed package: MCP, timer command, probes, upload, ranking and removal passed')


with TemporaryDirectory() as tmp:
    folder = Path(tmp)
    admin = secrets.token_urlsafe(32)
    os.environ['PILOT_SUBSCRIPTION_ADMIN_KEY'] = admin
    store = Store(folder / 'store', Fernet.generate_key())
    body = json.dumps({'proxies': [{'name':'offline', 'type':'reject'}, {'name':'测试', 'type':'direct'}]})
    sid = store.create('local', body)['id']
    with store.transaction() as db:
        db.execute("INSERT INTO sources(id,name,secret) VALUES(?,?,?)",
                   ("demo", "Demo", store.cipher.encrypt(b"https://example.invalid/source")))
        db.execute("INSERT INTO bindings(sid,pid) VALUES(?,?)", (sid, 'example'))
    with socket.socket() as sock, ThreadingHTTPServer(('127.0.0.1', 0), Target) as target:
        sock.bind(('127.0.0.1', 0))
        server = uvicorn.Server(uvicorn.Config(application(store), log_level='error', access_log=False))
        thread = Thread(target=server.run, kwargs=dict(sockets=[sock]), daemon=True)
        thread.start()
        Thread(target=target.serve_forever, daemon=True).start()
        try:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(0.05)
            check(folder, f'http://127.0.0.1:{sock.getsockname()[1]}', sid,
                  f'http://127.0.0.1:{target.server_port}/204')
        finally:
            server.should_exit = True
            thread.join(5)
            target.shutdown()
