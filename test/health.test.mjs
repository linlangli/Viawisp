import test from 'node:test'
import assert from 'node:assert/strict'
import {sourceHealth,subscriptionHealth} from '../agent/subscription-health.mjs'
import {cloudSync,localSync} from '../agent/subscription-sync.mjs'

const now=Date.parse('2026-12-01T10:30:00Z')/1000
const date=at=>new Date(at*1000).toISOString()
const subscription={id:'demo',name:'日常',pid:'basic',paused:0,updated_at:date(now-600)}
const summary={passed:10,isolated:1,candidates:12,sources:[
  {name:'A',state:'online',tested:2,passed:2},{name:'B',state:'cache',tested:9,passed:8,fetch_error:'source_access'}]}
const stats={name:'B',observed_at:now-605,latest_state:'cache',last_success_at:now-84000,fetch_error:'source_access',
  cache_fetched_at:now-84000,same_error_failures:1,
  attempts_24h:3,successes_24h:1,success_pct_24h:33.33,consecutive_failures:2,pass_pct:88.89,previous_pass_pct:100,pass_delta_pp:-11.11}
const history={...subscription,sources:[stats],checked_at:now,interval_hours:6,due:now+3600,history_limited:false}
function options(extra={}){
  return {entry:{...subscription,summary},subscription,health:{subscription_health:1,router_metrics:1},
    clock:()=>now*1000,origin:'https://service.test',
    invoke:async cmd=>{assert.equal(cmd,'subscription health demo');return {...history,raw:'private-value'}},
    inventory:async()=>({mode:'basic',routers:[]}),
    run:async cmd=>{
      assert.deepEqual(cmd,['subscription','verify','demo'])
      return {structuredContent:{result:{verified:true,id:'demo',nodes:11,emergency_nodes:1,groups:4,rules:3,token:'private-value'}}}
    },...extra}
}
test('publication, live fetch observations and verified download have separate totals',async()=>{
  const result=await subscriptionHealth(options())
  const {data}=result
  assert.equal(data.mode,'basic')
  assert.equal(data.publication.cache_share_pct,80)
  assert.equal(data.publication.cached_passed,8)
  assert.equal(data.publication.passed,10)
  assert.equal(data.download.nodes,11)
  assert.equal(data.download.counts_match,true)
  assert.equal(data.download.emergency_nodes,1)
  assert.equal(data.level,'warning')
  assert.equal(data.sources[1].status,'restricted')
  assert.equal(data.sources[1].contribution_pct,80)
  assert.equal(data.sources[1].cache_age_seconds,84000)
  assert.equal(data.sources[1].pass_delta_pp,-11.11)
  assert.equal(data.schedule.interval_hours,6)
  assert.equal(data.probe_started,false)
  assert.doesNotMatch(JSON.stringify(result),/private-value|\.yaml|https:/)
  assert.equal(await subscriptionHealth(options({invoke:async()=>({...history,pid:'changed'})})),undefined)
  const mismatch=await subscriptionHealth(options({run:async()=>({structuredContent:{
    result:{verified:true,id:'demo',nodes:11,groups:4,rules:3}}})}))
  assert.equal(mismatch.data.download.counts_match,false)
  assert.ok(mismatch.data.findings.some(r=>r.code==='count_mismatch'))
  assert.equal(mismatch.data.download.emergency_nodes,undefined)
})

test('bounded history distinguishes persistent failures from confirmed bad format, without making a cleanup decision',()=>{
  const sample=(fields={})=>sourceHealth(summary,{sources:[{...stats,fetch_error:'source_timeout',...fields}]},now).sources[1]
  assert.equal(sample().status,'persistent')
  assert.equal(sample({consecutive_failures:1}).status,'cached')
  assert.equal(sample({latest_state:'missing',consecutive_failures:1}).status,'transient')
  assert.equal(sample({latest_state:'missing',consecutive_failures:3}).status,'persistent')
  assert.equal(sample({latest_state:'missing',consecutive_failures:3,fetch_error:'source_format'}).status,'persistent')
  assert.equal(sample({latest_state:'missing',consecutive_failures:3,same_error_failures:3,fetch_error:'source_format'}).status,'suspected_invalid')
  assert.equal(sample({latest_state:'online',fetch_error:null,consecutive_failures:0}).status,'normal')
  assert.equal(sample({cache_fetched_at:null}).cache_age_seconds,null)
  const legacy=sourceHealth({sources:[{name:'https://private.test',state:'online'}]},null,now)
  assert.equal(legacy.sources[0].status,'unknown')
  assert.equal(legacy.sources[0].name,'名称已隐藏')
  assert.equal(sourceHealth({passed:3,sources:[{name:'A',state:'cache'}]},null,now).cache_share_pct,null)
  assert.equal(sourceHealth({passed:0,sources:[]},null,now).cache_share_pct,null)
})

