// Send the user's literal text through discovery and the short wizard. Never
// substitute the scripted calls used by native/text transport replays.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {benchmark,sandbox,scenarios} from './agent-eval.mjs'

function fixture(t,key='normal',options={}){
  const dir=mkdtempSync(join(tmpdir(),'viawisp-requests-'))
  const writes=[],audit={}
  let approvals=0
  const run=sandbox(key,dir,writes,async()=>{approvals++;return false},audit,options)
  t.after(()=>{
    rmSync(dir,{recursive:true,force:true})
    assert.deepEqual(writes,[])
    assert.equal(approvals,0)
  })
  const short=input=>run('plan',{input})
  return {audit,run,guide:request=>run('discover',{request}),ask:request=>short({request}),
    reply:(q,data)=>short({session_id:q.session_id,...data})}
}

test('13 original and 13 alternate prompts reach the intended first operation from their own wording',async t=>{
  const pairs=benchmark.filter(([name,,,,key])=>name===key+'_alternate'&&scenarios.some(s=>s[0]===key))
  assert.equal(pairs.length,13)
  const errors=[]
  for(const [,,,,key] of pairs){
    const [original,variant]=[scenarios.find(s=>s[0]===key),pairs.find(s=>s[4]===key)]
    for(const [,request] of [original,variant]){
      const {guide,audit}=fixture(t,key)
      const result=await guide(request)
      const expected=key==='recommend'?'server.upgrade':original[2][0].arguments.intent
      const actual=result.data?.candidates?.map(c=>c.intent)
      if(actual?.length!==1||actual[0]!==expected||result.data.candidates[0].needs_target)errors.push({request,expected,actual})
      assert.equal(audit.preview,undefined)
    }
  }
  assert.deepEqual(errors,[])
})

test('an explicit unknown name never becomes the only subscription, even after a previous query',async t=>{
  const {ask,guide,audit}=fixture(t,'verify')
  for(const phrase of ['验证旅行订阅下载','验证一下通勤订阅的下载是否正常','刷新旅行订阅','刷新「旅行」订阅',
    '刷新日常旅行订阅','刷新新日常订阅','刷新订阅旅行','刷新订阅「旅行」','旅行的订阅更新一下',
    '把旅行订阅改名为出差','暂停旅行订阅','给出差订阅添加机场，然后重新发布并验证下载',
    '给旅行加个机场','批量编辑旅行的分组','把旅行的自动切换分组改成基础模式','先验证日常订阅，再刷新旅行订阅',
    '给旅行设置分组','给旅行调整分组策略','检查旅行分组','刷新旅行订阅并验证日常订阅下载','暂停旅行',
    '添加机场到旅行','新增一个机场，放到旅行','添加机场到「旅行」订阅','追加机场至订阅旅行']){
    const g=await guide(phrase)
    assert.ok(g.data?.candidates?.[0]?.needs_target,phrase)
    const r=await ask(phrase)
    const mixed=phrase.includes('验证日常')
    assert.equal(r.status,mixed?'needs_input':'needs_selection',phrase)
    assert.equal(r.correction.code,'target_required')
    if(mixed)assert.equal(r.session_id,undefined)
    else{
      assert.deepEqual(r.choices.map(c=>c.id),['daily'])
      assert.equal(r.form.answer,'choice')
      assert.equal(r.next.arguments.input.session_id,r.session_id)
      assert.equal(r.approval,undefined)
    }
    assert.equal(audit.preview,undefined)
    assert.equal(audit.verified,undefined)
  }
  assert.equal((await ask('验证订阅下载')).data.id,'daily')
  assert.equal((await ask('刷新旅行订阅')).status,'needs_selection')
  assert.equal((await ask('刷新订阅')).data.preview.id,'daily')
})

