import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { policyRequest, scenesRequest, registerPolicy } from '../agent/openclash-policy.mjs'
import { EventEmitter } from 'node:events'
import { mediaMeter, measureVideos } from '../agent/openclash-playback.mjs'
import { z } from 'zod'

const router_id='d'.repeat(32)
const digest='a'.repeat(64)
const info={ssh:{host:'test.invalid'},service:'https://cloud.test',router_id,subscription_id:'demo',process:{binary_matches:true}}
const data={state:'healthy',digest,publication_current:false,source_version:12,measured_at:900,scenes:[],activity:[]}
const settings={youtube:{nodes:[1,2],height:2160,streams:2}}
const request={connection_id:'c'.repeat(24),action:'prepare',options:settings}

test('policy confirmation is bound to the exact device, operation, nodes, active source and router preview',async()=>{
  const backup='a'.repeat(24)
  const calls=[]
  const invoke=async input=>{
    calls.push(input)
    if(input.action==='status')return {status:'configured',state:'ready',backup,routes:[
      {kind:'youtube',mode:'observe',current:1,expected:1,previous:0,nodes:[1,2],changed_at:0,cooldown_seconds:0,event:'prepared'}]}
    if(input.revision) return {status:'prepared',backup,secret:'private-value'}
    return {status:'ready',revision:'b'.repeat(24),digest,secret:'private-value'}
  }
  const call=(operation,args,extra)=>policyRequest({args,operation,info,notify:()=>{},query:async()=>data,invoke,...extra})
  const plan=await call('policy_plan',request)
  assert.equal(plan.next.kind,'confirm')
  assert.equal(plan.next.tool,'openclash_policy_apply')
  assert.equal((await call('policy_apply',plan.next.arguments)).reason,'confirmation_required')
  const confirm={...plan.next.arguments,confirm:true}
  for(const fields of [{options:{youtube:{...settings.youtube,nodes:[2,1]}}},{action:'remove',options:undefined},{connection_id:'1'.repeat(24)}]){
    assert.equal((await call('policy_apply',{...confirm,...fields})).reason,'plan_changed')
  }
  assert.equal((await call('policy_apply',confirm,{info:{...info,router_id:'f'.repeat(32)}})).reason,'plan_changed')
  assert.equal((await call('policy_apply',confirm,{query:async()=>({...data,digest:'f'.repeat(64)})})).reason,'changed')
  assert.equal((await call('policy_apply',confirm,{info:{...info,process:null}})).reason,'collector_version')
  assert.equal(calls.filter(c=>c.revision).length,0)
  const applied=await call('policy_apply',confirm)
  assert.equal(applied.status,'prepared')
  assert.equal(calls.filter(c=>c.revision).length,1)
  assert.doesNotMatch(JSON.stringify([plan,applied]),/private-|secret|digest/)
})

test('MCP rejects unbounded targets, arbitrary commands and omitted confirmation',()=>{
  const schemas={}
  registerPolicy({register:(action,desc,fields)=>{schemas[action]=z.strictObject(fields)}})
  for (const input of [{...request,command:'command'}, {...request,options:{youtube:{...settings.youtube,nodes:[1,1]}}},
    {...request,options:{youtube:{...settings.youtube,nodes:[1,2,3,4,5]}}}, {...request,options:{youtube:{...settings.youtube,height:240}}}]){
    assert.equal(schemas.plan.safeParse(input).success,false)
  }
  assert.equal(schemas.apply.safeParse({...request,revision:'a'.repeat(24)}).success,false)
  assert.ok(schemas.plan.safeParse(request).success)
})

test('scenes resolve only mapped safe names and do not expose raw controller metadata',async()=>{
  const scene={kind:'ps5',guard:'busy',mode:'auto',current:1,changed_at:0,nodes:[1,2],measured_at:900,batches:1,height:null,streams:null,
    ranking:[{source_index:2,eligible:true,packets:300,median_ms:50,p95_ms:70,jitter_p95_ms:4,loss_pct:0,private:'private-id'}],
    best:2,suggested:2,reason:'improved',target:'private-target'}
  const req={args:{include_names:true},service:info.service,found:info,query:async()=>({...data,scenes:[scene]})}
  const out=await scenesRequest({...req,names:async()=>({digest,nodes:['A','https://private-url']})})
  assert.equal(out.scenes[0].ranking[0].name,'名称已隐藏')
  assert.equal(out.scenes[0].guard,'busy')
  assert.doesNotMatch(JSON.stringify(out),/private-|digest/)
  assert.equal((await scenesRequest({...req,names:async()=>({digest:'f'.repeat(64)})})).status,'blocked')
})

test('playback checks each independent route, enforces the byte budget and discards a partial comparison',async t=>{
  const home=mkdtempSync(join(tmpdir(),'vw-watch-'))
  t.after(()=>rmSync(home,{force:true,recursive:true}))
  const calls=[]
  const launch={home,plan:settings.youtube,ids:['aaaaaaaaaaa','bbbbbbbbbbb'],notify:()=>{},
    bridge:async(ssh,index,budget,signal,work)=>{budget.remaining-=500;return work(index)},
    play:async(proxy,ids,height,verify)=>{await verify();return ids.map(()=>({height}))},
    invoke:async(action,data)=>{calls.push([action,data]);return {status:action==='witness'?'verified':'recorded'}}}
  const result=await measureVideos(launch)
  assert.equal(result.download_bytes,1000)
  assert.deepEqual(calls.map(c=>c[0]),['witness','witness','record'])
  assert.doesNotMatch(JSON.stringify(calls),/aaaaaaaaaaa|bbbbbbbbbbb/)
  await assert.rejects(measureVideos({...launch,invoke:async()=>({status:'blocked'})}),/unverified_media/)
  await assert.rejects(measureVideos({...launch,bridge:async(ssh,i,b)=>{b.remaining=0;throw Error('over')}}),/over/)
  await assert.rejects(measureVideos(launch),/budget/)
})

