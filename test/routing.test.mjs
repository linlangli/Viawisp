import test from 'node:test'
import assert from 'node:assert/strict'
import {recommend} from '../agent/workflow-guide.mjs'
import {reportPlan} from '../agent/workflow-diff.mjs'

const env={service:true,permission:'admin',subscriptions:[{name:'日常',id:'one'},{name:'备用',id:'two'}]}
const suggest=text=>recommend(text,env,key=>key==='profile.patch'?'plan':'status').candidates

test('single host instructions default to exact and keep the custom group name',()=>{
  for(const [text,id,routing] of [
    ['「日常」的 Accounts.Google.com 走 Ai','one',{exact:{'accounts.google.com':'Ai'}}],
    ['给「备用」域名后缀 example.org 走 工作组','two',{suffix:{'example.org':'工作组'}}]
  ]){
    const [item]=suggest(text)
    assert.equal(item.intent,'profile.patch')
    assert.deepEqual(item.input,{id,values:{routing}})
  }
  for(const text of ['不要把 accounts.google.com 走 Ai','「日常」的 a.com 走 Ai，b.com 走 备用','给「日常」https://example.org 走 Ai'])
    assert.ok(!suggest(text).some(item=>item.input?.values?.routing))
})

test('live domain diff shows only edits, journal retains no domains or names',()=>{
  const before={google_access:true,routing:{exact:{'keep.example.org':'Work'}}}
  const after={...before,google_dns:false,routing:{exact:{...before.routing.exact,'login.example.org':'Work'}},
    route_templates:{office:{suffix:{'office.example.org':'Work'}}}}
  const {changes,manifest}=reportPlan('profile.patch',{preview:{before,after,changed:['routing','google_dns','route_templates']}})
  assert.deepEqual(manifest.fields,['google_dns','exact','route_templates','suffix'])
  assert.doesNotMatch(JSON.stringify(manifest),/example|office|Work/)
  assert.doesNotMatch(JSON.stringify(changes),/keep.example/)
  assert.ok(changes.some(c=>c.group==='login.example.org'&&c.after==='Work'))
})
