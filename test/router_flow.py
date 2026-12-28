"""Installed MCP → isolated HTTPS service → simulated SSH/procd → native Go uploader."""
from datetime import datetime, timedelta, timezone
import asyncio
import hashlib
import ssl
import ipaddress
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time

from cryptography import x509
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
import uvicorn

ROOT = Path(__file__).resolve().parents[1]

SSH = r"""
from pathlib import Path
import hashlib, json, os, subprocess, sys
home = Path.home()
command = sys.argv[-1]
assert sys.argv[-2] == 'router.test'
owner = home / "owner"
if command == 'ruby -':
    script = sys.stdin.buffer.read()
    sample = json.loads((home / 'window.json').read_text())
    window = sample["window"]
    if b'class OpenClashSync' in script:
        args=script.split(b"\n__END__\n")[1].decode().splitlines()
        action, digest, expected=args[:3]
        assert digest==window["digest"] and len(expected)==64
        state=home/"timer"
        if action=="plan":
            assert len(args)==3
        else:
            stamp,backup,address=args[3:]
            assert stamp=="1"*64 and len(backup)==24
            if action=="sync":
                assert address.startswith("https://127.0.0.1:") and address.endswith(".yaml")
                assert hashlib.sha256(address.encode()).hexdigest()==expected
                state.write_text(backup)
            else:
                assert address=="" and backup==state.read_text()
                if action=="unsync":
                    state.unlink()
                else:
                    assert action=="reschedule"
        active=state.exists()
        print(json.dumps({"reason":None,"enabled":active,"minutes":60 if active else None,"others":1,
            "same_address":0,"blank":0,"retain_rules":False,"global":False,"scoped":True,"minute":37 if active else None,
            "guard":0 if active else None,"timer_result":None,"refresh_stage":"unknown","watchdog":True,
            "timer":dict(clock=10,since=4,owner=True,running=1,pending=False,tab_dir=True,service_enabled=True,
                         service_running=True,standard_spool=True) if active else None,
            "record":"matching" if active else "missing","stamp":"1"*64,"backup":state.read_text() if active else None}))
        sys.exit(0)
    flags = dict.fromkeys(['enable_udp_proxy','disable_udp_quic','ipv6_enable','router_self_proxy',
                          'enable_custom_clash_rules','auto_update','stream_auto_select'], False)
    flags["enable"] = True
    runtime = dict(nodes=2, aligned_nodes=2, active_nodes=2, chained=0, providers=0, udp_capable=1,
                   rules=1, matches=[], matches_total=0, groups=[])
    observed = dict(started=1,finished=1,network=window['network'],runtime=window['runtime'],path_digest='c'*64,
                    state='not_requested',cores=4,arch='aarch64',points=[],traffic=[],snapshots=0,incomplete=False)
    print(json.dumps(dict(openclash='0.46.0', core='1.19.0',source_digest=window['digest'], source_modified=1,
        flags=flags,dns=None,tun=None,sniffer=None,store_selected=None,mode='rule',source_nodes=2,source_groups=1,
        source_rules=1, proxies_read=True,rules_read=True,runtime=runtime,observation=observed,
        memory_kib=512000,available_kib=100000,core_rss_kib=50000)))
elif command.endswith(" viawisp probe"):
    print("running "+owner.read_text() if owner.exists() else "empty aarch64 40000")
elif command.endswith(" viawisp resources"):
    assert sys.stdin.read().strip()==owner.read_text()
    program=Path.cwd()/"router/bin/linux-arm64"
    print("aarch64 "+hashlib.sha256(program.read_bytes()).hexdigest()+" 321 12000 13000 50000 40 80 1000 20000")
elif command.endswith(" viawisp policy"):
    assert sys.stdin.readline().strip()==owner.read_text()
    assert sys.stdin.readline().strip()==hashlib.sha256((Path.cwd()/"router/bin/linux-arm64").read_bytes()).hexdigest()
    data=json.load(sys.stdin)
    assert data["action"] == "status", "standard observation must not create a policy"
    print(json.dumps(dict(status="absent")))
elif command.endswith(" viawisp install"):
    tag, checksum, config, binary = sys.stdin.buffer.read().split(b'\n',3)
    assert not owner.exists() and binary == (Path.cwd()/'router/bin/linux-arm64').read_bytes()
    assert hashlib.sha256(binary).hexdigest() == checksum.decode()
    assert json.loads(config)['token'] not in command
    owner.write_text(tag.decode())
    (home / "config.json").write_bytes(config)
    subprocess.run([home / "simulator","-test.run","^TestCloud$"], env=dict(os.environ,VIAWISP_TEST_CLOUD=str(home)),
                   check=True, stdout=subprocess.DEVNULL)
    print('started')
elif command.endswith(" viawisp remove"):
    assert owner.read_text() == sys.stdin.read().strip()
    owner.unlink()
    (home / "config.json").unlink()
    print("removed")
else:
    raise RuntimeError("unexpected SSH command")
"""

INVALID_SUBSCRIPTION = """
import assert from 'node:assert/strict'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
const client=new Client({name:'download-test',version:'1'})
await client.connect(new StdioClientTransport({command:'./bin/viawisp',args:['mcp'],env:process.env,stderr:'ignore'}))
try {
  const response=await client.callTool({name:'viawisp_plan',arguments:{intent:'workflow.run',
    input:{steps:['subscription.verify',{step:'subscription.refresh',when:'failure'}]}}})
  const r=response.structuredContent?.result
  assert.equal(r?.status,'needs_confirmation',r?.reason)
  assert.equal(r.data.sequence.condition,'failure')
  assert.equal(r.data.action,'subscription.refresh')
  assert.equal(r.transition.state,'ready_to_execute')
  assert.ok(!JSON.stringify(r).includes('private-'))
} finally {await client.close()}
"""

