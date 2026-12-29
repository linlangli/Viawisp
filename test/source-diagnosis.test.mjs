import {Readable} from "node:stream"
import {localCheck,localAgent} from "../agent/source-local.mjs"
import test from 'node:test'
import assert from 'node:assert/strict'
import {comparison,routerCheck,sourceDiagnosis,diagnosisInput} from '../agent/source-diagnosis.mjs'
import {conflict} from '../agent/workflow-rules.mjs'
import {httpReason} from '../agent/source-trace.mjs'
import {requiresApproval} from '../agent/workflow-approval.mjs'
import {recommend} from '../agent/workflow-guide.mjs'
import {execFileSync} from 'node:child_process'
import {routerScript} from '../agent/openclash-router.mjs'

const router={router_id:'c'.repeat(32),owner:'owner',ssh:{host:'example.org'}}
const address='https://example.org/feed?private-key'
const input={source_name:'demo',connection_id:'a'.repeat(24)}
const signal=new AbortController().signal
function fixture(){
  const calls=[]
  const ctx={item:{name:'sample',id:'one',pid:'p'},auth:{url:'https://server.test'},
    block:(reason)=>({reason}),done:(data,message)=>({data,message}),stage:(message,data,apply)=>({message,data,apply}),
    call:async command=>({'profile list':[{id:'p',sources:['d']}],'source list':[{id:'d',name:'demo'}],doctor:{source_diagnosis:1}})[command],
    run:async (cmd,{data})=>{
      calls.push(data)
      assert.deepEqual(cmd,['source','diagnosis'])
      const result=!data.confirm?{name:'demo',revision:'1'.repeat(64)}:{checked_at:42,
        server:{first_status:403,http_status:403,stage:'http',response:'html',attempts:1,redirects:0,
          usable_format:false,client:'mihomo',user_agent:'mihomo/1.2.3',error:'source_access',body:address}}
      return {structuredContent:{result}}
    }}
  return {ctx,calls}
}

test('single-source plans are scoped and never expose the address or perform publication',async()=>{
  const {ctx,calls}=fixture()
  const plan=await sourceDiagnosis(ctx,{source_name:'demo'})
  assert.equal(calls.length,1)
  assert.ok(!calls[0].confirm)
  assert.equal(requiresApproval('source.diagnose',{},input),true)
  const report=await plan.apply(signal)
  assert.match(report.message,/403/)
  assert.equal(report.data.server.error,'source_access')
  assert.equal(report.data.home,undefined)
  assert.doesNotMatch(JSON.stringify([plan,report,calls]),/private-key/)
  assert.equal((await sourceDiagnosis(ctx,{source_name:'other'})).reason,'source_missing')
  assert.equal(diagnosisInput.safeParse({source_name:address}).success,false)
  assert.equal(conflict('source.diagnose',{...input,forbid:['router']}).effect,'router')
})
test('paired diagnosis rechecks ownership, uses private input and preserves missing evidence',async()=>{
  const {ctx,calls}=fixture()
  let linked=router
  const deps={link:async()=>linked,read:async()=>address,check:async(r,url,ua)=>{
    assert.equal(r,router);assert.equal(url,address);assert.equal(ua,'mihomo/1.2.3');return 200
  }}
  const plan=await sourceDiagnosis(ctx,input,deps)
  const report=await plan.apply(signal)
  assert.equal(report.data.comparison,'server_denied_home_http_ok')
  assert.match(calls[1].url_digest,/^[a-f0-9]{64}$/)
  assert.doesNotMatch(JSON.stringify([plan,report,calls]),/private-key/)
  const changed=await sourceDiagnosis(ctx,input,deps)
  linked=undefined
  assert.equal((await changed.apply(signal)).reason,'context_changed')
  assert.equal((await sourceDiagnosis(ctx,input,deps)).reason,'link_required')
  assert.equal(comparison(200,undefined),'unknown')
  assert.equal(comparison(403,403),'same_status')
  assert.equal(comparison(302,200),'different_status')
})
test('router uses fixed command, stdin only, rejects curl config injection and unexpected output',async()=>{
  let sent=0
  const send=async(ssh,cmd,stdin)=>{
    sent++
    assert.ok(!cmd.includes(address))
    assert.ok(cmd.includes('--config -')&&!cmd.includes('--location'))
    assert.ok(stdin.includes(address))
    return '403'
  }
  const check=url=>routerCheck(router,url,'mihomo/1.0',signal,send)
  assert.equal(await check(address),403)
  for(const invalid of [address+'\nurl=foo',address+'"',address+'\\','https://user@test.org','http://test.org'])
    assert.equal(await check(invalid),undefined)
  assert.equal(sent,1)
  assert.equal(await routerCheck(router,address,'mihomo/1',signal,async()=>address),undefined)
  for(const code of [401,403,404,410,429,503])assert.match(httpReason(code),new RegExp(String(code)))
})


