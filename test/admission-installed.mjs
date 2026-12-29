// Isolated MCP client inside the loopback-only admission test container.
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {ElicitRequestSchema} from '@modelcontextprotocol/sdk/types.js'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
const client=new Client({name:'admission-test',version:'1'},{capabilities:{elicitation:{form:{}}}})
const id=process.argv[2]
assert.equal(process.cwd(),'/opt/installed')
assert.match(process.env.HOME,/^\/tmp\//)
let approvals=0
client.setRequestHandler(ElicitRequestSchema,async request=>{
  approvals++
  if(request.params.message.includes('source.diagnose'))return {action:'accept',content:{approve:true}}
  return {action:'decline'}
})
await client.connect(new StdioClientTransport({command:resolve('bin/viawisp'),args:['mcp'],env:process.env,stderr:'ignore'}))
try{
  const call=async(name,args)=>(await client.callTool({name:'viawisp_'+name,arguments:args})).structuredContent.result
  const quota=await call('status',{intent:'subscription.quota',input:{id}})
  assert.equal(quota.status,'succeeded',quota.reason)
  assert.equal(quota.data.sources[0].remaining_bytes,0)
  assert.ok(quota.data.sources[0].seconds_to_expiry<0)
  assert.ok(!quota.data.nodes)
  const health=await call('status',{intent:'subscription.health',input:{id}})
  assert.equal(health.status,'succeeded',health.message)
  assert.equal(health.data.history_available,true)
  assert.equal(health.data.download.state,'verified')
  assert.equal(health.data.read_only,true)
  assert.equal(health.data.probe_started,false)
  assert.doesNotMatch(JSON.stringify(health),/private-|delivery_sha256|expected_edition|\.yaml\b/)
  const diagnosis=await call('plan',{intent:'source.diagnose',input:{id,source_id:'nice'}})
  assert.equal(diagnosis.status,'needs_confirmation',JSON.stringify(diagnosis))
  assert.equal(diagnosis.risk,'high')
  assert.doesNotMatch(JSON.stringify(diagnosis),/private-|url_digest|revision|127\.0\.0\.1.*\/source/)
  // The isolated loopback fixture deliberately uses HTTP: active diagnostics
  // must reject that destination and still return a sanitized outcome.
  const inspected=await call('execute',diagnosis.next.arguments)
  assert.equal(inspected.status,'succeeded',JSON.stringify(inspected))
  assert.equal(inspected.data.server.error,'source_unavailable')
  assert.equal(inspected.data.server.usable_format,false)
  assert.doesNotMatch(JSON.stringify(inspected),/private-|url_digest|127\.0\.0\.1.*\/source/)
  assert.equal(health.data.sources[0].request_trace.http_status,200)
  const routing=await call('plan',{intent:'profile.patch',input:{id,values:{
    google_access:true,routing:{exact:{'accounts.google.com':'Ai'}}}}})
  assert.equal(routing.status,'needs_confirmation',routing.message)
  assert.equal(routing.risk,'high')
  assert.equal(routing.data.preview.after.routing.exact['accounts.google.com'],'Ai')
  assert.match(routing.diff.description,/accounts\.google\.com/)
  const label=await call('plan',{intent:'profile.patch',input:{id,values:{quota_label:{mode:'days'}}}})
  assert.equal(label.risk,'standard',label.reason)
  assert.equal(label.data.preview.after.quota_label.mode,'days')
  const plan=await call('plan',{intent:'source.add',input:{id,values:{source_id:'mixed'}}})
  assert.equal(plan.status,'needs_confirmation',plan.reason)
  assert.equal(plan.data.preview.preflight,true)
  const execute=await call('execute',plan.next.arguments)
  let current=execute
  for(let n=0;n<30&&current.status==='running';n++){
    await delay(300)
    current=await call('status',{workflow_id:plan.workflow_id})
  }
  assert.equal(current.status,'succeeded',current.reason)
  assert.equal(current.data.download_verified,true)
  assert.equal(current.data.source.passed,1)
  assert.equal(current.data.source.isolated,2)
  assert.equal(current.data.download.nodes,2)
  const review=await call('plan',{input:'只预览刷新订阅'})
  assert.equal(review.preview_only,true,review.message)
  assert.equal(review.next,undefined)
  const updated=await call('plan',{input:'检查订阅刷新是否正常'})
  assert.equal(updated.intent,'subscription.health',updated.message)
  assert.equal(updated.data.download.nodes,2)
  assert.equal(updated.data.publication.passed,2)
  assert.equal(updated.data.publication.cached_passed,0)
  const mixed=updated.data.sources.find(r=>r.name==='mixed')
  assert.equal(mixed.passed,1)
  assert.equal(mixed.isolated,2)
  assert.equal(mixed.latest_state,'online')
  assert.equal(mixed.success_pct_24h,100)
  assert.equal(mixed.contribution_pct,50)
  assert.equal(updated.next,undefined)
  assert.equal(approvals,1)
  assert.doesNotMatch(JSON.stringify([plan,execute,current]),/private-|delivery_sha256|expected_edition|\.yaml\b/)
  process.stdout.write(JSON.stringify({receipt:current.receipt}))
}finally{await client.close()}