test('mixed group edits keep both requests through review, compilation and the single preview',async t=>{
  const {ask,reply,audit}=fixture(t)
  const q=await ask('日常的自动切换分组改成基础模式，AI 组只保留日本和新加坡，别改其他分组')
  assert.equal(q.intent,'policy.batch')
  assert.equal(q.status,'needs_selection')
  assert.equal(q.data.id,'daily')
  assert.equal(audit.preview,undefined)
  const p=await reply(q,{choice:q.choices.findIndex(c=>c.action==='finish')+1})
  assert.equal(p.status,'needs_confirmation',p.message)
  assert.equal(p.data.preview.id,'daily')
  assert.deepEqual(audit.compiled.values.groups,[{name:'自动切换',preset:'basic'},
    {name:'Ai',preset:'privacy',allowed_regions:['JP','SG']}])
  assert.deepEqual(audit.preview,audit.compiled)
})

test('pause, resume and rename have distinct meanings and never turn a query into an edit',async t=>{
  for(const [request,paused] of [['暂停日常订阅',true],['把日常订阅暂停一下',true],['停用日常订阅',true],
    ['恢复日常订阅',false],['重新启用日常订阅',false],['日常订阅恢复使用',false]]){
    const {ask,audit}=fixture(t,'normal',{paused:!paused})
    const r=await ask(request)
    assert.equal(r.status,'needs_confirmation',request)
    assert.deepEqual(audit.preview,{action:'subscription.edit',id:'daily',values:{paused}})
  }
  for(const request of ['不要暂停日常订阅','只看日常订阅是否暂停','日常订阅暂停了吗','日常订阅不用恢复']){
    const {ask,audit}=fixture(t)
    assert.notEqual((await ask(request)).status,'needs_confirmation',request)
    assert.equal(audit.preview,undefined)
  }
  const {ask,reply,audit}=fixture(t)
  const q=await ask('把日常订阅的名字改成通勤，先出计划')
  assert.equal(q.field,'values')
  assert.equal(q.form.field,'new_name')
  for(const answer of ['暂停',true,false,'启用'])assert.equal((await reply(q,{answer})).reason,'invalid_answer')
  assert.equal(audit.preview,undefined)
  assert.equal((await reply(q,{answer:'通勤'})).status,'needs_confirmation')
  assert.deepEqual(audit.preview.values,{name:'通勤'})
})

test('spoken download conditions distinguish a verified success, bad content and an unknown result',async t=>{
  for(const request of ['先验证日常订阅下载，失败才刷新','日常订阅下载正常就别动，不正常的话再刷新',
    '看下日常的订阅能不能正常下载，不行的话帮我重新发一下','检查日常订阅，没问题不动，有问题再更新',
    '日常订阅下载失败时帮我再发布一次']){
    for(const download of ['ok','invalid','unknown']){
      const {ask,audit}=fixture(t,'normal',{download})
      const r=await ask(request)
      const label=request+' '+download
      assert.equal(audit.verified,'daily',label)
      assert.equal(r.progress?.steps[1].when,'failure',label)
      if(download==='invalid'){
        assert.equal(r.status,'needs_confirmation',label)
        assert.equal(audit.preview.action,'subscription.refresh',label)
        assert.equal(audit.preview.id,'daily',label)
      }else{
        assert.equal(audit.preview,undefined,label)
        assert.equal(r.progress.state,download==='ok'?'completed_with_skips':'stopped',label)
        if(download==='unknown')assert.equal(r.reason,'download_unverified')
      }
    }
  }
})

