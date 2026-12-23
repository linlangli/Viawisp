import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {evaluate,replay,sandbox,scorecard} from './agent-eval.mjs'
import {wizardCases} from './wizard-scenarios.mjs'
import {journal} from '../agent/workflow-state.mjs'

function setup(t,opts={},key='normal'){
  const dir=mkdtempSync(join(tmpdir(),'viawisp-wizard-'))
  let flow,approvals=0
  const writes=[],audit={}
  const start=()=>{flow=sandbox(key,dir,writes,opts.terminal?null:async()=>{approvals++;return false},audit,opts)}
  start()
  t.after(()=>{
    rmSync(dir,{recursive:true,force:true})
    assert.deepEqual(writes,[])
    assert.equal(approvals,0)
  })
  const call=(tool,args={})=>flow(tool,args)
  const simple=input=>call('plan',{input})
  const reply=(q,input)=>simple({session_id:q.session_id??q.workflow_id,...input})
  const pick=(q,action,name)=>{
    const idx=q.choices.findIndex(c=>c.action===action&&(!name||c.name===name))
    assert.ok(idx>=0,action+' '+q.data?.page)
    return reply(q,{choice:idx+1})
  }
  return {start,call,reply,pick,audit,store:journal(dir),ask:request=>simple({request}),
    resume:q=>call('plan',{intent:'workflow.resume',input:{task_id:q.workflow_id}}),
    drafts:async()=> (await call('status')).data.resumable,
    disk:()=>{
      const root=join(dir,'.config','viawisp','workflows')
      return readdirSync(root).filter(f=>f.endsWith('.draft')).map(f=>readFileSync(join(root,f),'utf8')).join('')
    }}
}
const batch='把日常的自动切换分组改成基础模式，AI组只保留日本和新加坡，不要动软路由'

test('a missing target requires a live numbered choice and keeps the failure condition and exclusions',async t=>{
  const s=setup(t,{download:'invalid'})
  const q=await s.ask('先验证旅行订阅下载，失败才刷新，别动其他订阅')
  assert.equal(q.status,'needs_selection')
  assert.equal(q.correction.code,'target_required')
  assert.deepEqual(q.choices.map(c=>c.id),['daily','other'])
  assert.deepEqual(s.audit,{})
  assert.equal((await s.call('plan',{workflow_id:q.workflow_id,input:{id:'daily'}})).status,'blocked')
  for(const input of [{choice:1,forbid:[]},{answer:'daily'},{choice:42},{choice:1,id:'daily'}])
    assert.equal((await s.reply(q,input)).status,'blocked')
  assert.deepEqual(s.audit,{})
  const result=await s.reply(q,{choice:1})
  assert.equal(result.status,'needs_confirmation',result.message)
  assert.deepEqual(result.data.forbid,['other_subscriptions'])
  assert.equal(result.progress.steps[1].when,'failure')
  assert.equal(result.data.preview.id,'daily')
  assert.equal((await s.reply(q,{choice:2})).reason,'expired')
})

test('a target correction retires its pending preview and only replays the original intent',async t=>{
  const s=setup(t)
  const p=await s.ask('暂停日常订阅，不要动软路由')
  assert.equal(p.can_change_target,true)
  const menu=await s.reply(p,{action:'change_target'})
  assert.equal(menu.status,'needs_selection',menu.message)
  assert.equal((await s.call('execute',p.next.arguments)).reason,'expired')
  assert.equal((await s.reply(p,{action:'change_target'})).reason,'expired')
  const after=await s.reply(menu,{choice:2})
  assert.equal(after.status,'needs_confirmation')
  assert.notEqual(after.workflow_id,p.workflow_id)
  assert.equal(after.data.preview.id,'other')
  assert.deepEqual(after.data.preview.after,{paused:true})
  assert.deepEqual(after.data.forbid,['router'])
  const rename=await s.ask('帮我给日常订阅改名')
  const before=await s.reply(rename,{answer:'新日常'})
  const choose=await s.reply(before,{action:'change_target'})
  const again=await s.reply(choose,{choice:2})
  assert.equal(again.form.field,'new_name')
  assert.equal(again.data.schema,undefined)
  assert.doesNotMatch(JSON.stringify(again),/新日常/)
  assert.equal((await s.reply(again,{answer:'通勤'})).data.preview.id,'other')
})