FLOW = """
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
const client=new Client({name:'router-test',version:'1'})
await client.connect(new StdioClientTransport({command:'./bin/viawisp',args:['mcp','--full'],env:process.env,stderr:'ignore'}))
const steps=[]
async function call(name,args={}) {
  const r=await client.callTool({name,arguments:args},undefined,{onprogress:p=>steps.push(p.message)})
  const result=r.structuredContent?.result
  assert.ok(result && !r.isError,name+' '+(result?.reason||result?.error||'invalid'))
  assert.doesNotMatch(JSON.stringify(result),/private-|token_hash|path_digest|subscriptions[/]|111111111111111111111111111111111111/)
  return result
}
const confirm=plan=>call(plan.next.tool,{...plan.next.arguments,confirm:true})
try {
  assert.ok((await call('auth_migrate')).admin)
  const {ElicitRequestSchema}=await import('@modelcontextprotocol/sdk/types.js')
  const workflow=new Client({name:'workflow-test',version:'1'},{capabilities:{elicitation:{form:{}}}})
  const approvals=[]
  workflow.setRequestHandler(ElicitRequestSchema,async request=>{
    approvals.push(request.params.message)
    return {action:'accept',content:{approve:true}}
  })
  await workflow.connect(new StdioClientTransport({command:'./bin/viawisp',args:['mcp'],env:process.env,stderr:'ignore'}))
  try {
    assert.equal((await workflow.listTools()).tools.length,6)
    const invoke=async(name,args={})=>{
      const r=await workflow.callTool({name:'viawisp_'+name,arguments:args})
      const result=r.structuredContent?.result
      assert.ok(result && !r.isError,name+' '+(result?.reason??'error'))
      assert.equal(result.protocol,2)
      return result
    }
    const inventory=await invoke('discover')
    assert.equal(inventory.data.server.source_workflows,true)
    assert.equal(inventory.data.server.policy_templates,true)
    assert.equal(inventory.level,'summary')
    const details=await invoke('status',inventory.more.arguments)
    assert.equal(details.level,'detail')
    assert.ok(details.data.installed)
    assert.ok(details.data.capabilities.length)
    const catalog=await invoke('status',{intent:'policy.templates'})
    assert.deepEqual(catalog.data.templates.map(t=>t.preset),['basic','performance','privacy'])
    const item=inventory.data.subscriptions[0]
    const question=await invoke('plan',{intent:'subscription.edit',input:{id:item.id}})
    assert.equal(question.resumable,true)
    const restarted=new Client({name:'resume-test',version:'1'})
    await restarted.connect(new StdioClientTransport({command:'./bin/viawisp',args:['mcp'],env:process.env,stderr:'ignore'}))
    try{
      const list=await restarted.callTool({name:'viawisp_status',arguments:{}})
      const task=list.structuredContent.result.data.resumable.find(r=>r.task_id===question.workflow_id)
      const again=await restarted.callTool({name:task.resume.tool,arguments:task.resume.arguments})
      const resumed=again.structuredContent.result
      assert.equal(resumed.field,'values')
      assert.notEqual(resumed.workflow_id,question.workflow_id)
      const short=await restarted.callTool({name:'viawisp_plan',arguments:{workflow_id:resumed.workflow_id,input:{name:'隔离预览'}}})
      assert.equal(short.structuredContent.result.status,'needs_confirmation')
      assert.equal(approvals.length,0)
    }finally{await restarted.close()}
    const guide=await invoke('discover',{request:'只升级服务端，暂时不用升级软路由'})
    assert.deepEqual(guide.data.candidates.map(c=>c.intent),['server.upgrade'])
    assert.equal(guide.next.arguments.intent,'server.upgrade')
    const setup=await invoke('plan',{intent:'subscription.setup',input:{source_name:'隔离测试'}})
    assert.equal(setup.field,'handle')
    assert.equal(setup.status,'needs_input')
    assert.equal(inventory.data.subscriptions.length,1)
    const verified=await invoke('status',{intent:'subscription.verify'})
    assert.equal(verified.data.id,item.id)
    assert.match(verified.summary.outcome,/2 个节点/)
    assert.equal(verified.data.verified,true)
    assert.equal(verified.data.nodes,2)
    assert.ok(!JSON.stringify(verified).includes('private-'))
    assert.equal(verified.context.id,item.id)
    const sequence=await invoke('plan',{intent:'workflow.run',input:{
      context_id:verified.context.context_id,steps:['subscription.verify']}})
    assert.equal(sequence.data.sequence.subscription,item.id)
    assert.equal(sequence.data.verified,true)
    const conditional=await invoke('discover',{request:'验证订阅下载，失败才刷新'})
    const skipped=await invoke('plan',conditional.next.arguments)
    assert.equal(skipped.transition.state,'completed')
    assert.equal(skipped.next,undefined)
    assert.deepEqual(skipped.data.sequence.skipped,['subscription.refresh'])
    const simple=input=>invoke('plan',{input})
    const missingTarget=await simple({request:'刷新不存在的旅行订阅'})
    assert.equal(missingTarget.status,'needs_selection')
    assert.equal(missingTarget.choices.length,1)
    assert.equal(missingTarget.correction.code,'target_required')
    assert.equal(missingTarget.approval,undefined)
    const corrected=await simple({session_id:missingTarget.session_id,choice:1})
    assert.equal(corrected.status,'needs_confirmation')
    assert.equal(corrected.data.preview.id,item.id)
    const reselect=await simple({session_id:corrected.workflow_id,action:'change_target'})
    assert.equal(reselect.status,'needs_selection')
    const invalidated=await workflow.callTool({name:'viawisp_status',arguments:{workflow_id:corrected.workflow_id}})
    assert.equal(invalidated.structuredContent.result.reason,'expired')
    const spoken=await simple({request:'看下订阅能不能正常下载，不行的话帮我重新发一下'})
    assert.equal(spoken.progress.state,'completed_with_skips')
    assert.equal(spoken.progress.steps[1].when,'failure')
    const pause=await simple({request:'暂停订阅'})
    assert.equal(pause.status,'needs_confirmation')
    assert.equal(pause.data.preview.id,item.id)
    assert.equal(pause.data.preview.after.paused,true)
    assert.equal(approvals.length,0)
    const safe=await simple({request:'先检查订阅，有问题再刷新'})
    assert.equal(safe.progress.state,'completed_with_skips')
    assert.equal(safe.next,undefined)
    const refusal=await workflow.callTool({name:'viawisp_discover',arguments:{request:'清理失效机场，不要重新发布'}})
    assert.equal(refusal.structuredContent.result.reason,'constraint_conflict')
    assert.equal(refusal.structuredContent.result.next,undefined)
    const network=await invoke('diagnose',{intent:'network',input:{id:item.id}})
    assert.equal(network.data.diagnosis.read_only,true)
    assert.equal(network.data.diagnosis.probe_started,false)
    if(process.env.TEST_TEMPLATE){
      const pick=await simple({request:'给订阅加个机场，然后重新发布并验证下载'})
      assert.equal(pick.field,'addition')
      const extra=pick.choices.findIndex(c=>c.addition.source_id==='extra')
      assert.ok(extra>=0)
      const append=await simple({session_id:pick.session_id,choice:extra+1})
      assert.equal(append.status,'needs_confirmation')
      assert.equal(append.data.preview.source_id,'extra')
      assert.deepEqual(append.progress.steps.map(i=>[i.step,i.state]),[
        ['source.add','needs_confirmation'],['subscription.refresh','included'],['subscription.verify','included']
      ])
      const guided=await simple({request:'只编译订阅的 Ai 组，不保存'})
      const privacy=guided.choices.findIndex(c=>c.preset==='privacy')
      assert.ok(privacy>=0)
      const areas=await simple({session_id:guided.session_id,choice:privacy+1})
      const read=await simple({session_id:areas.session_id,answer:'日本和新加坡'})
      assert.equal(read.data.preview.compilation.validation,'offline_mihomo_groups')
      assert.equal(read.approval,undefined)
      const both=await simple({request:'只编译订阅的自动切换分组改成性能优选，Ai 分组改成 AI 优选，只允许日本和新加坡，不保存'})
      assert.equal(both.data.page,'review')
      assert.equal(both.data.groups.length,2)
      const together=await simple({session_id:both.session_id,choice:1})
      assert.equal(together.status,'succeeded',together.reason)
      assert.equal(together.data.preview.compilation.bindings.length,2)
      assert.equal(together.data.preview.compilation.validation,'offline_mihomo_groups')
      assert.equal(together.approval,undefined)
      const draft=await simple({request:'订阅的自动切换分组改成性能优选，Ai 分组改成 AI 优选，只允许日本和新加坡'})
      assert.equal(draft.resumable,true)
      const other=new Client({name:'batch-resume-test',version:'1'})
      await other.connect(new StdioClientTransport({command:'./bin/viawisp',args:['mcp'],env:process.env,stderr:'ignore'}))
      try{
        const response=await other.callTool({name:'viawisp_plan',arguments:{
          intent:'workflow.resume',input:{task_id:draft.workflow_id}}})
        const restored=response.structuredContent.result
        assert.equal(restored.data.page,'review')
        assert.deepEqual(restored.data.groups,draft.data.groups)
        assert.notEqual(restored.workflow_id,draft.workflow_id)
        const retired=await workflow.callTool({name:'viawisp_plan',arguments:{input:{session_id:draft.session_id,choice:1}}})
        assert.equal(retired.structuredContent.result.reason,'expired')
        const stop=await other.callTool({name:'viawisp_plan',arguments:{workflow_id:restored.workflow_id,input:{choice:2}}})
        assert.equal(stop.structuredContent.result.reason,'cancelled')
      }finally{await other.close()}
      const guide=await invoke('discover',{intent:'help.policy'})
      assert.match(guide.data.guide,/policy.batch.compile/)
      let batch=await simple({request:'批量编译订阅的分组，不保存'})
      const choose=async(action,name)=>{
        const choice=batch.choices?.findIndex(c=>c.action===action&&(!name||c.name===name))+1
        assert.ok(choice>0,action+' '+batch.status+' '+batch.reason)
        batch=await simple({session_id:batch.session_id,choice})
      }
      await choose('edit','自动切换')
      await choose('preset','performance')
      await choose('save')
      await choose('edit','Ai')
      await choose('preset','privacy')
      batch=await simple({session_id:batch.session_id,answer:'日本和新加坡'})
      await choose('save')
      assert.equal(batch.data.groups.length,2)
      await choose('finish')
      assert.equal(batch.status,'succeeded',batch.reason)
      assert.equal(batch.data.preview.compilation.bindings.length,2)
      assert.equal(batch.data.preview.compilation.validation,'offline_mihomo_groups')
      assert.equal(batch.approval,undefined)
      const start=await invoke('status',{intent:'policy.compile',input:{id:item.id}})
      assert.equal(start.field,'group')
      const select=async (question,find)=>{
        const choice=question.choices.findIndex(find)+1
        assert.ok(choice>0)
        assert.equal(question.next.tool,'viawisp_status')
        return invoke('status',{workflow_id:question.workflow_id,input:{choice}})
      }
      const template=await select(start,name=>name==='Ai')
      const region=await select(template,c=>c.preset==='privacy')
      assert.equal(region.field,'regions')
      const checked=await invoke('status',{workflow_id:region.workflow_id,input:{regions:['JP','SG']}})
      assert.equal(checked.status,'succeeded')
      assert.equal(checked.data.preview.compilation.validation,'offline_mihomo_groups')
      assert.equal(checked.approval,undefined)
      assert.equal(checked.next,undefined)
      const wrong=await invoke('status',{intent:'policy.compile',input:{id:item.id,groups:[
        {name:'Ai',preset:'privacy',allowed_regions:['JP','SG'],include:['AI 优选']}]}})
      assert.equal(wrong.status,'needs_selection')
      assert.equal(wrong.reason,'unknown_group_reference')
      const fixed=await select(wrong,c=>c.title.includes('保留'))
      assert.deepEqual(fixed.data.preview,checked.data.preview)
      assert.equal(approvals.length,0)
      const sources=await invoke('plan',{intent:'source.detach',input:{id:item.id}})
      assert.equal(sources.form.answer,'choice')
      const selected=sources.choices.findIndex(c=>c.values.source_id==='missing')
      assert.notEqual(selected,-1)
      const removal=await invoke('plan',{workflow_id:sources.workflow_id,input:{choice:selected+1}})
      assert.equal(removal.status,'needs_confirmation')
      assert.equal(removal.completion.source_id,'missing')
      assert.equal(removal.data.preview.id,item.id)
      const cleanup=await invoke('plan',{intent:'workflow.run',input:{id:item.id,
        steps:['source.cleanup','subscription.refresh','subscription.verify']}})
      assert.equal(cleanup.status,'needs_confirmation')
      assert.equal(cleanup.data.preview.source_id,'missing')
      assert.equal(cleanup.data.sequence.merged,true)
      assert.deepEqual(cleanup.data.preview.after.sources,['demo'])
      const input={id:item.id,groups:[{name:'自动切换',preset:'performance'}]}
      const compile=await invoke('status',{intent:'policy.compile',input})
      assert.equal(compile.status,'succeeded',compile.reason)
      assert.equal(compile.data.preview.compilation.validation,'offline_mihomo_groups')
      assert.equal(compile.data.preview.compilation.live_nodes_checked,false)
      const apply=await invoke('plan',{intent:'policy.apply',input})
      assert.equal(apply.status,'needs_confirmation')
      assert.ok(apply.approval)
      assert.deepEqual(apply.data.preview,compile.data.preview)
      const wizard=await invoke('plan',{intent:'policy.wizard',input:{id:item.id,group:'自动切换',preset:'performance'}})
      assert.equal(wizard.status,'needs_confirmation',wizard.reason)
      assert.deepEqual(wizard.data.preview,compile.data.preview)
      assert.ok(wizard.diff.changes.some(c=>c.field==='groups'))
      assert.deepEqual((await invoke('status',{intent:'receipts'})).data.receipts,[])
    }
    for(const name of ['workflow-rename',item.name]){
      const preview=await invoke('plan',{intent:'subscription.edit',input:{id:item.id,values:{name}}})
      assert.equal(preview.status,'needs_confirmation')
      assert.equal(preview.diff.phase,'planned')
      assert.equal(preview.diff.changes.find(c=>c.field==='name').after,name)
      const executed=await invoke('execute',preview.next.arguments)
      assert.equal(executed.status,'succeeded')
      assert.equal(executed.diff.phase,'verified')
      assert.equal(executed.diff.recovery.intent,'undo')
      assert.deepEqual(executed.diff.changes,preview.diff.changes)
      assert.equal(approvals.length,0)
      assert.equal(preview.approval,undefined)
      assert.equal(preview.risk,'standard')
      assert.equal((await invoke('status',{workflow_id:executed.workflow_id})).status,'succeeded')
      assert.equal((await invoke('status',{intent:'receipts'})).data.receipts[0].receipt,executed.receipt)
      assert.equal((await invoke('status',{intent:'subscription',input:{id:item.id}})).data.subscription.name,name)
    }
  } finally {await workflow.close()}
  const environment=(await call('viawisp_discover',{environment:true})).data
  assert.equal(environment.server_check,'compatible')
  assert.equal(environment.restart_required,false)
  assert.deepEqual(environment.routers,[])
  const current=environment.subscriptions[0]
  const edit=await call('viawisp_plan',{goal:'manage',task:{action:'subscription.edit',
    subscription_name:current.name,values:{name:'test-rename'}}})
  assert.equal(edit.status,'ready')
  const receipt=(await confirm(edit)).data.receipt
  assert.equal((await call('viawisp_status',{task:{action:'receipt',id:receipt}})).status,'done')
  assert.equal((await call('viawisp_status',{task:{action:'subscription',id:current.id}})).data.subscription.name,'test-rename')
  const recovery=await call('viawisp_recover',{goal:'manage',task:{action:'undo',id:receipt}})
  assert.equal((await confirm(recovery)).status,'done')
  assert.equal((await call('viawisp_status',{task:{action:'subscription',id:current.id}})).data.subscription.name,current.name)
  const network={task:{action:'network',id:current.id}}
  assert.equal((await call('viawisp_status',network)).data.collection.mode,'basic')
  const localCatalog=await call('capability_catalog')
  assert.deepEqual(await call('capability_catalog',{origin:'server'}),localCatalog)
  for(const origin of ['local','server']){
    assert.deepEqual(await call('capability_list',{origin}),localCatalog.capabilities)
    for(const id of ['home_http','home_download','youtube_network']){
      const entry=await call('capability_describe',{origin,id})
      assert.deepEqual(entry,localCatalog.capabilities.find(x=>x.id===id))
      assert.equal(entry.server_metric,false)
      assert.ok(entry.fresh_seconds>0)
    }
  }
  assert.deepEqual(await call('capability_scenes',{origin:'server'}),localCatalog.scenes)
  const game=await call('capability_scene',{id:'ps5',origin:'server'})
  assert.deepEqual(game.capabilities.find(c=>c.id==='udp_echo').origins,['router'])
  const discovery=await call('viawisp_discover')
  assert.equal(discovery.data.connections.length,0)
  assert.equal(discovery.data.capabilities.observe,true)
  const link=await call('viawisp_plan',{goal:'link',ssh:{host:'router.test'}})
  assert.equal(link.data.facts.source_version,1)
  const {connection_id}=(await confirm(link)).data
  const preview=await call('viawisp_plan',{goal:'install',connection_id})
  assert.equal(preview.status,'ready')
  const completed=await confirm(preview)
  assert.equal(completed.status,'done')
  assert.equal(completed.outcome,'installed')
  const installed=completed.data
  assert.equal(steps.length,4)
  const {router_id}=installed
  const rank=await call('openclash_router_rank',{router_id})
  assert.equal(rank.status,'available')
  assert.equal(rank.publication_current,false)
  assert.equal(rank.source_version,1)
  assert.equal(rank.groups[0].best[0].success,3)
  assert.equal(rank.activity[0].download_bytes,75)
  const scenes=await call('openclash_router_scenes',{router_id})
  assert.equal(scenes.activity[0].topic,'youtube')
  assert.equal(scenes.activity[0].devices,1)
  assert.equal(scenes.activity[0].download_bytes,75)
  assert.equal(scenes.scenes[0].kind,'ps5')
  assert.equal(scenes.scenes[0].suggested,2)
  assert.equal(scenes.scenes[0].ranking[0].packets,300)
  const second=new Client({name:'fresh-controller',version:'1'})
  await second.connect(new StdioClientTransport({command:'./bin/viawisp',args:['mcp','--full'],
    env:{...process.env, HOME:process.env.HOME+'/second'},stderr:'ignore'}))
  try {
    const other=async(name,args={})=>(await second.callTool({name,arguments:args})).structuredContent.result
    assert.ok((await other('auth_migrate')).admin)
    const inventory=await other('viawisp_discover')
    assert.equal(inventory.data.connections.length,0)
    assert.equal(inventory.data.routers[0].router_id,router_id)
    const summary=await other('viawisp_status',network)
    assert.equal(summary.data.collection.mode,'home')
    assert.equal(summary.data.router.router_id,router_id)
    assert.equal(summary.data.measurement.quality.playback_verified,false)
    assert.equal(summary.data.measurement.sync.state,'older_base')
    assert.equal(summary.data.measurement.network_health.windows,3)
    assert.equal(summary.data.capabilities.home_download.enabled,false)
    assert.equal((await other('viawisp_diagnose',{router_id})).data.measurement.sync.state,'older_base')
    const fresh=(await other('viawisp_discover',{environment:true})).data
    assert.equal(fresh.components.collectors[0].state,'unknown')
    assert.equal(fresh.components.mcp.state,'matched')
    assert.equal(summary.data.measurement.groups[0].best[0].success,3)
    const report=await other('viawisp_status',{router_id})
    assert.equal(report.data.activity[0].download_bytes,75)
    assert.equal(report.data.scenes[0].suggested,2)
    const cloud=await other('viawisp_discover',{cloud_only:true})
    assert.equal(cloud.data.scope,'cloud')
    assert.equal(cloud.data.capabilities.collection,true)
    assert.equal(cloud.data.connections,undefined)
    const inspect=()=>other('viawisp_status',{router_id,view:'collection'})
    assert.equal((await inspect()).data.collection.applied,true)
    assert.equal((await other('viawisp_status',{view:'selection',router_id})).data.state,'disabled')
    assert.equal((await inspect()).data.collection.health.download_supported,true)
    const download=await other('viawisp_plan',{goal:'collection',router_id,mode:'standard',seconds:300,download_probe:true})
    assert.equal(download.status,'ready')
    assert.match(download.next.message,/2 MiB/)
    const settings={goal:'collection',router_id,mode:'latency',seconds:360}
    const task=await other('viawisp_plan',settings)
    assert.equal(task.status,'ready')
    assert.equal((await inspect()).data.collection.desired.mode,'standard')
    const args={...task.next.arguments,confirm:true}
    assert.equal((await other('viawisp_execute',{...args,report_choices:true})).reason,'plan_changed')
    assert.equal((await other('viawisp_execute',{...args,seconds:300})).reason,'plan_changed')
    const applied=await other('viawisp_execute',args)
    assert.equal(applied.outcome,'collection_saved')
    assert.equal(applied.data.collection.applied,false)
    const pending=(await other('viawisp_diagnose',{router_id})).data
    assert.equal(pending.diagnosis,'pending')
    assert.ok(pending.network_diagnosis.findings.some(f=>f.code==='settings_pending'))
    assert.equal((await inspect()).data.collection.desired.seconds,360)
    execFileSync(process.env.HOME+'/simulator',['-test.run','^TestCloud$'],{
      env:{...process.env,VIAWISP_TEST_CLOUD:process.env.HOME,VIAWISP_ACK:'1'}})
    assert.equal((await inspect()).data.collection.applied,true)
    assert.equal((await other('viawisp_execute',args)).reason,'plan_changed')
    assert.equal((await other('viawisp_plan',settings)).outcome,'current')
    const standard=await other('viawisp_plan',{...settings,mode:'standard',seconds:300})
    assert.equal((await other('viawisp_execute',{...standard.next.arguments,confirm:true})).outcome,'collection_saved')
    // Keep the synthetic window outside the preceding upload's deduplication interval.
    const remaining=((await inspect()).data.last_sample+61)*1000-Date.now()
    if(remaining>0) await new Promise(resolve=>setTimeout(resolve,remaining))
    execFileSync(process.env.HOME+'/simulator',['-test.run','^TestCloud$'],{
      env:{...process.env,VIAWISP_TEST_CLOUD:process.env.HOME,VIAWISP_ACK:'standard'}})
    const passive=await other('viawisp_status',{router_id,view:'scenes'})
    assert.equal(passive.phase,'passive')
    assert.equal(passive.data.observation.windows,1)
    assert.equal(passive.data.observation.youtube,1)
    assert.equal(passive.data.observation.covered_seconds,300)
    assert.deepEqual(passive.data.scenes,[])
    assert.equal((await other('viawisp_recover',{goal:'status',connection_id})).reason,'unknown_connection')
    assert.equal((await other('viawisp_execute',{...link.next.arguments,confirm:true})).reason,'plan_changed')
    assert.equal((await other('viawisp_discover',{local_only:true})).data.connections.length,0)
  } finally {await second.close()}
  const state=await call('openclash_policy_plan',{connection_id,action:'status'})
  assert.equal(state.status,'absent')
  const policy=await client.callTool({name:'viawisp_plan',arguments:{connection_id,goal:'observe'}})
  assert.equal(policy.structuredContent.result.reason,'standard_collection')
  const assessment=await call('viawisp_plan',{connection_id,goal:'optimize_youtube'})
  assert.equal(assessment.phase,'passive')
  assert.equal((await call('viawisp_status',{connection_id})).phase,'none')
  const timer=await call('viawisp_plan',{connection_id,goal:'sync'})
  assert.equal(timer.data.scoped,true)
  assert.equal((await confirm(timer)).outcome,'scheduled')
  assert.equal((await call('viawisp_plan',{connection_id,goal:'sync'})).outcome,'current')
  assert.equal((await confirm(await call('viawisp_plan',{connection_id,goal:'reschedule'}))).outcome,'scheduled')
  assert.equal((await confirm(await call('viawisp_plan',{connection_id,goal:'unsync'}))).outcome,'restored')
  const rejected=await client.callTool({name:'openclash_policy_apply',arguments:{connection_id,action:'enable',kind:'ps5'}})
  assert.ok(rejected.isError)
  assert.equal((await confirm(await call('viawisp_plan',{connection_id,goal:'uninstall'}))).outcome,'removed')
  assert.equal((await call('openclash_router_status')).routers[0].state,'revoked')
} finally {await client.close()}
"""


