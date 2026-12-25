import {z} from 'zod'

export const wizardText=z.string().trim().min(1).max(300).refine(s=>!/:\/\/|[\x00-\x08\x0e-\x1f]|(?:token|password|密钥|密码|私钥)\s*[=:：]|Bearer\s+\S+|BEGIN [\w ]*PRIVATE KEY/i.test(s))

// Classify the speech act separately from finding the business operation.
// Callers pass text with quoted labels masked, never names from the inventory.
const change=/升级|更新|刷新|暂停|恢复|改名|重命名|解绑|删除|添加|追加|部署|发布|重发|开启|关闭|轮换|修复|设置|修改|调整/
const question=/多久|多长时间|几小时|多频繁|频率|周期|间隔|什么时候|何时|上次更新|最近.{0,5}更新|更新时间|有没有|要不要|需不需要|是否需要|有必要|会不会|能否|[吗呢？?]\s*$/u
const conditional=/(?:就|再|才|则|后)(?:请|帮我|自动|重新|再|执行)*(?:升级|刷新|更新|重发|发布)|失败(?:时|的话)|验证.*(?:失败|成功)|(?:检查|确认).*部署.*复用/
const preview=/预览|先出计划|升级(?:方案|计划)|先让我过目/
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
  if(/[吗呢？?]\s*$/.test(text))return true
  if(!change.test(text)||preview.test(text)||conditional.test(text))return false
  return question.test(text)||/(?:仅|只)(?:想|需要)?(?:了解|咨询|询问|查询|问)|请问|该不该|查一下.*更新|查看.*更新|查询.*更新/.test(text)
}
export const scheduleQuestion=text=>/订阅/.test(text)&&/刷新|更新|重发|定时/.test(text)&&
  /多久|多长时间|几小时|频率|周期|间隔|多频繁/.test(text)

// Remove time qualifiers only in read-only queries. Never relax target
// recognition for a change or for a quoted label.
export function querySubject(text){
  return text.replace(/^(?:请问|帮我看看|想知道|想了解|告诉我|先查一下|查一下|查看|查询|看看|检查一下|请|我)+/,'')
    .replace(/订阅(?:的)?(?:最近|上次|上一次|最后|多久|多长|几小时|每隔|定时|自动|会不会|多频繁|要不要|需不需要|频率|周期|更新时间|什么时候|何时|是否).*/,'订阅')
}