test('wizard only initiates a probe when explicitly requested and preserves both labels',()=>{
  const env={service:true,permission:'admin',subscriptions:[{name:'日常',id:'one'},{name:'备用',id:'two'}]}
  const pick=text=>recommend(text,env,k=>k==='source.diagnose'?'plan':'status').candidates
  assert.deepEqual(pick('单独诊断「日常」的机场「示例」')[0].input,{id:'one',source_name:'示例'})
  for(const text of ['检查机场健康度','为什么机场访问受限','不要单独诊断机场 demo','单独诊断机场 demo 并刷新订阅'])
    assert.ok(!pick(text).some(c=>c.intent==='source.diagnose'))
})

test('router arm checks owner before consuming curl config and outputs only status',()=>{
  const command=routerScript('source-check')
  execFileSync('sh',['-n','-c',command])
  // Stand-ins for ownership and transport. No SSH or external network.
  const script=command.replace('case "$1" in',`
    owned() { return 0; }
    running() { return 0; }
    cat() { echo owner; }
    curl() {
      IFS= read -r line
      [ "$line" = "fixture" ] || exit 2
      printf 403
    }
    case "$1" in`)
  const run=owner=>execFileSync('sh',['-c',script],{input:owner+'\nfixture\n',encoding:'utf8'})
  assert.equal(run('owner'),'403')
  assert.throws(()=>run('wrong'))
})

test('an unmatched private link is never sent to the home device',async()=>{
  const {ctx}=fixture()
  const plan=await sourceDiagnosis(ctx,input,{link:async()=>router,read:async()=>address,
    check:async()=>assert.fail('must not contact the source')})
  ctx.run=async()=>({isError:true,structuredContent:{result:{error:'API v2 HTTP 409 (source_mismatch)'}}})
  const response=await plan.apply(signal)
  assert.equal(response.reason,'source_mismatch')
  assert.doesNotMatch(JSON.stringify(response),/private-key/)
})

test('local diagnosis only requests the privately supplied address, never invokes a server probe or SSH',async()=>{
  const {ctx,calls}=fixture()
  const action={source_name:'demo',local:true}
  const choice=recommend('用本机网络诊断「日常」的机场「demo」',
    {service:true,permission:'admin',subscriptions:[{id:'one',name:'日常'}]},()=> 'plan').candidates[0]
  assert.deepEqual(choice.input,{id:'one',...action})
  let count=0
  const deps={
    read:async(s,local)=>{assert.ok(local);return address},
    link:async()=>assert.fail('no router'),
    local:async url=>{assert.equal(url,address);count++;return {http_status:403,response:'html'}}
  }
  assert.equal((await sourceDiagnosis(ctx,{...input,local:true},deps)).reason,'constraint_conflict')
  const plan=await sourceDiagnosis(ctx,action,deps)
  assert.equal(count,0)
  assert.equal(plan.data.local_only,true)
  assert.equal(requiresApproval('source.diagnose',{},action),true)
  const answer=await plan.apply(signal)
  assert.equal(count,1)
  assert.equal(answer.data.local.http_status,403)
  assert.equal(answer.data.address_verified,false)
  assert.equal(calls.length,1)
  assert.ok(!calls[0].confirm)
  assert.doesNotMatch(JSON.stringify([plan,calls,answer]),/private-key/)
  const cancelled=await sourceDiagnosis(ctx,action,{...deps,read:async()=>{throw Error()}})
  assert.equal((await cancelled.apply(signal)).reason,'private_input_unavailable')
  assert.equal(count,1)
})

test('local GET validates YAML without exposing the URL, headers, fixtures or following redirects',async()=>{
  assert.match(localAgent,/^mihomo\/[0-9.]+$/)
  for(const [code,content,body,expected] of [
    [200,'text/plain','proxies: [{name: private-node, type: direct}]',true],
    [200,'text/html','<html>private-block</html>',false],
    [403,'text/html','denied',undefined],[302,'text/plain','',undefined]
  ]){
    let requests=0
    const trace=await localCheck(address,signal,(url,options,callback)=>{
      requests++
      assert.equal(options.headers['User-Agent'],localAgent)
      assert.equal(options.rejectUnauthorized,true)
      assert.equal(options.agent,false)
      const stream=Readable.from([Buffer.from(body)])
      callback(Object.assign(stream,{statusCode:code,headers:{'content-type':content,location:address}}))
      return stream
    })
    assert.equal(requests,1)
    assert.equal(trace.http_status,code)
    assert.equal(trace.usable_format,expected)
    assert.doesNotMatch(JSON.stringify(trace),/private-|example.org/)
  }
  for(const target of ['https://127.0.0.1','https://[::1]','http://example.org','https://10.0.0.1'])
    await assert.rejects(localCheck(target,signal,()=>assert.fail('non-public address')))
})