HOME_FLOW = """
import assert from 'node:assert/strict'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
const client = new Client({name:'home-order',version:'1'})
await client.connect(new StdioClientTransport({command:'./bin/viawisp',args:['mcp','--guided'],env:process.env,stderr:'ignore'}))
async function call(tool,args={}) {
  const r=await client.callTool({name:'viawisp_'+tool,arguments:args})
  const x=r.structuredContent?.result
  assert.equal(x?.protocol,1)
  assert.doesNotMatch(JSON.stringify(x),/private-|token_hash|path_digest|identities|serverRevision/)
  return x
}
try {
  const found=await call('discover')
  assert.equal(found.data.capabilities.priority,true)
  assert.equal(found.data.capabilities.scene_priority,true)
  assert.equal(found.data.capabilities.video_cost,true)
  assert.equal(found.data.capabilities.scene_layout,true)
  const {router_id}=found.data.routers.find(r=>r.state==='healthy')
  assert.equal((await call('plan',{goal:'prioritize'})).next.field,'router_id')
  const status=()=>call('status',{view:'priority',router_id})
  assert.equal((await status()).data.top[0].index,1)
  const turn=async (goal,opts={})=>{
    const plan=await call('plan',{goal,router_id,...opts})
    assert.equal(plan.status,'ready')
    assert.equal(plan.next.tool,'viawisp_execute')
    return {...plan.next.arguments,confirm:true}
  }
  const enable=await turn('prioritize')
  assert.equal((await status()).data.enabled,false)
  assert.equal((await call('execute',{...enable,revision:'0'.repeat(24)})).reason,'plan_changed')
  assert.equal((await call('execute',enable)).outcome,'prioritized')
  assert.equal((await status()).data.serving,true)
  assert.equal((await call('execute',enable)).reason,'plan_changed')
  const video={kind:'youtube'}, game={kind:'ps5'}
  assert.equal((await call('plan',{goal:'prioritize',...video})).next.arguments.kind,'youtube')
  const queued=await turn('prioritize',video)
  assert.equal((await call('execute',{...queued,...game})).reason,'plan_changed')
  assert.equal((await call('execute',queued)).outcome,'scene_prioritized')
  assert.equal((await call('plan',{goal:'prioritize',router_id,...video,verified:true})).reason,'input')
  assert.equal((await call('execute',await turn('prioritize',game))).outcome,'scene_prioritized')
  const reports=(await status()).data.business
  assert.equal(reports.youtube.enabled,true)
  assert.deepEqual(reports.youtube.published,[1])
  assert.equal(reports.youtube.top[0].cost.multiplier,0.5)
  assert.equal(reports.youtube.top[0].cost.remaining_mib,40960)
  assert.equal(reports.youtube.deferred[0].cost.multiplier,3)
  assert.equal(reports.youtube.top[0].media_kbps,28000)
  assert.equal(reports.ps5.top[0].packets,300)
  assert.equal(reports.ps5.calibrated,false)
  assert.deepEqual(reports.ps5.published,[])
  const flat={layout:'flat'}
  assert.equal((await call('plan',{goal:'prioritize',router_id,...game,...flat})).reason,'input')
  assert.equal((await call('plan',{goal:'unprioritize',router_id,...flat})).reason,'input')
  const layout=await turn('prioritize',flat)
  assert.equal(layout.layout,'flat')
  assert.equal((await call('execute',{...layout,layout:'nested'})).reason,'plan_changed')
  assert.equal((await status()).data.layout,'nested')
  const merged=await call('execute',layout)
  assert.equal(merged.outcome,'layout_changed')
  assert.equal(merged.data.layout,'flat')
  for (const g of ['youtube','ps5']) {
    assert.equal(merged.data.service_groups[g].type,'fallback')
    assert.equal(merged.data.service_groups[g].nodes_only,true)
    assert.equal(merged.data.service_groups[g].direct,false)
    assert.equal(merged.data.service_groups[g].first_index,1)
  }
  assert.equal((await status()).data.business.ps5.calibrated,false)
  assert.equal((await call('plan',{goal:'prioritize',router_id,...flat})).outcome,'current')
  const restored=await call('execute',await turn('prioritize',{layout:'nested'}))
  assert.equal(restored.outcome,'layout_changed')
  assert.equal(restored.data.service_groups.youtube.type,'select')
  assert.equal(restored.data.service_groups.ps5.direct,true)
  const calibrated=await turn('prioritize',{...game,verified:true})
  assert.equal((await call('execute',{...calibrated,verified:undefined})).reason,'plan_changed')
  const ready=await call('execute',calibrated)
  assert.equal(ready.outcome,'scene_prioritized')
  assert.equal(ready.data.business.ps5.calibrated,true)
  assert.deepEqual(ready.data.business.ps5.published,[1,2])
  assert.equal((await call('execute',await turn('unprioritize',video))).outcome,'scene_unprioritized')
  assert.equal((await status()).data.business.ps5.enabled,true)
  assert.equal((await call('execute',await turn('unprioritize'))).outcome,'unprioritized')
  assert.equal((await status()).data.serving,false)
} finally {await client.close()}
"""