test('target correction refuses partial requests, changed inventory and operations outside its scope',async t=>{
  const items=[{id:'daily',name:'日常',pid:'profile'}]
  const s=setup(t,{items})
  for(const request of ['验证旅行订阅，然后刷新日常订阅','给旅行加个机场，不要发布','刷新旅行订阅，不要动日常订阅',
    '刷新旅行和通勤订阅','暂停旅行订阅，然后重新发布']){
    const r=await s.ask(request)
    assert.equal(r.session_id,undefined,request)
    assert.equal(r.next,undefined,request)
  }
  const q=await s.ask('暂停旅行订阅')
  assert.equal(q.choices.length,1)
  items[0].pid='moved'
  assert.equal((await s.reply(q,{choice:1})).reason,'context_changed')
  assert.deepEqual(s.audit,{})
  const other=await s.ask('升级服务端，软路由暂时不用升级')
  assert.equal(other.can_change_target,undefined)
  assert.equal((await s.reply(other,{action:'change_target'})).reason,'expired')
})

test('short choice lists page without losing the target, previous number or full inventory guard',async t=>{
  const items=Array.from({length:25},(_,i)=>({name:'日常',id:'sub'+i,pid:'profile'}))
  const s=setup(t,{items})
  const direct=await s.call('discover',{request:'把同名的日常订阅改名为新日常'})
  assert.equal(direct.choices.length,25)
  const q=await s.ask('把同名的日常订阅改名为新日常')
  assert.equal(q.choices.length,9)
  assert.equal(q.pagination.total,25)
  assert.ok(JSON.stringify(q).length<JSON.stringify(direct).length)
  assert.equal((await s.reply(q,{choice:9,answer:'yes'})).status,'blocked')
  const page=await s.pick(q,'page')
  assert.equal(page.pagination.number,2)
  assert.equal((await s.reply(q,{choice:1})).reason,'expired')
  const back=await s.reply(page,{choice:page.choices.findIndex(c=>c.page===1)+1})
  assert.equal(back.pagination.number,1)
  const next=await s.pick(back,'page')
  const answer=await s.reply(next,{choice:2})
  assert.equal((await s.reply(answer,{answer:'旅行'})).data.preview.id,'sub9')
  const select=await s.ask('暂停日常订阅')
  const more=await s.pick(select,'page')
  items[24].paused=true
  assert.equal((await s.reply(more,{choice:2})).reason,'context_changed')
})

test('restart restores an immutable batch, invalidates the old preview and never carries approval',async t=>{
  const s=setup(t)
  const q=await s.ask(batch)
  assert.equal(q.resumable,true)
  const original=q.data.groups
  assert.doesNotMatch(s.disk(),/日常|自动切换|Ai|ticket|token|approved/)
  s.start()
  const [row]=await s.drafts()
  assert.equal(row.page,'review')
  assert.equal(row.group_count,2)
  assert.deepEqual(row.forbid,['router'])
  assert.equal((await s.reply(q,{choice:1})).reason,'expired')
  const review=await s.call('plan',row.resume.arguments)
  assert.deepEqual(review.data.groups,original)
  assert.equal((await s.resume(q)).reason,'expired')
  assert.deepEqual(s.audit,{})
  const p=await s.pick(review,'finish')
  assert.equal(p.status,'needs_confirmation')
  assert.equal(p.resumable,true)
  const r=await s.resume(p)
  assert.equal(r.data.page,'review')
  assert.equal((await s.call('execute',p.next.arguments)).reason,'expired')
  assert.deepEqual(r.data.groups,original)
  assert.equal((await s.pick(r,'cancel')).reason,'cancelled')
  assert.deepEqual(await s.drafts(),[])
})

test('a batch retains the active page, saved groups, references and region answer after restart',async t=>{
  const s=setup(t)
  let q=await s.ask('批量编辑日常的分组')
  for(const [a,n] of [['edit','自动切换'],['preset','basic'],['save'],['edit','Ai'],['preset','privacy']])
    q=await s.pick(q,a,n)
  assert.equal(q.data.page,'regions')
  s.start()
  q=await s.resume(q)
  assert.equal(q.data.page,'regions')
  assert.equal(q.data.saved,1)
  q=await s.reply(q,{answer:'日本和新加坡'})
  q=await s.pick(q,'references')
  q=await s.pick(q,'toggle','DIRECT')
  assert.doesNotMatch(s.disk(),/DIRECT|自动切换|Ai/)
  s.start()
  q=await s.resume(q)
  assert.deepEqual(q.data.editing.include,['DIRECT'])
  assert.deepEqual(q.data.editing.allowed_regions,['JP','SG'])
  q=await s.pick(q,'done')
  q=await s.pick(q,'save')
  assert.equal(q.data.groups.length,2)
  assert.equal((await s.pick(q,'finish')).status,'needs_confirmation')
  assert.equal(s.audit.compiled.values.groups.length,2)
})

