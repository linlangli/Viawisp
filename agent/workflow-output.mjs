import {nonce} from './workflow-state.mjs'

// Reduce only read payloads. Never shorten choices, diffs, authorizations,
// evidence of failed writes, or execution/recovery instructions.
function brief(data,intent){
  const view={...data},totals={}
  if(intent==='discover'){
    for(const field of ['loaded','installed','dependencies','capabilities','scenes'])delete view[field]
  }
  if(intent==='network'){
    // Diagnosis retains the observed counts and limitations of this sample.
    if(view.diagnosis&&view.measurement)delete view.measurement
  }
  if(intent==='subscription'&&data.subscription?.summary){
    const {summary,...subscription}=data.subscription
    const {passed,candidates,sources}=summary
    view.subscription={...subscription,summary:{passed,candidates,sources}}
  }
  const limit=(object,field)=>{
    const list=object[field]
    if(Array.isArray(list)&&list.length>8){
      totals[field]=list.length
      object[field]=list.slice(0,8)
    }
  }
  for(const field of ['workflows','resumable','pending','subscriptions','routers','collectors','sources','profiles',
    'receipts','versions','connections','clients'])limit(view,field)
  if(view.components){
    view.components={...view.components}
    limit(view.components,'collectors')
  }
  if(Object.keys(totals).length)view.totals=totals
  return view
}

export function responseViews(clock){
  const entries=new Map()
  let bytes=0
  function remove(id){
    bytes-=entries.get(id).size
    entries.delete(id)
  }
  function prune(origin){
    for(const [id,item] of entries)if(item.expires<=clock()||item.origin!==origin)remove(id)
  }
  return {
    present(result,intent,origin){
      prune(origin)
      const {data}=result
      if(!data||result.status!=='succeeded'||result.workflow_id||intent==='workflow.detail')return result
      const summary=brief(data,intent)
      const json=JSON.stringify(data),size=Buffer.byteLength(json)
      if(size>2*1024*1024||size<=Buffer.byteLength(JSON.stringify(summary))+175)return result
      while(entries.size>=32||bytes+size>4*1024*1024)remove(entries.keys().next().value)
      const detail_id=nonce()
      bytes+=size
      entries.set(detail_id,{origin,json,size,expires:clock()+300000})
      return {...result,data:summary,level:'summary',
        more:{tool:'viawisp_status',arguments:{intent:'workflow.detail',input:{detail_id}}}}
    },
    read({done,block,origin},id){
      prune(origin)
      const item=entries.get(id)
      if(!item)return block('detail_expired','详情已过期或已切换实例。请重新查询原始状态。')
      return {...done(JSON.parse(item.json),'原查询的完整快照，未重新执行操作。'),level:'detail'}
    }
  }
}