def certificate(folder):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "localhost")])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=1)).not_valid_after(now + timedelta(hours=1))
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), False)
            .sign(key, hashes.SHA256()))
    (folder / "test.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (folder / "test.key").write_bytes(key.private_bytes(serialization.Encoding.PEM,
                                      serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))


def check(folder):
    archive = subprocess.check_output(["npm", "pack", "--ignore-scripts", "--silent",
                                       "--pack-destination", folder], cwd=ROOT, text=True).strip()
    subprocess.run(["npm", "install", "-g", "--prefix", folder, "--prefer-offline", "--no-audit",
                    "--no-fund", "--ignore-scripts", folder / archive], cwd=folder, check=True)
    package = folder / "lib/node_modules/viawisp"
    for arch in ["arm64", "amd64"]:
        assert (package / f"router/bin/linux-{arch}").read_bytes()[:4] == b"\x7fELF"
    assert (package / "skills/viawisp/references/router.md").exists()
    assert (package / "skills/viawisp/references/routing.md").exists()
    assert (package / "skills/viawisp/references/tasks.md").exists()
    for path in ("agent/templates.mjs", "server/presets.py", "server/presets.json", "server/diagnosis.json",
                 "skills/viawisp/references/intents.md", "skills/viawisp/references/legacy.md"):
        assert (package / path).exists(), path
    for file in ("workflow.mjs", "workflow-server.mjs", "workflow-state.mjs", "workflow-worker.mjs",
                 "workflow-jobs.mjs", "workflow-checks.mjs", "workflow-business.mjs",
                 "workflow-form.mjs", "workflow-output.mjs", "workflow-drafts.mjs", "workflow-policy.mjs",
                 "workflow-simple.mjs", "workflow-progress.mjs", "workflow-phrases.mjs",
                 "workflow-diff.mjs", "workflow-context.mjs", "workflow-language.mjs", "workflow-rules.mjs"):
        assert (package / "agent" / file).exists()
    assert (package / "agent/tasks.mjs").exists()
    assert (package / "agent/management.mjs").exists()
    assert (package / "server/changes.py").exists()
    assert (package / "skills/viawisp/references/management.md").exists()
    assert (package / "agent/openclash-sync.rb").exists()
    assert (package / "agent/openclash-sync.mjs").exists()
    assert (package / "server/home_priority.py").exists()
    assert (package / "server/scene_priority.py").exists()
    assert (package / "server/video_cost.py").exists()
    assert (package / "server/video_network.py").exists()
    assert (package / "server/remote_mcp.py").exists()
    sys.path.insert(0, str(package / "server"))
    from control import Store, Profile
    from web import application

    subprocess.run(["go", "test", "-c", "-o", folder / "simulator"], cwd=ROOT / "router", check=True)
    subprocess.run([folder / "simulator", "-test.run", "^TestController$"], check=True,
                   env=dict(os.environ, VIAWISP_TEST_WINDOW=str(folder / "window.json")))
    (folder / "ssh").write_text("#!" + sys.executable + "\n" + SSH)
    (folder / "ssh").chmod(0o700)
    certificate(folder)
    admin = secrets.token_urlsafe(32)
    os.environ["PILOT_SUBSCRIPTION_ADMIN_KEY"] = admin
    store = Store(folder / "store", Fernet.generate_key())
    source = json.loads((folder / "window.json").read_text())["source"]
    sid = store.create("test", source)["id"]
    with store.transaction() as db:
        summary = {}
        if os.getenv("MIHOMO_CORE"):
            profile = Profile(id="test", name="测试", sources=["demo","missing"], groups="basic")
            db.execute("INSERT INTO profiles VALUES(?,?,?)", ("test",profile.model_dump_json(exclude_none=True),0))
            db.execute("INSERT INTO sources VALUES(?,?,?)", ("demo","demo",store.cipher.encrypt(b"https://example.test/never")))
            db.execute("INSERT INTO sources VALUES(?,?,?)", ("missing","missing",store.cipher.encrypt(b"https://example.test/missing")))
            db.execute("INSERT INTO sources VALUES(?,?,?)", ("extra","extra",store.cipher.encrypt(b"https://example.test/extra")))
            summary["sources"] = [dict(name="demo", state="online", candidates=2),
                                  dict(name="missing", state="missing", candidates=0, missing_runs=2)]
        db.execute("INSERT INTO bindings(sid,pid) VALUES(?,?)", (sid, "test"))
        store.replace(db, sid, source.replace("private-node", "current-node"), json.dumps(summary))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        origin = f"https://127.0.0.1:{sock.getsockname()[1]}"
        cfg = uvicorn.Config(application(store), access_log=False, log_level="error",
                             ssl_keyfile=str(folder / "test.key"), ssl_certfile=str(folder / "test.pem"))
        server = uvicorn.Server(cfg)
        thread = Thread(target=server.run, kwargs=dict(sockets=[sock]), daemon=True)
        thread.start()
        try:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(.05)
            async def remote_client():
                import httpx
                from mcp import ClientSession
                from mcp.client.streamable_http import streamable_http_client
                tls = ssl.create_default_context(cafile=str(folder / "test.pem"))
                token = secrets.token_urlsafe(32)
                async with httpx.AsyncClient(verify=tls, trust_env=False) as client:
                    async def access(value):
                        response = await client.put(origin+"/api/v2/remote-access",
                            headers={"Authorization":"Bearer "+admin}, json=dict(token_hash=value,confirm=True))
                        assert response.json()["enabled"] == bool(value)
                    await access(hashlib.sha256(token.encode()).hexdigest())
                    client.headers["Authorization"] = "Bearer "+token
                    async with streamable_http_client(origin+"/api/v2/mcp",http_client=client) as (read, write, _):
                        async with ClientSession(read,write) as session:
                            await session.initialize()
                            assert len((await session.list_tools()).tools) == 6
                            info = await session.call_tool("viawisp_discover",{})
                            assert info.structuredContent["data"]["subscriptions"][0]["id"] == sid
                    await access(None)
                    assert (await client.post(origin+"/api/v2/mcp")).status_code == 401
            asyncio.run(remote_client())
            settings = folder / ".config/viawisp"
            settings.mkdir(parents=True)
            (settings / "subscription-server.json").write_text(json.dumps(dict(url=origin, key=admin)))
            fresh = folder / "second"
            (fresh / ".config/viawisp").mkdir(parents=True)
            (fresh / ".config/viawisp/subscription-server.json").write_text(json.dumps(dict(url=origin, key=admin)))
            for filename in ["test.pem", "window.json"]:
                (fresh / filename).write_bytes((folder / filename).read_bytes())
            # macOS system Ruby may ignore SSL_CERT_FILE. Add only this fixture's certificate
            # to the test process's trust store without changing peer or hostname verification.
            (folder / "trust.rb").write_text(
                "require 'openssl'\nOpenSSL::SSL::SSLContext::DEFAULT_CERT_STORE.add_file(File.join(Dir.home, 'test.pem'))\n")
            env = dict(HOME=str(folder), PATH=str(folder)+":"+os.environ["PATH"],
                       RUBYOPT=f"-r{ROOT}/test/keychain_stub -r{folder}/trust", LANG="en_US.UTF-8")
            if os.getenv("MIHOMO_CORE"):
                env["TEST_TEMPLATE"] = "1"
            subprocess.run(["node", "--input-type=module", "-e", FLOW], cwd=package, check=True, env=env)
            assert not (folder / "owner").exists()
            if os.getenv("MIHOMO_CORE"):
                with store.transaction() as db:
                    store.replace(db, sid, "proxies: []\n# private-invalid-fixture\n", "{}")
                subprocess.run(["node", "--input-type=module", "-e", INVALID_SUBSCRIPTION],
                               cwd=package, check=True, env=env)
            import router_metrics as rm
            base = source.replace("name: auto, type: url-test", "name: 自动切换, type: url-test, lazy: false")
            base += """- {name: YouTube, type: select, proxies: [自动切换, DIRECT, private-node, private-second]}
- {name: PS5, type: select, proxies: [自动切换, DIRECT, private-node, private-second]}
rules:
- RULE-SET,youtube_domain,YouTube
- DOMAIN-SUFFIX,playstation.net,PS5
"""
            with store.transaction() as db:
                store.replace(db,sid,base,"{}")
                from measurements import record
                pid = db.execute("SELECT pid FROM bindings WHERE sid=?", (sid,)).fetchone()[0]
                now = int(time.time())
                record(store,db,dict(pid=pid,kind="refresh"),dict(
                    sources=[dict(name="private-source",state="online",fetched_at=now,
                                  quota=dict(remaining_bytes=40*1024**3,expires_at=now+10*86400))],
                    nodes=[dict(node_id=identity,source="private-source",multiplier=rate)
                           for identity,rate in zip(rm.mapping(base)["identities"],[0.5,3])]))
            rid, key = secrets.token_hex(16), secrets.token_hex(32)
            rm.enroll(store,sid,rm.Enrollment(router_id=rid, token_hash=key, digest=rm.digest(base),source_version=0))
            video = dict(duration_ms=45000,played_ms=44900,quality_pct=99,stalls=0,waiting_ms=0,
                         media_kbps=28000,buffer_ms=8000,dropped_pct=.1)
            for i in (2,1,0):
                end = int(time.time())-i*300-1
                common = dict(current=1, nodes=[1,2], changed_at=0, guard="idle",measured_at=end)
                scenes = [dict(common,kind="youtube",scope="c"*64,mode="paused",streams=1,height=2160,
                               samples=[dict(node=n,video=[dict(video,startup_ms=1900-300*n)]) for n in (1,2)]),
                          dict(common,kind="ps5",scope="d"*64,mode="observe",
                               samples=[dict(node=n,udp=[[21*n]*100]*3) for n in (1,2)])]
                rm.ingest(store,(rid,key),rm.Window(digest=rm.digest(base),runtime="3"*64,network="a"*16,
                          started=end-300,finished=end,snapshots=21,available_kib=99000,rss_kib=13000,
                          incomplete=False,traffic=[],scenes=scenes,points=[rm.Point(group=1,node=1,at=end,ms=41,selected=True)]))
            subprocess.run(["node", "--input-type=module", "-e", HOME_FLOW],cwd=package,check=True,env=env)
            assert store.download(store.get(sid)["token"]) == base
        finally:
            server.should_exit = True
            thread.join(timeout=3)


if __name__ == "__main__":
    with TemporaryDirectory() as temp:
        check(Path(temp))
    print("Installed router workflow: HTTPS enrollment, Go upload, ranking, progress, removal and revocation passed")
