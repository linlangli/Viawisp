import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {connectivity} from '../agent/openclash-connectivity.mjs'

test('network overlay is scoped, idempotent and reversible, even after subscription refresh',()=>{
  const code=`
    state={'host'=>'cloud.test','resolvers'=>['1.1.1.1','8.8.8.8']}
    original={'dns'=>{'enable'=>true,'nameserver'=>['1.1.1.1']},'proxy-groups'=>[{'name'=>'Final'}],'rules'=>['MATCH,Final']}
    output=ViawispOverlay.render(original.to_yaml,state)
    raise unless ViawispOverlay.render(output,state)==output
    data=YAML.safe_load(output)
    raise unless data['rules'].first=='DOMAIN,cloud.test,Viawisp service'
    raise unless data['proxy-groups'].last['hidden'] && data['dns']['nameserver-policy']['cloud.test']==state['resolvers']
    data['rules'] << 'MATCH,DIRECT'
    original['rules'] << 'MATCH,DIRECT'
    raise unless YAML.safe_load(ViawispOverlay.render(data.to_yaml,state,true))==original
    data['rules'].shift
    begin
      ViawispOverlay.transform(data,state,true)
      abort 'configuration drift ignored'
    rescue RuntimeError
    end
    %w[127.0.0.1 10.0.0.1 0.0.0.0 198.18.2.3 192.168.1.1 01.1.1.1].each { |ip| raise if ViawispNetwork.public_v4?(ip) }
  `
  execFileSync('ruby',['-r','./agent/openclash-network.rb','-r','./agent/openclash-overlay.rb','-e',code])
})

test('network change requires an unchanged approval and an observed direct selection',async()=>{
  const state={service:'https://cloud.test',connection_id:'a'.repeat(24),router_id:'b'.repeat(32),subscription_id:'test'}
  const args={action:'connectivity'}
  let revision='a'.repeat(64), writes=0
  const send=async(target,[op,host,owner,stamp])=>{
    assert.equal(host,'cloud.test')
    if(op==='plan_enable')return {status:'ready',revision,hosts:2,resolvers:['1.1.1.1','8.8.8.8']}
    assert.equal(stamp,revision)
    writes++
    return {status:'installed',direct:false,backup:'c'.repeat(24)}
  }
  const call=extra=>connectivity(state,{...args,...extra},null,()=>{},send)
  const plan=await call()
  assert.equal(plan.status,'ready')
  const approval={confirm:true,revision:plan.next.arguments.revision}
  revision='f'.repeat(64)
  assert.equal((await call(approval)).reason,'changed')
  assert.equal(writes,0)
  revision='a'.repeat(64)
  assert.equal((await call(approval)).reason,'unverified')
  assert.equal(writes,1)
})

