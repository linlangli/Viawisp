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
client.setRequestHandler(ElicitRequestSchema,async()=>{
  approvals++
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
  assert.equal(approvals,0)
  assert.doesNotMatch(JSON.stringify([plan,execute,current]),/private-|delivery_sha256|expected_edition|\.yaml\b/)
  process.stdout.write(JSON.stringify({receipt:current.receipt}))
}finally{await client.close()}
