import {z} from 'zod'

export const wizardText=z.string().trim().min(1).max(300).refine(s=>!/:\/\/|[\x00-\x08\x0e-\x1f]|(?:token|password|密钥|密码|私钥)\s*[=:：]|Bearer\s+\S+|BEGIN [\w ]*PRIVATE KEY/i.test(s))

// Classify the speech act separately from finding the business operation.
// Callers pass text with quoted labels masked, never names from the inventory.
const change=/升级|更新|刷新|暂停|恢复|改名|重命名|解绑|删除|添加|追加|部署|发布|重发|开启|关闭|轮换|修复|设置|修改|调整/
const question=/多久|多长时间|几小时|多频繁|频率|周期|间隔|什么时候|何时|上次更新|最近.{0,5}更新|更新时间|有没有|要不要|需不需要|是否|有必要|会不会|能否|能不能|是不是|为什么|为何|怎么回事|正不正常|正常不正常|成功了?没有|[吗呢？?][。！!\s]*$/u
const conditional=/(?:就|再|才|则|后)(?:请|帮我|自动|重新|再|执行)*(?:升级|刷新|更新|重发|发布)|失败(?:时|的话)|验证.*(?:失败|成功)|(?:检查|确认).*部署.*复用/
const preview=/预览|先出计划|升级(?:方案|计划)|先让我过目/
const inspect=/(?:检查|查看|查询|查一下|看一下|看看|看下|查查|分析|诊断|核对|了解|咨询)/
const explicitlyRead=/只读|仅查|只查|只是?看|仅看|光看|只想知道|不做(?:任何)?修改|只(?:做)?检查|仅检查|(?:不|别)(?:要)?(?:动|改|修改)配置|仅查看|只查看|(?:^|[，,。\s])(?:不修改|不改动|不执行任何操作|禁止写入)(?=$|[，,。\s])/
export const previewRequest=text=>/(?:不要|暂不|先不|禁止|别)执行|预览/.test(text)||
  preview.test(text)&&!/等我确认|先问我|经我同意/.test(text)
// Words like “刷新” can be the object of a question. In particular, the
// absence of a question mark is never affirmative evidence of a command.
export function healthQuestion(text){
  if(conditional.test(text)||preview.test(text)||/是否需要|需不需要|要不要|下载|回执|升级|部署|验证弹窗|套餐余额|剩余流量/.test(text))return false
  if(/(?:订阅|机场|来源).*(?:健康|体检|缓存|拉取失败|访问受限|通过率|有没有问题)|(?:缓存|健康|体检).*(?:订阅|机场|来源)/.test(text))return true
  if(/订阅.*同步|同步.*订阅/.test(text)&&(inspect.test(text)||question.test(text)||/同步状态/.test(text)))return true
  if(/软路由|路由器|openclash/i.test(text)&&/旧订阅|订阅.*同步|同步.*订阅|订阅.*生效/.test(text))
    return inspect.test(text)||question.test(text)||/旧订阅|未同步|不同步/.test(text)
  return /订阅/.test(text)&&!scheduleQuestion(text)&&
    (/(?:刷新|更新).*(?:正常|异常|是否|情况|成功|运行|状态)|(?:正常|成功)(?:自动|定时)?刷新|订阅(?:的)?(?:是否|还)?正常/.test(text)||
      inspect.test(text)&&/刷新/.test(text)&&!progressQuestion(text))
}
export function healthSubject(text){
  // Strip known question phrases only. Preserve names for exact resolution.
  return text.replace(/^(?:帮我|请|看看|看一下|检查一下|检查|查看|分析|诊断|为什么|为何|看下|查一下|查询)+/,'')
    .replace(/^(?:软路由|路由器|openclash)(?:在线)?，?(?:为什么)?(?:还是|使用)?旧订阅[?？]*$/i,'')
    .replace(/^(?:软路由|路由器|openclash)(?:和|与)(?:服务器|云端|服务端)的?(?=订阅)/i,'')
    .replace(/^(?:上次|最近|上一次)(?:刷新|更新)?(?=订阅)/,'')
    .replace(/订阅(?:的)?(?:机场的?|来源的?)?(?:健康|体检|定时|是否正常|正常|缓存|刷新情况|同步|什么时候刷新|有几个节点使用缓存)[^「，]*$/,'订阅')
    .replace(/的?(?:机场|来源)(?:有没有问题|健康情况|通过率|拉取失败)[?？]*$/,'订阅')
}
const how=/如何|怎么(?!样|回事|这么|那么)|怎样|操作方法|操作步骤|使用说明|向导说明|操作说明|教程|帮助|(?:升级|部署|安装)的?(?:流程|步骤|风险)|(?:有什么|会有什么|有何|有哪些)(?:影响|风险)/
const explain=/^(?:我|请|只|仅|想|先|帮我|麻烦|能否|只是|需要)*(?:说说|讲讲|问问|问下|问一下|咨询|介绍|了解|解释|说明一下)/
export const adviceOnly=text=>/(?:只|仅)(?:需要|想|要|请|给我)?(?:推荐|告诉我.*入口)|哪个入口|用哪个工具/.test(text)
// A fallback such as “确认后若断网，查原任务结果” must not replace the
// primary request. Only classify a progress query in the opening clause.
export const progressQuestion=text=>/(?:升级|部署|刷新|执行|任务)的?(?:进度|结果|完成了没|到哪一步)|(?:查|看|核对).*?(?:升级|部署).*?(?:进度|结果)/.test(text.split(/[，。！,;；\n]/,1)[0])

