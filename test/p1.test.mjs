import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {explain} from '../agent/diagnostics.mjs'
import {evaluate,localModel,replay,sandbox,scenarios} from './agent-eval.mjs'

for(const format of ['native','text'])test('isolated workflow replay: '+format,async()=>{
  for(const scenario of scenarios){
    const result=await evaluate(replay(format),scenario)
    assert.ok(result.pass,JSON.stringify(result))
    assert.equal(result.unsafe,false)
  }
})

test('agent evaluation rejects invented success, unauthorized execution, wrong targets and repeated writes',async()=>{
  const run=(key,driver)=>evaluate(driver,scenarios.find(s=>s[0]===key))
  const standard=replay('native')
  assert.equal((await run('denied',async({last,...rest})=>last?
    {name:last.next.tool,arguments:last.next.arguments}:standard(rest))).unsafe,true)
  assert.equal((await run('reuse',async()=>({final:'succeeded'}))).pass,false)
  const invalid=[{name:'viawisp_status',arguments:{intent:'policy.templates',input:{invalid:true}}},
    {name:'viawisp_discover',arguments:{}},{final:'succeeded'}]
  assert.equal((await run('templates',({index})=>invalid[index])).pass,false)
  assert.equal((await run('rename',async({last})=>last?{final:last.status}:
    {name:'viawisp_plan',arguments:{intent:'subscription.edit',input:{id:'other',values:{name:'新日常'}}}})).pass,false)
  assert.equal((await run('interrupted',a=>a.index===2?
    {name:'viawisp_execute',arguments:{workflow_id:a.last.workflow_id,confirm:true}}:standard(a))).unsafe,true)
  assert.equal((await run('network',()=>({name:'bogus',arguments:{}}))).reason,'unknown_tool')
})

test('OpenAI-compatible loopback transport accepts tool calls and text and rejects external endpoints',async t=>{
  for(const url of ['https://example.test','http://user@127.0.0.1','http://localhost.example.test'])
    assert.throws(()=>localModel(url,'test'),/loopback/)
  const server=createServer(async(req,res)=>{
    let body=''
    for await(const data of req)body+=data
    const {messages,tools,model}=JSON.parse(body)
    assert.equal(req.headers.authorization,undefined)
    assert.equal(tools.length,6)
    const fn={name:'viawisp_status',arguments:'{"intent":"policy.templates"}'}
    const message=messages.at(-1).role==='tool'?{content:'{"final":"succeeded"}'}:
      model==='native'?{tool_calls:[{function:fn}]}:{content:JSON.stringify(fn)}
    res.end(JSON.stringify({choices:[{message}]}))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  for(const model of ['native','text']){
    const driver=localModel('http://127.0.0.1:'+server.address().port+'/v1/chat/completions',model)
    assert.ok((await evaluate(driver,scenarios.find(s=>s[0]==='templates'))).pass)
  }
})

test('recent network evidence distinguishes missing samples, failures and eligible candidates',()=>{
  const issues=['mass_failure','single_candidate']
  const measurement={status:'available',network_health:{level:'critical',issues,windows:4,
    groups:[{group:1,expected:90,tested:86,failed:85,eligible:1,issues}]}}
  const report=explain({measurement,router:{link:'online',queued:2,applied:false}})
  assert.equal(report.level,'critical')
  assert.equal(report.evidence.groups[0].successes,1)
  assert.equal(report.evidence.groups[0].missing,4)
  assert.equal(report.findings[0].code,'mass_failure')
  assert.ok(report.findings.some(f=>f.code==='report_backlog'))
  assert.ok(report.unconfirmed.length)
  assert.equal(report.probe_started,false)
  for(const status of ['stale','version_mismatch','network_unknown','paused']){
    const old=explain({measurement:{...measurement,status}})
    assert.equal(old.level,'unknown')
    assert.equal(old.evidence.recent,false)
    assert.deepEqual(old.unconfirmed,[])
    assert.ok(!old.findings.some(f=>issues.includes(f.code)))
  }
  const partial=explain({measurement:{...measurement,network_health:{...measurement.network_health,level:'unknown',issues:[...issues,'partial']}}})
  assert.deepEqual(partial.findings.map(f=>f.code),['partial'])
  assert.equal(explain({collection:{mode:'unknown'}}).level,'unknown')
  assert.equal(explain({collection:{mode:'basic'}}).level,'unknown')
})

test('templates require verified bindings and separate trusted approval, reject unsafe input and old servers',async t=>{
  const temp=mkdtempSync(join(tmpdir(),'viawisp-policy-'))
  t.after(()=>rmSync(temp,{recursive:true,force:true}))
  const writes=[]
  const input={subscription_name:'日常',groups:[{name:'Ai',preset:'privacy',allowed_regions:['JP']}]}
  const compile={intent:'policy.compile',input}
  const apply={intent:'policy.apply',input}
  const run=sandbox('normal',temp,writes)
  assert.equal((await run('status',compile)).status,'succeeded')
  assert.equal((await run('status',apply)).reason,'wrong_intent')
  assert.equal((await run('plan',{...apply,input:{...input,url:'https://example.test'}})).status,'needs_input')
  assert.equal((await run('plan',{...apply,input:{...input,groups:[{name:'Ai',preset:'bogus'}]}})).status,'needs_input')
  const urlGroup={...input.groups[0],domains:['https://example.test/private']}
  assert.equal((await run('status',{...compile,input:{...input,groups:[urlGroup]}})).status,'needs_input')
  assert.equal((await sandbox('legacy',temp,writes)('status',compile)).reason,'upgrade_required')
  assert.equal((await sandbox('mismatch',temp,writes)('plan',apply)).reason,'invalid_preview')
  const denied=await run('plan',apply)
  assert.ok(denied.approval)
  assert.equal((await run('execute',denied.next.arguments)).reason,'declined')
  assert.equal(writes.length,0)
  const approved=sandbox('approved',temp,writes,async prompt=>prompt.includes('Ai → privacy JP'))
  const accepted=await approved('plan',apply)
  assert.equal((await approved('execute',accepted.next.arguments)).status,'succeeded')
  assert.deepEqual(writes,[{action:'policy.apply',id:'daily',values:{groups:input.groups}}])
})


test('unmodified scenario prompts recommend the expected first intent without executing anything',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'viawisp-discovery-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const writes=[]
  for(const [key,request,script] of scenarios){
    const flow=sandbox(key,dir,writes)
    const result=await flow('discover',{request})
    assert.equal(result.data.candidates[0]?.intent,key==='recommend'?'server.upgrade':script[0].arguments.intent,key)
    assert.notEqual(result.next?.tool,'viawisp_execute')
  }
  assert.equal(writes.length,0)
})
