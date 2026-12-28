// Parse only local vocabulary. Free text cannot introduce an action, source
// ID, permission, host or subscription. The inventory resolves target names.
import {conflict,sequenceError,stepName} from './workflow-rules.mjs'

const effects={
  restart:/重启|中断|停机|停服|断服|停止服务/,
  publish:/发布|重发|刷新|重筛|更新订阅|更新链接/,
  router:/软路由|路由器|采集器|openclash/i,
  server:/服务器|服务端|云端|实例/,
  write:/任何(?:变更|修改|写入)|写操作|写入|保存配置|(?:动|改|调整)配置|(?:动|修改|改动)(?:当前|这条|该)?订阅(?=$|和|与|、)/,
  other_subscriptions:/(?:其他|其它|别的)订阅/
}
const prohibit=/(?:不要|不用|无需|禁止|不许|不能|不允许|不得|暂不|先不|别|不再|不可|不)(?:再|自动|进行|做|要)?(?:重启|中断|停机|停服|断服|停止|发布|重新发布|重发|刷新|重筛|更新|升级|动|改|调整|删除|移除|取消|影响|清除|解绑|操作|碰|写|保存|任何|(?:服务端|服务器|云端|软路由|路由器|采集器|openclash))/i
export function restrictions(clauses){
  const found=new Set()
  for(const part of clauses){
    const start=part.search(prohibit)
    if(start<0&&!/保持不变|不能动|不要动|保留(?:其他|其它)订阅/.test(part))continue
    const denied=part.slice(Math.max(0,start))
    for(const [key,word] of Object.entries(effects)){
      if(word.test(denied)||(['router','server'].includes(key)&&word.test(part)&&/不动|别动|保持不变|不升级|不更新|不改/.test(part)))
        found.add(key)
    }
  }
  return [...found]
}
export function enforceGuidance(candidates,forbid){
  for(const candidate of candidates){
    if(!['viawisp_plan','viawisp_recover'].includes(candidate.tool))continue
    const {intent,input}=candidate
    const denied=conflict(intent,{...input,forbid})
    if(denied)return denied
    // Carry restrictions through subsequent previews, including effects
    // that only become known when the server reports shared bindings.
    const dynamic=intent==='workflow.run'?input?.steps.some(s=>stepName(s).startsWith('source.'))||forbid.includes('other_subscriptions'):
      /^(source|policy|profile|subscription|monitor)\.|^undo$/.test(intent)
    if(input&&dynamic&&forbid.length)input.forbid=forbid
  }
}