export function helpTopic(text){
  if(adviceOnly(text)||progressQuestion(text)||!how.test(text)&&!(explain.test(text)&&change.test(text)))return
  for(const [pattern,topic] of [
    [/分组|策略|模板|编译/,'policy'],[/软路由|路由器|采集器/,'router'],
    [/服务|部署|主机|升级/,'server'],[/订阅|机场|来源/,'subscription'],
    [/草稿|恢复|回执/,'recovery'],[/向导|纠错/,'wizard'],[/条件|连续任务/,'sequence']
  ])if(pattern.test(text))return 'help.'+topic
  return 'help'
}

// Keep negation local. “只升级服务端，软路由先不用升级” has a positive
// operation and a scope restriction. Neither clause may erase the other.
export const declined=part=>/(?:别再|不再|不必|不想|不打算|不准备|不希望|不考虑|不需要|先别|暂时别|不用再|无需再|别帮我|别给我|别把|别将|取消|停止|放弃|拒绝|不同意|不要再|缓一缓|暂缓)/.test(part)&&change.test(part)
export const noAction=text=>!/[，,；;。！\n].+/.test(text)&&!question.test(text)&&!preview.test(text)&&
  (declined(text)||/^(?:请|我|暂时|先)*(?:别|不再|不要|不用|无需|暂不|禁止|不必)/.test(text)&&change.test(text))
export function inquiry(text){
  if(progressQuestion(text)||helpTopic(text))return true
  if(adviceOnly(text))return false
  if(explicitlyRead.test(text.replace(/(?:只|仅)(?:是|想)?看(?:一下)?预览/g,'预览'))||healthQuestion(text)||/[吗呢？?][。！!\s]*$/.test(text))return true
  // A request to reuse a connection may explicitly exclude a second deployment.
  if(!change.test(text.replace(/(?:不要|避免|无需|不必)重复部署/g,''))||preview.test(text)||conditional.test(text))return false
  return question.test(text)||/(?:仅|只)(?:想|需要)?(?:了解|咨询|询问|查询|问)|请问|该不该|查一下.*更新|查看.*更新|查询.*更新/.test(text)||
    inspect.test(text.split(/[，,；;。]/,1)[0])&&!/已有服务就复用|有就复用|优先复用/.test(text)||
    /^(?:「[^」]+」)?订阅(?:的|定时|自动)*(?:刷新|更新)[。！!\s]*$/.test(text)
}
export const scheduleQuestion=text=>/订阅/.test(text)&&/刷新|更新|重发|定时/.test(text)&&
  /多久|多长时间|几小时|频率|周期|间隔|多频繁/.test(text)

// Remove time qualifiers only in read-only queries. Never relax target
// recognition for a change or for a quoted label.
export function querySubject(text){
  return text.replace(/^(?:请问|帮我看看|想知道|想了解|告诉我|先查一下|查一下|查看|查询|看看|检查一下|请|我)+/,'')
    .replace(/订阅(?:的)?(?:最近|上次|上一次|最后|多久|多长|几小时|每隔|定时|自动|会不会|多频繁|要不要|需不需要|频率|周期|更新时间|什么时候|何时|是否).*/,'订阅')
}
