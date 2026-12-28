import test from 'node:test'
import assert from 'node:assert/strict'
import {recommend} from '../agent/workflow-guide.mjs'
import {reportPlan} from '../agent/workflow-diff.mjs'

const env={service:true,permission:'admin',subscriptions:[{name:'日常',id:'one'},{name:'备用',id:'two'}]}
const suggest=text=>recommend(text,env,key=>key==='profile.patch'?'plan':'status').candidates[0]

test('quota questions are read-only, label changes preserve subscription targeting',()=>{
  const query=suggest('查看「日常」所有机场的套餐余额')
  assert.equal(query.intent,'subscription.quota')
  assert.equal(query.input.id,'one')
  for(const [phrase,quota_label] of [
    ['关闭套餐显示',{mode:'off'}],['只显示剩余流量',{mode:'traffic'}],
    ['到期前 7 天提醒',{warn_days:7}],['剩余流量低于5%提醒',{warn_percent:5}],
    ['把套餐信息放到节点名称前面',{position:'prefix'}]
  ]){
    const item=suggest('为「备用」'+phrase)
    assert.equal(item.intent,'profile.patch')
    assert.deepEqual(item.input,{id:'two',values:{quota_label}})
  }
})

test('quota preview describes the effective default threshold',()=>{
  const preview={changed:['quota_label'],before:{},after:{quota_label:{warn_days:7}}}
  assert.deepEqual(reportPlan('profile.patch',{preview}).changes,[{field:'quota_warn_days',before:3,after:7}])
})