test('a private SSH bridge binds only the per-node loopback port and stops at the byte limit',async t=>{
  const {writeFileSync}=await import('node:fs')
  const {spawnSync}=await import('node:child_process')
  const dir=mkdtempSync(join(tmpdir(),'vw-mock-ssh-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  writeFileSync(join(dir,'ssh'),`#!${process.execPath}
const fs=require('node:fs')
const argv=process.argv.slice(2)
if (!argv.includes('-oStrictHostKeyChecking=yes') || argv.at(-1)!=='router.invalid') process.exit(2)
const control=argv[argv.indexOf('-S')+1]
if (argv.includes('-M')) {
  fs.writeFileSync(control,'control')
  setInterval(()=>{},300)
} else {
  if (!fs.existsSync(control) || argv[argv.indexOf('-W')+1]!=='127.0.0.1:39821') process.exit(3)
  process.stdin.pipe(process.stdout)
}
`,{mode:0o700})
  const exercise=`
    import {mediaBridge} from './agent/ssh.mjs'
    import {connect} from 'node:net'
    import assert from 'node:assert/strict'
    import {existsSync} from 'node:fs'
    const target={host:'router.invalid'}
    const work=proxy=>new Promise((resolve,reject)=>{
      const url=new URL(proxy)
      assert.equal(url.hostname,'127.0.0.1')
      const socket=connect(Number(url.port),url.hostname,()=>socket.write('abcdef'))
      socket.once('data',bytes=>{socket.destroy();resolve(bytes.toString())})
      socket.once('close',()=>resolve('closed'))
      socket.once('error',reject)
    })
    const budget={remaining:12}
    assert.equal(await mediaBridge(target,1,budget,undefined,work),'abcdef')
    assert.equal(budget.remaining,6)
    await assert.rejects(mediaBridge(target,1,budget,undefined,work))
    assert.equal(budget.remaining,0)
    await assert.rejects(mediaBridge(target,4,budget,undefined,work))
  `
  const res=spawnSync(process.execPath,['--input-type=module','-e',exercise],{encoding:'utf8',timeout:10000,
    env:{HOME:dir,PATH:dir+':'+process.env.PATH}})
  assert.equal(res.status,0,res.stderr)
})

test('meter counts only encoded YouTube media traffic for the page and exposes a bounded rate',()=>{
  const client=new EventEmitter()
  let now=0
  const measure=mediaMeter(client,()=>now)
  const response=(requestId,url,extra={})=>client.emit('Network.responseReceived',
    {requestId,response:{url,status:206,...extra}})
  const send=(requestId,encodedDataLength=1000000)=>client.emit('Network.dataReceived',{requestId,encodedDataLength})
  const url='https://r1.googlevideo.com/videoplayback?signature=private'
  now=1000
  response('a','https://notgooglevideo.com/videoplayback')
  response('b',url,{status:403})
  response('c',url,{fromDiskCache:true})
  response('d','https://r1.googlevideo.com/metadata')
  for(const name of 'abcd') send(name)
  assert.deepEqual(measure(),{})
  response('e',url)
  send('e')
  send('e',-10)
  client.emit('Network.loadingFinished',{requestId:'e'})
  send('e')
  response('f',url)
  send('f',500000)
  client.emit('Network.requestWillBeSent',{requestId:'f'})
  send('f')
  now=2000
  assert.deepEqual(measure(),{media_kbps:6000})
})

test('video preflight exposes only verified billing values and rechecks them before a write',async()=>{
  const quote={multiplier:3,state:'low',remaining_mib:920,expires_at:1900000000,
    daily_mib:28,allowance_mib:84,fetched_at:1799990000,private:'private-token'}
  const prices=[{index:1,cost:{...quote}},{index:2,cost:{...quote,multiplier:1}}]
  const run=(operation,args)=>policyRequest({args,operation,info,notify:()=>{},
    invoke:async input=>{
      assert.equal(input.revision,undefined)
      return {status:'ready',revision:'b'.repeat(24),digest}
    },
    query:async requested=>{
      assert.deepEqual(requested,[1,2])
      return {...data,video_costs:prices}
    }})
  const plan=await run('policy_plan',request)
  assert.match(plan.next.message,/3 倍/)
  assert.match(plan.next.message,/920 MiB/)
  assert.match(plan.next.message,/预算紧张/)
  assert.equal(plan.video_costs[0].cost.daily_mib,28)
  assert.doesNotMatch(JSON.stringify(plan),/private-token/)
  prices[0].cost.multiplier=5
  const stale=await run('policy_apply',{...plan.next.arguments,confirm:true})
  assert.equal(stale.reason,'plan_changed')
  prices.reverse()
  assert.equal((await run('policy_plan',request)).reason,'changed')
})