test('router backup, rollback on failed verification and explicit restore keep the original profile',t=>{
  const dir=mkdtempSync(join(tmpdir(),'vw-overlay-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=part=>readFileSync('agent/openclash-'+part+'.rb','utf8')
  // Rewrite the original /tmp paths before inserting dir, which may itself start with /tmp/.
  const src=[file('overlay'),file('network'),file('connectivity')].join('\n')
    .replaceAll('"/tmp/', '"'+dir+'/tmp/').replaceAll('/etc/',dir+'/etc/')
    .replaceAll('/tmp/lock/',dir+'/lock/').replace('File.stat(ROOT).uid.zero?', 'File.stat(ROOT).uid==Process.uid')
    .replace("IO.popen(['uci','-q','changes','openclash']", "IO.popen(['true']").replace('sleep 2','sleep 0')
    .replace('stat.uid.zero?', 'stat.uid==Process.uid')
  writeFileSync(join(dir,'job.rb'),src)
  writeFileSync(join(dir,'uci'),'#!/bin/sh\necho "'+dir+'/etc/openclash/config/home.yaml"\n',{mode:0o700})
  writeFileSync(join(dir,'sha256sum'),'#!/bin/sh\nexec shasum -a 256 "$@"\n',{mode:0o700})
  const code=`
    require 'fileutils'
    include ViawispNetwork
    FileUtils.mkdir_p(CORE+'/custom')
    FileUtils.mkdir_p(CORE+'/config')
    FileUtils.mkdir_p('etc/viawisp-collector')
    File.write('etc/viawisp-collector/owner','owner')
    File.write(HOOK,"#!/bin/sh\\nexit 0\\n")
    original=File.read(HOOK)
    path=CORE+'/home.yaml'
    raw={'dns'=>{'enable'=>true,'nameserver'=>['1.1.1.1','8.8.8.8']},'proxy-groups'=>[{'name'=>'Final'}],'rules'=>['MATCH,Final']}.to_yaml
    File.write(path,raw)
    File.write(CORE+'/config/home.yaml','unmodified')
    module OpenClash
      def self.uci(key); ViawispNetwork::CORE+'/config/home.yaml'; end
      def self.active_pid(path); 42; end
      def self.controller(*); {'mode'=>'rule'}; end
      def self.load_yaml(path); YAML.safe_load(File.read(path)); end
      def self.source_digest(path); ViawispNetwork.sha(File.read(path)); end
    end
    module ViawispNetwork
      def self.facts(config,*)
        init=%q{TMP_CONFIG_FILE="/tmp/yaml_config_tmp_$(uci -q get openclash.config.config_path | awk -F '/' '{print $5}' 2>/dev/null)"}+"\\n"+HOOK+' 2>/dev/null "$TMP_CONFIG_FILE"'
        overwrite = hook_info(init,File.read(HOOK),config)
        raise unless overwrite['layout']=='prefixed' && overwrite['argument']==1
        Hash.new(true).merge('managed'=>false,'proxy_count'=>0,'direct_count'=>0,'exit_lines'=>1,'overwrite'=>overwrite)
      end
      def self.check(*); {'hosts'=>1,'rows'=>[1,2].map{|i| {'node'=>true,'direct'=>true,'index'=>i}}}; end
      def self.controller_reload(*); true; end
      def self.live?(*); true; end
      def self.normal_https(*); $ok; end
    end
    File.chmod(0o700,HOOK)
    def call(op,stamp='-'); ViawispNetwork.apply(op,'cloud.test','owner',stamp,$helper||'helper'); end
    $ok=false
    plan=call('plan_enable')
    raise plan.inspect unless plan['status']=='ready'
    raise unless call('apply_enable','changed')['error']=='changed' && !File.exist?(ROOT)
    bad=call('apply_enable',plan['revision'])
    raise bad.inspect unless bad['error']=='rolled_back' && File.read(path)==raw && File.read(HOOK)==original
    $ok=true
    enabled=call('apply_enable',plan['revision'])
    raise enabled.inspect unless enabled['status']=='installed' && File.read(ROOT+'/before.yaml')==raw
    raise unless call('plan_enable')['status']=='current'
    # Simulate a native refresh replacing just the generated profile.
    before=File.read(HOOK)
    $helper='updated'
    File.write(path,raw.sub('MATCH,Final','DOMAIN,cloud.test,Final'))
    raise unless call('plan_enable')['error']=='incompatible'
    File.write(path,raw)
    fix=call('plan_enable')
    raise fix.inspect unless fix['repair'] && File.read(ROOT+'/overlay.rb')=='helper'
    raise unless call('apply_enable',plan['revision'])['error']=='changed'
    $ok=false
    failed=call('apply_enable',fix['revision'])
    raise failed.inspect unless failed['error']=='rolled_back' && File.read(ROOT+'/overlay.rb')=='helper' && File.read(path)==raw && File.read(HOOK)==before
    $ok=true
    repaired=call('apply_enable',fix['revision'])
    raise repaired.inspect unless repaired['status']=='installed' && File.read(ROOT+'/overlay.rb')=='updated'
    raise unless File.read(ROOT+'/repair-'+repaired['backup']+'/before.yaml')==raw && before==File.read(HOOK)
    raise unless call('plan_enable')['status']=='current'
    Dir.mkdir('tmp')
    %w[home.yaml yaml_config_tmp_home.yaml other.yaml yaml_config_tmp_other.yaml].each do |file|
      temp=ENV.fetch('HOME')+'/tmp/'+file
      File.write(temp,raw)
      ViawispOverlay.hook(temp)
      raise file unless File.read(temp)==(file.end_with?('home.yaml') ? File.read(path) : raw)
    end
    restored=call('apply_restore',call('plan_restore')['revision'])
    raise restored.inspect unless restored['status']=='restored' && File.read(HOOK)==original && File.read(path)==raw
    raise unless File.read(CORE+'/config/home.yaml')=='unmodified'
  `
  execFileSync('ruby',['-r','./job.rb','-e',code],{cwd:dir,env:{HOME:dir,PATH:dir+':'+process.env.PATH}})
})

test('managed repair requires a matching single-file timer and live source alignment',async()=>{
  const {managedRepairBinding}=await import('../agent/openclash-sync.mjs')
  const a={service:'https://cloud.test',subscription_id:'test'}
  const r={source_digest:'a'.repeat(64),flags:{enable:true},mode:'rule',proxies_read:true,rules_read:true,
    source_nodes:1,runtime:{nodes:1,active_nodes:1,aligned_nodes:1}}
  const s={enabled:true,scoped:true,global:false,watchdog:true,guard:0,backup:'b'.repeat(24),stamp:'d'.repeat(64),
    record:'matching',minutes:60,minute:3,timer:{service_enabled:true,service_running:true,owner:true,tab_dir:true,running:1}}
  const run=patch=>managedRepairBinding(a,r,a.service+'/subscriptions/'+'c'.repeat(43)+'.yaml',null,
    async(_,fields)=>{assert.equal(fields[0],'plan');assert.equal(fields[1],r.source_digest);return {...s,...patch}})
  assert.equal((await run({})).source,r.source_digest)
  for(const patch of [{record:'different'},{guard:2},{global:true},{backup:null},{reason:'drift'},{timer:null}])
    assert.equal(await run(patch),undefined)
  r.runtime.aligned_nodes=0
  assert.equal(await run({}),undefined)
})

test('owned overlay preserves the Google DoH profile and rejects unrelated proxy DNS',()=>{
  execFileSync('ruby',['-r','./lib/google_access.rb','-r','./agent/openclash-overlay.rb','-e',`
    state={'host'=>'cloud.test','resolvers'=>['1.1.1.1','8.8.8.8'],'system_proxy'=>true}
    raw={'dns'=>GoogleAccess.dns('Final'),'proxy-groups'=>[{'name'=>'Final'}],'rules'=>['MATCH,Final']}
    out=ViawispOverlay.render(raw.to_yaml,state)
    raise unless YAML.safe_load(ViawispOverlay.render(out,state,true))==raw
    raw['dns']['nameserver-policy']['+.example.test']=['system']
    begin
      ViawispOverlay.render(raw.to_yaml,state)
      abort 'foreign policy accepted'
    rescue RuntimeError
    end
  `])
})