const presets=[
  ['basic',/基础(?:模式|策略|模板)?|客户端(?:自动)?测速|本地测速|url-test|basic/i],
  ['performance',/综合优选|性能优选|性能模式|服务端优选|performance/i],
  ['privacy',/ai\s*优选|隐私优选|隐私模式|privacy/i]
]
const groupNames=['自动切换','Proxies','Ai','Final']
export const builtinGroup=value=>groupNames.find(name=>name.toLowerCase()===value.toLowerCase())
export function templateFor(text,exact=false){
  const value=text.trim()
  const matches=presets.filter(([,pattern])=>{
    const match=pattern.exec(value)
    return match&&(!exact||match[0].length===value.length)
  })
  if(matches.length===1)return matches[0][0]
}
// Only unambiguous built-in labels may be suggested. Custom names are
// selected later from the verified profile, never turned into include edges.
export function compileRequest(text){
  const matches=[...text.matchAll(/的\s*(?:[「“"]([^」”"]{1,80})[」”"]|(自动切换|Proxies|Ai|Final))\s*(?:策略组|分组|组)/giu)]
  if(matches.length!==1)return {target:text}
  const [phrase,quoted,known]=matches[0]
  const group=builtinGroup(quoted??known)
  const target=text.replace(phrase,'的分组')
  return {target,...(group&&{group})}
}
export function groupRequest(text){
  if(!/分组|策略组|组(?:改|换|切换|调整|设)/.test(text)||/编译|只读|检查|查看|新建|创建|新增/.test(text))return
  const m=/(?:改成|改为|换成|设为|设置为|切换到|调整为|调整成|使用)(.+)$/u.exec(text)
  if(!m)return
  const preset=templateFor(m[1])
  if(!preset)return
  const prefix=text.slice(0,m.index)
  const label=prefix.split('的').at(-1).replace(/(?:策略组|分组|组)\s*$/,'')
    .replace(/^[「“"]|[」”"]$/g,'').trim()
  const group=builtinGroup(label)
  // A quoted group is not a second subscription name.
  const target=prefix.replace(/[「“"][^」”"]+[」”"]\s*(?:策略组|分组|组)\s*$/u,'')
  return {target,preset,...(group&&{group})}
}

export const autoName=/(?:按机场名(?:称)?(?:用短横线|用-)?(?:自动)?(?:改名|命名|重命名)|自动按机场名命名|订阅名称按机场名称用短横线连接)/g
const verbs=[
  ['subscription.autoname',autoName],
  ['server.upgrade',/(?:升级|更新)(?:一下)?(?:服务器|服务端|云端)|(?:服务器|服务端|云端)升级/g],
  ['subscription.verify',/(?:核验|验证|校验|检查)(?:一下)?[^，]{0,24}?(?:订阅|下载)|下载验证|检查下载/g],
  ['source.cleanup',/(?:清理|移除|去掉|解绑|删除)[^，]{0,12}?(?:失效|无效|不可用|过期)[^，]{0,8}?(?:机场|来源)/g],
  ['source.add',/(?:追加|添加|新增|增加)[^，]{0,12}?(?:机场|来源)/g],
  ['subscription.refresh',/刷新|重新发布|重发|更新(?![^，]{0,12}(?:服务端|服务器|云端))(?:一下)?[^，]{0,20}?订阅/g]
]
const unsupported={reason:'unsupported_condition',message:'无法安全确定执行条件或顺序。请明确前置检查、触发条件和后续操作，未生成写入计划。'}
const incomplete={reason:'incomplete_request',message:'请求包含无法一并核验的步骤。请核对任务顺序和目标，未单独执行其中任何一步。'}
// Don't silently drop an unmodelled action or predicate while constructing a sequence.
export function checkCoverage(text,task,excluded){
  text=text.replace(/(?:如果|若)(?:断网|断线|超时)，?(?:请|先|只)?查(?:询|看)?(?:原|上次)?(?:任务|回执)(?:结果|进度)?$/,'')
  const writes=/刷新|重发|发布|更新|升级|清理|移除|解绑|删除|改名|改个?名|添加|追加|新增|修改|调整|开启|关闭|部署|暂停|恢复|改成|改为|只保留/
  if(!writes.test(text))return
  const sequence=task?.steps?.map(stepName)??[]
  // A condition in a negative clause is still a condition. Never reduce
  // "if it's healthy, leave it alone" to a bare refresh.
  if(/(?:如果|若|除非|不符合|达不到|未达到|不纯净|失败|不稳定).*(?:不要|不许|禁止|不允许|暂不|先不)/.test(excluded)||
    /(?:如果|若|正常|成功|没问题|恢复了).*(?:别改|别动|不动|不要(?:再)?更新|不用刷新|不用更新)/.test(excluded)||
    /(?:失败|通过|正常|成功|需要|有更新)(?:时|后|了)?(?:而且|并且|同时|且|或是|或者)/.test(text))
    return unsupported
  if(/少于|多于|低于|高于|超过|大于|小于|不稳定|(?:延迟|负载|速度|纯净度).{0,6}[高低慢快]|连续|视情况|满足条件|的时候|有问题|不行|异常时|超时.{0,6}(?:就|再|才)|[<>≤≥]/.test(text)||
    /(?:如果|若|除非|否则|只有|前提|才(?:能|可)?(?:更新|升级|刷新|发布|改|清理|添加|追加)|成功后|通过后)/.test(text)&&
      !task?.upgrade&&!task?.steps?.some(step=>step.when))
    return unsupported
  if(/(?:软路由|采集器|路由器|openclash)/.test(text)&&/订阅|机场|来源/.test(text)&&
    /，|再|之后|完成后|并/.test(text))return incomplete
  if(sequence.includes('subscription.autoname'))text=text.replace(autoName,'')
  const extras=[/备份/,/重启/,/改个?名|重命名/,/回滚|还原/,/部署/,/设置|调整|配置|修改/]
  const extra=extras.filter(re=>re.test(text))
  if(extra.length&&(/(?:刷新|升级|更新|清理|追加|添加|验证下载|验证.{0,8}订阅)/.test(text)||extra.length>1)&&
      /然后|，|再|之前|前先|之后|成功后|完成后|并/.test(text))return incomplete
  if(/(?:追加|添加|新增|增加)[^，]{0,12}(?:机场|来源)/.test(text)&&
    /验证|下载|刷新|重发|发布|升级|清理|重启/.test(text)&&!sequence.includes('source.add'))return incomplete
  if(sequence.length&&/重启|备份|回滚|改个?名|重命名|拆分|开启|关闭|重置|切换分组|测速|延迟/.test(text))return incomplete
  if(sequence.length&&text.split('，').slice(1).some(part=>
    /^(?:再|接着|顺便|最后|同时)?(?:帮我)?(?:检查|查看|导出|复制|执行|删除|停用|暂停|恢复|运行)/.test(part)&&
    !/检查.*(?:订阅|下载)|删除.*(?:失效|无效|不可用|过期).*(?:来源|机场)/.test(part)))return incomplete
}
export function tasksInOrder(text){
  const needed=/(?:需要|必要|有更新|有新版本|版本不一致)(?:时|才|就|再|则|的话就|才需要|再进行|就进行)+(?:更新|升级)/.test(text)
  const failure=/失败|未通过|不通过|不成功|下载不了|无法下载|下载异常/
  const success=/(?:成功|通过|正常)(?:了|时|才|就|再|则|后|，|请|帮我|自动)*$/
  const stop=/(?:失败|未通过|不通过)(?:了|时|就|则|后|，)*(?:停止|跳过|结束|终止|不执行)/
  const conditional=/如果|若|除非|否则|才(?:去|执行|进行|自动)?(?:刷新|发布|重发|更新|升级|清理)/
  const mutating=/刷新|重发|重新发布|更新|升级|清理|移除|解绑|去掉|删除|追加|添加|新增/
  const gated=mutating.test(text)&&(conditional.test(text)||failure.test(text)&&!stop.test(text))
  if(/否则(?!停止|跳过|结束|不动|不执行)|除非/.test(text)&&gated)return unsupported
  if(/是否|有没有|要不要|能不能|[吗？?]/.test(text)&&!needed||/配置|修改|部署|备份|回滚|恢复/.test(text))
    return gated&&!/是否|有没有|能不能|[吗？?]/.test(text)?unsupported:undefined
  const tokens=verbs.flatMap(([step,re])=>Array.from(text.matchAll(re),m=>({step,index:m.index,end:m.index+m[0].length})))
    .sort((a,b)=>a.index-b.index)
    .filter((t,i,all)=>!i||all[i-1].step!==t.step||!/^(?:成功|通过|完成)/.test(text.slice(t.end)))
  if(needed){
    if(!/服务器|服务端|云端/.test(text))return unsupported
    const first=tokens.find(t=>t.step==='server.upgrade')
    if(!first)tokens.unshift({step:'server.upgrade',index:0,end:0})
    else if(first!==tokens[0])return unsupported
  }
  // “订阅下载失败才刷新” includes the check even without a leading verb.
  if(tokens[0]?.step==='subscription.refresh'&&/订阅(?:下载|验证|失败)/.test(text.slice(0,tokens[0].index))&&failure.test(text))
    tokens.unshift({step:'subscription.verify',index:0,end:0})
  const steps=[]
  for(const [i,{step,index}] of tokens.entries()){
    const prefix=text.slice(i?tokens[i-1].end:0,index)
    if(needed&&step==='server.upgrade')steps.push({step,when:'needed'})
    else if(failure.test(prefix)&&!stop.test(prefix)){
      if(/节点|测速|延迟|机场|次数|连续|超过|少于|大于|小于|网络|超时|权限|鉴权|余额|流量|到期|过期|登录/.test(prefix))return unsupported
      steps.push({step,when:'failure'})
    }else if(i>0&&success.test(prefix))steps.push({step,when:'success'})
    else if(step!=='subscription.verify'&&conditional.test(prefix)&&mutating.test(text.slice(index))&&!stop.test(prefix))return unsupported
    else steps.push(step)
  }
  if(gated&&!steps.some(s=>s.when)&&!stop.test(text))return unsupported
  if(!steps.length)return
  if(steps.length>5||sequenceError({steps}))return unsupported
  if(needed&&steps.length===1)return {upgrade:true}
  if(steps.includes('subscription.autoname')||steps.includes('source.cleanup')||steps.length>1&&(/订阅|下载/.test(text)||steps.includes('source.add')))return {steps}
  if(gated&&!stop.test(text))return unsupported
}