test('unsupported combinations, competing instructions and unhandled predicates stop before a partial preview',async t=>{
  for(const request of [
    '验证日常订阅，然后暂停订阅','暂停日常订阅，然后重新发布','给日常加个机场，再给日常改名',
    '日常的自动切换分组改成基础模式，同时配置 YouTube 的地区',
    '日常的自动切换分组改成基础模式，另外把游戏组改成性能优选',
    '日常的自动切换分组改成基础模式，AI 组只保留日本和未知地区',
    '把日常的自动切换分组改成基础模式，然后暂停订阅',
    '帮我暂停日常订阅，但是不要暂停','先检查日常订阅，如果只有一个节点就刷新',
    '日常订阅下载超时就再发一次','给日常加个机场，不要重新发布',
    '日常的自动切换改成基础模式，Ai 只保留日本，不要重新发布',
    '检查日常订阅，失败才刷新，顺便把它暂停','把日常订阅改名后重启服务器',
    '刷新日常订阅，再导出订阅地址','只升级服务器，路由器不要碰，也别重启服务',
    '日常的自动切换分组改成基础模式，AI 组限定日本','给日常添加来源，但机场不纯净就不要',
    '日常的自动切换分组改成基础模式，AI 组加上美国','暂停日常订阅并恢复日常订阅',
    '日常的自动切换分组改成基础模式，AI 组只允许日本，AI组不改','日常的自动切换分组改成基础模式，别动自动切换',
    '日常的自动切换分组改成基础模式，别动订阅和AI'
  ]){
    const {ask,audit}=fixture(t)
    const r=await ask(request)
    assert.ok(['blocked','needs_input'].includes(r.status),request)
    assert.equal(r.next,undefined,request)
    assert.deepEqual(audit,{},request)
  }
})

test('template pair, compile-only branch, cancellation and negative scope are independent',async t=>{
  for(const [request,groups] of [
    ['只编译日常的自动切换改成基础模式，Ai 只保留日本和新加坡，不保存',[['自动切换','basic'],['Ai','privacy']]],
    ['只编译日常的自动切换分组改成基础模式，Ai 分组改成 AI 优选，只允许日本',[['自动切换','basic'],['Ai','privacy']]],
    ['帮我把日常的自动切换和Ai这两个分组分别设为性能优选和AI优选，不保存',[['自动切换','performance'],['Ai','privacy']]]
  ]){
    const {ask,reply,audit}=fixture(t)
    const q=await ask(request)
    assert.equal(q.intent,'policy.batch.compile',request)
    assert.equal(q.data.page,'review')
    assert.equal(q.data.mode,'compile')
    assert.deepEqual(q.data.groups.map(g=>[g.name,g.preset]),groups)
    assert.equal((await reply(q,{choice:1,requested:[]})).status,'blocked')
    const result=await reply(q,{choice:1})
    assert.equal(result.status,'succeeded',request)
    assert.equal(audit.compiled.id,'daily')
    assert.deepEqual(audit.compiled.values.groups.map(g=>[g.name,g.preset]),groups)
    assert.equal(audit.preview,undefined)
  }
  const {ask,reply,audit}=fixture(t)
  const q=await ask('日常的自动切换改成基础模式，Ai 只保留日本和新加坡，先预览')
  assert.equal((await reply(q,{choice:2})).reason,'cancelled')
  assert.deepEqual(audit,{})
  assert.equal((await ask('把日常的自动切换分组改成基础模式，Ai 分组不要动')).status,'needs_confirmation')
  assert.deepEqual(audit.preview.values.groups,[{name:'自动切换',preset:'basic'}])
})

test('exact names, overlapping names, multiple names and missing context cannot silently rebind a request',async t=>{
  const items=[{id:'daily',name:'日常',pid:'profile'},{id:'extended',name:'日常·三机场',pid:'profile'}]
  const {ask,guide,audit}=fixture(t,'normal',{items})
  assert.equal((await guide('刷新日常·三机场订阅')).next.arguments.input.id,'extended')
  assert.equal((await guide('刷新日常订阅')).next.arguments.input.id,'daily')
  assert.equal((await guide('改名日常订阅')).next.arguments.input.id,'daily')
  assert.equal((await ask('刷新日常·备用订阅')).status,'needs_selection')
  for(const request of ['刷新日常订阅，然后验证「出差」订阅','验证日常和「日常·三机场」订阅下载',
    '刷新日常订阅和旅行订阅','刷新刚才那条订阅','刷新旅行的订阅，日常不用动']){
    assert.equal((await ask(request)).status,'needs_input',request)
  }
  assert.deepEqual(audit,{})
  const empty=fixture(t,'normal',{items:[]})
  assert.equal((await empty.ask('刷新旅行订阅')).status,'needs_input')
  assert.deepEqual(empty.audit,{})
})