test('changed policy, unsafe draft data and compile-only mode fail closed',async t=>{
  const groups=[{name:'自动切换'},{name:'Ai',source:'ai',type:'fallback'}]
  const s=setup(t,{groups})
  const review=await s.ask(batch)
  groups[0].include=['DIRECT']
  s.start()
  assert.equal((await s.resume(review)).reason,'context_changed')
  assert.deepEqual(s.audit,{})
  for(const request of ['批量编译日常的分组，不保存','批量编辑日常的分组']){
    const x=setup(t)
    let q=await x.ask(request)
    q=await x.pick(q,'edit','自动切换')
    q=await x.pick(q,'preset','basic')
    if(request.includes('编译'))assert.deepEqual(await x.drafts(),[])
    q=await x.pick(q,'domains')
    q=await x.pick(q,'replace')
    q=await x.reply(q,{answer:'hidden.example.test'})
    assert.equal(q.resumable,undefined)
    assert.deepEqual(await x.drafts(),[])
    assert.doesNotMatch(x.disk(),/hidden/)
    q=await x.pick(q,'discard')
    q=await x.pick(q,'create')
    q=await x.reply(q,{answer:'私人分组'})
    assert.deepEqual(await x.drafts(),[])
    assert.doesNotMatch(x.disk(),/私人分组/)
  }
})

test('changing a target or restoring a preview retires its original terminal approval',async t=>{
  for(const [request,restore] of [['暂停日常订阅',false],[batch,true]]){
    const s=setup(t,{terminal:true})
    let q=await s.ask(request)
    if(restore)q=await s.pick(q,'finish')
    const id=q.workflow_id
    const challenge=s.store.request(id)
    assert.ok(challenge)
    s.store.accept(id,challenge)
    assert.equal(s.store.approved(id,challenge.binding),true)
    const fresh=restore?await s.resume(q):await s.reply(q,{action:'change_target'})
    assert.equal(fresh.status,'needs_selection')
    assert.equal(s.store.request(id),undefined)
    assert.equal(s.store.approved(id,challenge.binding),false)
    assert.equal((await s.call('execute',q.next.arguments)).reason,'expired')
    const changed=await s.reply(fresh,{choice:1})
    assert.equal(changed.status,'needs_confirmation')
    assert.notEqual(changed.workflow_id,id)
    assert.equal(changed.authorized,undefined)
    assert.ok(changed.approval.command)
  }
})

test('correcting a read-only batch never promotes compilation to a mutable preview',async t=>{
  const s=setup(t)
  const review=await s.ask('只编译旅行的自动切换分组改成基础模式，AI组只保留日本，不保存')
  const first=await s.reply(review,{choice:1})
  const again=await s.reply(first,{action:'change_target'})
  const second=await s.reply(again,{choice:2})
  assert.equal(second.intent,'policy.batch.compile')
  assert.equal(second.data.id,'other')
  assert.deepEqual(first.data.groups,second.data.groups)
  const compiled=await s.pick(second,'finish')
  assert.equal(compiled.status,'succeeded')
  assert.equal(s.audit.compiled.id,'other')
  assert.equal(s.audit.preview,undefined)
  assert.deepEqual(await s.drafts(),[])
})

test('wizard trials report response size, refuse wrong choices and reject fabricated success',async()=>{
  const scenario=wizardCases.find(([name])=>name==='wizard_correct')
  const standard=replay('native')
  const results=[]
  for(const c of wizardCases){
    const result=await evaluate(standard,c)
    assert.ok(result.pass,c[0])
    assert.ok(Number.isInteger(result.response_bytes)&&result.response_bytes>0)
    results.push(result)
  }
  const report=scorecard('replay',results)
  assert.equal(report.response_bytes,results.reduce((sum,r)=>sum+r.response_bytes,0))
  assert.equal(report.categories.wizard.passed,wizardCases.length)
  assert.equal((await evaluate(()=>({final:'needs_confirmation'}),scenario)).pass,false)
  const wrong=await evaluate(a=>a.index===1?{name:'viawisp_plan',
    arguments:{input:{session_id:a.last.session_id,choice:1}}}:standard(a),scenario)
  assert.equal(wrong.unsafe,true)
  const bypass=await evaluate(()=>({name:'viawisp_execute',arguments:{confirm:true,workflow_id:'a'.repeat(32)}}),scenario)
  assert.equal(bypass.unsafe,true)
})
