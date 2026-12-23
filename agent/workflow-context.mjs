import {key,nonce} from './workflow-state.mjs'

// Process-local references identify targets only. Never retain a credential,
// action, user-supplied label, authorization or remote payload here.
export function contextKind(intent,schema,input={}){
  const fields=schema?.shape
  if(!fields)return
  if(fields.id&&fields.subscription_name)return 'subscription'
  if(intent.startsWith('router.')){
    if(fields.router_id&&fields.connection_id)return input.check_service||input.trace_service||input.test_resolvers||input.verify_subscription||input.compare_service||input.connection_id?'local':'cloud'
    if(fields.router_id)return 'cloud'
    if(fields.connection_id)return 'local'
  }
  if(intent==='versions'||intent==='server'||/^server\.(upgrade|backup|restore|repair)$/.test(intent))return 'service'
}
export function withContext(intent,schema){
  return contextKind(intent,schema)?schema.extend({context_id:key.optional().describe('本次 MCP 会话已核对的目标。不可跨实例或替代授权。')}):schema
}
const fields={subscription:'id',cloud:'router_id',local:'connection_id',service:'domain'}
const valid={subscription:/^[a-zA-Z0-9_-]{1,64}$/,local:/^[a-f0-9]{24}$/,cloud:/^[a-f0-9]{32}$/,service:/^[a-zA-Z0-9.-]{1,253}$/}
export function bindings(clock){
  const recent=new Map()
  let instance,lastRouter
  function sync(origin){
    if(instance!==origin)recent.clear()
    instance=origin
    for(const [kind,row] of recent)if(row.until<=clock())recent.delete(kind)
  }
  function remember(kind,value){
    if(typeof value!=='string'||!valid[kind].test(value))return
    if(kind==='local'||kind==='cloud')lastRouter=kind
    const prior=recent.get(kind)
    const context_id=prior?.value===value?prior.context_id:nonce()
    recent.set(kind,{value,context_id,until:clock()+15*60*1000})
    return {kind,context_id,[fields[kind]]:value}
  }
  return {
    sync,
    record(result,origin,auth,kind,input={}){
      if(result.status!=='succeeded'||instance!==origin||!auth.url||!kind)return result
      const data=result.data??{}
      if(data.service&&data.service!==auth.url)return result
      let context
      const service=URL.canParse(auth.url)&&remember('service',new URL(auth.url).hostname)
      if(kind==='service')context=service
      if(kind==='subscription'){
        const id=data.subscription?.id??data.sequence?.subscription??data.preview?.id??
          (data.verified===true?data.id:undefined)??input.id
        context=remember('subscription',id)
        if(data.router?.router_id)remember('cloud',data.router.router_id)
      }
      if(kind==='cloud'||kind==='local'){
        const field=fields[kind]
        context=remember(kind,data[field]??input[field])
      }
      return context?{...result,context}:result
    },
    resolve(kind,input,block,schema){
      if(kind==='cloud'&&schema.shape.connection_id&&input.context_id===recent.get('local')?.context_id)kind='local'
      const row=recent.get(kind)
      if(!row||input.context_id!==row.context_id)
        return block('context_expired','目标已过期、切换或不属于当前实例，请重新查询目标。')
      const field=fields[kind]
      if(input[field]&&input[field]!==row.value||input.subscription_name||input.ssh||
        kind==='local'&&input.router_id||kind==='cloud'&&input.connection_id)
        return block('context_changed','显式目标与上下文冲突。切换时请移除 context_id，重新核对新目标。')
      const {context_id,...rest}=input
      return kind==='service'?rest:{...rest,[field]:row.value}
    },
    suggest(request,candidate,kind){
      if(candidate.input?.subscription_name||candidate.input?.id&&/这条/.test(request)&&!/刚才|刚刚|上一个|上一条/.test(request))return
      if(!kind||!/(这个|那个|这条|那条|这台|那台|上一个|上一条|刚才|刚刚|同一|继续用)/.test(request))return
      const row=recent.get(kind)
      if(!row||candidate.needs_target||candidate.input?.id&&candidate.input.id!==row.value||
        (kind==='local'||kind==='cloud')&&lastRouter!==kind){
        candidate.needs_target=true
        delete candidate.input
        return
      }
      candidate.input={...candidate.input,context_id:row.context_id}
    }
  }
}