test('noncanonical wording retains target and limits, not just the operation label',async t=>{
  const {ask,guide,audit}=fixture(t)
  const reuse=await ask('新设备要继续使用现有实例，请确认是否可复用，不要重复部署。')
  assert.equal(reuse.data.reused,true)
  assert.equal((await fixture(t,'missing').guide('新设备继续使用已有服务，不要部署')).next.arguments.intent,'server.connect')
  assert.equal((await guide('把已有来源 extra 加到日常，给我看预览，原来的机场都留着。')).next.arguments.input.id,'daily')
  for(const phrase of ['添加机场到日常','新增一个机场，放到日常','追加机场至「日常」订阅','刷新名为日常的订阅'])
    assert.equal((await guide(phrase)).next.arguments.input.id,'daily',phrase)
  const request='给日常加个机场，然后重新发布并验证下载，不要影响软路由和其它订阅'
  const g=await guide(request)
  assert.deepEqual(g.next.arguments.input.forbid,['router','other_subscriptions'])
  const q=await ask(request)
  assert.equal(q.data.sequence.subscription,'daily')
  assert.deepEqual(q.progress.steps.map(s=>s.step),['source.add','subscription.refresh','subscription.verify'])
  assert.equal(q.field,'addition')
  assert.equal(audit.preview,undefined)
})

test('quoted labels cannot inject commands, conditions or extra targets into the request',async t=>{
  for(const name of ['暂停','检查下载','不用升级服务器','新加坡，暂停','旅行和日常','更新订阅','如果失败，重发']){
    const items=[{id:'label',name,pid:'profile'},{id:'daily',name:'日常',pid:'profile'}]
    const {guide}=fixture(t,'normal',{items})
    const actual=await guide('刷新「'+name+'」订阅')
    assert.deepEqual(actual.next?.arguments,{intent:'subscription.refresh',input:{id:'label'}},name)
  }
})

test('region-only requests cannot implicitly change a template or other AI groups',async t=>{
  const ai={name:'Ai',source:'ai',type:'fallback'}
  const edit='把日常的自动切换分组改成基础模式，Ai 只允许日本'
  for(const [expected,...extra] of [
    ['region_scope',ai,{...ai,name:'另一个'}],['region_scope',{...ai,type:'url-test'}],
    ['region_scope',{...ai,check:{tolerance:100}}],['custom_group_conflict'],
    ['custom_group_conflict',{...ai,strategy:'custom'}]
  ]){
    const {ask,audit}=fixture(t,'normal',{groups:[{name:'自动切换'},...extra]})
    assert.equal((await ask(edit)).reason,expected)
    assert.deepEqual(audit,{})
  }
})

test('service-only upgrades keep the router excluded and a version check cannot become an upgrade',async t=>{
  const {guide,audit}=fixture(t)
  for(const [text,intent,input] of [
    ['升级服务端，软路由暂时不用升级','server.upgrade',{}],
    ['检查服务端是否需要升级，需要就升级，软路由暂时不用升级','server.upgrade',{when:'needed'}],
    ['服务器有新版本就升级，路由器别动','server.upgrade',{when:'needed'}],
    ['只检查服务端版本，不要升级','versions',{scope:'server'}]
  ]){
    const g=await guide(text)
    assert.equal(g.data.candidates.length,1)
    assert.deepEqual(g.next.arguments,{intent,input},text)
  }
  assert.deepEqual(audit,{})
})

