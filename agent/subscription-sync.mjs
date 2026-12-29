// Classify existing evidence only. Heartbeats and sample windows are not
// refresh timers, and a successful test download does not load OpenClash.
const descriptions={
  current:['已同步','无需刷新。'],
  derived:['同一基础版的不同家庭排序','如需核实分组顺序，请核对设备当前下发版本。'],
  waiting:['等待计划刷新','到下次单文件刷新后核对新上报。'],
  overdue:['已超过计划刷新时间','核对定时服务、最近下载和 OpenClash 加载结果。'],
  download_failed:['订阅下载失败','核对路由器到订阅服务的连接和订阅授权。'],
  not_loaded:['已下载，尚未加载','文件已与当前订阅一致，请检查 OpenClash 重载和运行节点。'],
  transformed:['发现配置转换或覆写','核对 OpenClash 转换、过滤及 DNS 覆写，勿强制覆盖。'],
  runtime_mismatch:['运行节点与订阅不一致','核对实际运行的配置文件、代理组与节点映射。'],
  older_base:['上报对应历史基础版','在已关联的管理设备上核对定时计划和文件加载状态。'],
  base_only:['仅匹配基础版','核对家庭排序的实际下发和刷新时间。'],
  same_nodes:['节点相同，配置版本不同','核对分组顺序和配置覆写，不能据此断定已加载。'],
  nodes_differ:['上报节点与当前发布不同','核对文件、订阅转换和最近一次刷新结果。'],
  unknown:['同步证据不足','在能连接路由器的设备上用 router.diagnose 核对订阅。']
}
function result(state,details){
  const [label,advice]=descriptions[state]
  return {state,label,advice,last_match_at:null,next_refresh_at:null,lag_seconds:null,...details}
}
const timestamp=s=>typeof s==='string'&&Number.isFinite(Date.parse(s))?Math.floor(Date.parse(s)/1000):null

export function cloudSync(report,now){
  const sync=report?.sync,relation=sync?.state??'unknown',published=timestamp(sync?.published_at)
  const at=report?.measured_at
  const recent=Number.isSafeInteger(at)&&at<=now&&now-at<=900
  const aligned=recent&&published!==null&&at>=published
  const state=aligned&&['current','derived','base_only','older_base','same_nodes','nodes_differ'].includes(relation)?relation:'unknown'
  return result(state,{evidence:'cloud',relation,observed_at:at??null,recent,
    ...(state==='current'&&{label:'上报版本与当前下发一致',advice:'云端未核对设备运行配置。'}),
    published_at:published,last_match_at:sync?.last_match_at??null,
    lag_seconds:state==='older_base'?now-published:null,runtime:'unknown'})
}

function nextHour(at,minute,offset){
  const adjusted=at+offset
  const due=Math.floor(adjusted/3600)*3600+minute*60
  return (due>adjusted?due:due+3600)-offset
}

export function localSync({checked={},publishedAt,now,matchesSource,runtime,transformed=false,downloadFailed=false}){
  const published=timestamp(publishedAt)
  const timer=checked.timer
  const schedule=checked.enabled&&checked.scoped&&checked.minutes===60&&Number.isInteger(checked.minute)&&
    checked.minute>=0&&checked.minute<60&&Number.isSafeInteger(timer?.since)&&timer.since>0&&timer.since<=now&&
    timer?.service_enabled&&timer.service_running&&timer.running>0&&timer.owner&&timer.tab_dir&&!timer.pending&&
    Number.isInteger(checked.utc_offset)&&Math.abs(timer.clock-now)<=120
  const next=schedule?nextHour(now,checked.minute,checked.utc_offset):null
  const first=schedule&&published!==null&&published<=now?
    nextHour(Math.max(published,timer.since),checked.minute,checked.utc_offset):null
  const fields={evidence:'device',observed_at:now,published_at:published,
    last_match_at:matchesSource&&runtime==='aligned'?now:null,
    next_refresh_at:next,first_due_at:first,lag_seconds:matchesSource===false&&published!==null&&published<=now?now-published:null,
    matches_source:matchesSource??null,runtime:runtime??'unknown'}
  const state=code=>result(code,fields)
  if(downloadFailed)return state('download_failed')
  if(transformed)return state('transformed')
  if(runtime==='not_loaded'&&matchesSource)return state('not_loaded')
  if(runtime==='mismatch'||runtime==='not_loaded')return state('runtime_mismatch')
  if(matchesSource&&runtime==='aligned')return state('current')
  if(matchesSource===false&&first!=null)return state(now<first?'waiting':'overdue')
  return state('unknown')
}