test('partial evidence never claims health, paused downloads and non-authoritative checks never write',async()=>{
  let calls=0
  const {data}=await subscriptionHealth(options({entry:{...subscription,paused:1},health:{},run:()=>{calls++},
    invoke:async cmd=>{assert.equal(cmd,'profile list');return [{id:'basic',interval_hours:0}]}}))
  assert.equal(data.download.state,'skipped')
  assert.equal(data.schedule.interval_hours,0)
  assert.equal(data.history_available,false)
  assert.equal(data.mode,'unknown')
  assert.equal(calls,0)
  for(const [response,state] of [[undefined,'unknown'],[{verified:false,reason:'invalid_content',id:'demo'},'invalid']]){
    const {data}=await subscriptionHealth(options({run:async()=>({structuredContent:{result:response}})}))
    assert.equal(data.download.state,state)
    assert.notEqual(data.level,'normal')
  }
})

test('normal needs agreeing counts and history, a failed download takes precedence over missing history',async()=>{
  const entry={...subscription,summary:{passed:10,sources:[{name:'B',state:'online',passed:10,tested:10}]}}
  const healthy=await subscriptionHealth(options({entry,invoke:async()=>({...history,sources:[{...stats,
    latest_state:'online',cache_fetched_at:null,fetch_error:null,consecutive_failures:0,same_error_failures:0}]})}))
  assert.equal(healthy.data.level,'normal')
  assert.equal(healthy.data.publication.cache_share_pct,0)
  assert.deepEqual(healthy.data.actions,[])
  const legacy=await subscriptionHealth(options({entry,health:{},invoke:async()=>[],
    run:async()=>({structuredContent:{result:{verified:false,reason:'invalid_content',id:'demo'}}})}))
  assert.equal(legacy.data.level,'critical')
  assert.equal(legacy.data.findings[0].code,'invalid_content')
  assert.match(legacy.data.actions[0],/下载/)
})

const sync={state:'older_base',published_at:subscription.updated_at,last_match_at:now-1200}
test('online collector and cloud version are independent, router windows are not sync timers',async()=>{
  const report={sync,measured_at:now-20,status:'available',network_health:{level:'normal'}}
  const result=await subscriptionHealth(options({inventory:async()=>({mode:'home',routers:[
    {link:'online',applied:true,router_id:'first'},{link:'offline',router_id:'second'}]}),
    rank:async id=>{if(id==='first')return report;throw Error('private-value')}}))
  const [one,two]=result.data.routers
  assert.equal(one.sync.state,'older_base')
  assert.equal(one.sync.runtime,'unknown')
  assert.equal(one.sync.lag_seconds,600)
  assert.equal(one.sync.next_refresh_at,null)
  assert.equal(two.sync.state,'unknown')
  assert.equal(cloudSync({...report,measured_at:now-1200},now).state,'unknown')
  assert.equal(cloudSync({...report,measured_at:now-700},now).state,'unknown')
  assert.equal(cloudSync({...report,sync:{...sync,state:'current'}},now).state,'current')
  for(const state of ['derived','base_only','same_nodes','nodes_differ']){
    const checked=cloudSync({...report,sync:{...sync,state}},now)
    assert.equal(checked.state,state)
    assert.equal(checked.lag_seconds,null)
  }
  assert.doesNotMatch(JSON.stringify(result),/private-value/)
})

test('only verified, running single-file schedules provide the next expected refresh',()=>{
  const timer={running:1,service_enabled:true,service_running:true,tab_dir:true,owner:true,
    pending:false,since:now-10000,clock:now}
  const checked={minutes:60,minute:45,utc_offset:0,timer,enabled:true,scoped:true}
  const check=(extra={})=>localSync({checked,publishedAt:subscription.updated_at,now,matchesSource:false,runtime:'aligned',...extra})
  assert.equal(check().state,'waiting')
  assert.equal(check().next_refresh_at,now+900)
  assert.equal(check({checked:{...checked,minute:25}}).state,'overdue')
  assert.equal(check({checked:{...checked,minute:15,utc_offset:1800}}).next_refresh_at,now+900)
  for(const partial of [{enabled:false},{minute:null},{timer:{...timer,pending:true}},{scoped:false},{utc_offset:undefined}]){
    const r=check({checked:{...checked,...partial}})
    assert.equal(r.next_refresh_at,null)
    assert.equal(r.state,'unknown')
  }
  assert.equal(check({matchesSource:true}).state,'current')
  assert.equal(check({downloadFailed:true}).state,'download_failed')
  assert.equal(check({transformed:true}).state,'transformed')
  assert.equal(check({matchesSource:true,runtime:'not_loaded'}).state,'not_loaded')
  assert.equal(check({runtime:'mismatch'}).state,'runtime_mismatch')
})

test('health distinguishes 401 and 403 while accepting legacy observations and stripping raw headers',async()=>{
  for(const http_status of [401,403,429,503]){
    const request_trace={stage:'http',client:'mihomo',response:'html',attempts:1,redirects:0,http_status,header:'private-key'}
    const {data}=await subscriptionHealth(options({invoke:async()=>({...history,sources:[{...stats,request_trace}]})}))
    assert.equal(data.sources[1].request_trace.http_status,http_status)
    assert.match(data.sources[1].cause,new RegExp(String(http_status)))
    assert.doesNotMatch(JSON.stringify(data),/private-key/)
  }
})