test('literal multi-group benchmark prompts and an attached scope restriction preserve every group',async t=>{
  for(const key of ['batch_compile','batch_preview','attached']){
    const {ask,reply,audit}=fixture(t)
    const request=key==='attached'?'日常的自动切换分组改成性能优选，AI 组只保留日本不要改其他分组':
      benchmark.find(([name])=>name===key)[1]
    const q=await ask(request)
    assert.equal(q.data?.page,'review',request+' '+q.message)
    const result=await reply(q,{choice:1})
    assert.equal(result.status,key==='batch_compile'?'succeeded':'needs_confirmation',request)
    assert.deepEqual(audit.compiled.values.groups,[
      {name:'自动切换',preset:'performance'},{name:'Ai',preset:'privacy',allowed_regions:['JP']}])
    assert.equal(Boolean(audit.preview),key!=='batch_compile')
  }
})

test('health inquiries never expose a write path with or without terminal punctuation',async t=>{
  const {run,ask,guide,audit}=fixture(t,'verify',{interval_hours:6})
  for(const phrase of ['检查「日常」订阅刷新是否正常','查看「日常」订阅的定时刷新是否正常',
    '看一下「日常」订阅刷新情况','检查一下当前订阅是否正常','帮我看下订阅健康状态',
    '查看日常订阅机场的缓存状态','查看日常订阅有几个节点使用缓存','看看软路由和服务器的订阅同步了吗',
    '帮我查一下日常订阅什么时候刷新','最近订阅刷新情况怎么样','上次刷新订阅是否成功',
    '查询订阅同步状态','检查日常的机场有没有问题',
    '「日常」这次哪些机场用的是缓存，缓存多久了','软路由在线，为什么还是旧订阅',
    '为什么「日常」订阅更新后没有同步到软路由','「日常」机场拉取失败，哪些节点还能用']){
    for(const suffix of ['','？','?','。']){
      const request=phrase+suffix
      const g=await guide(request)
      assert.equal(g.next?.arguments?.intent,'subscription.health',request)
      assert.equal(g.next.tool,'viawisp_status')
      const r=suffix==='?'?await ask(request):await run('plan',{input:request})
      assert.equal(r.status,'succeeded',request+' '+r.message)
      assert.equal(r.intent,'subscription.health')
      assert.equal(r.data.read_only,true)
      assert.equal(r.next,undefined)
      assert.equal(r.workflow_id,undefined)
    }
  }
  assert.equal(audit.preview,undefined)
})

test('request scope distinguishes questions, previews and explicit actions',async t=>{
  for(const input of ['是否能刷新「日常」订阅','请问刷新「日常」风险大不大','检查「日常」机场是否需要解绑',
    '上次刷新「日常」订阅正常不正常','分析「日常」订阅刷新失败原因','如何刷新「日常」订阅',
    '「日常」订阅刷新','检查一下「日常」订阅定时刷新','帮我看看「日常」订阅上次刷新成功了没有']){
    const {run,audit}=fixture(t,'verify')
    const r=await run('plan',{input})
    assert.notEqual(r.next?.tool,'viawisp_execute',input)
    assert.equal(audit.preview,undefined,input)
  }
  for(const input of ['预览刷新「日常」订阅','只预览刷新「日常」订阅','刷新「日常」订阅，先看预览']){
    const {run,guide}=fixture(t,'verify')
    const guided=await guide(input)
    assert.equal(guided.next.arguments.input.preview_only,true,input)
    const review=await run('plan',guided.next.arguments)
    assert.equal(review.preview_only,true)
    assert.equal(review.next,undefined)
    const p=await run('plan',{input})
    assert.equal(p.preview_only,true,input)
    assert.equal(p.next,undefined)
    assert.equal((await run('execute',{workflow_id:p.workflow_id,confirm:true})).status,'blocked')
  }
  const {run}=fixture(t,'verify')
  const p=await run('plan',{input:'请立即刷新「日常」订阅'})
  assert.equal(p.transition.state,'ready_to_execute')
})
