// An independent inventory of requested effects. Never infer permission from
// the presence of a verb, and never silently run a subset of a compound task.
import {stepName} from './workflow-rules.mjs'
import {builtinGroup,templateFor} from './workflow-language.mjs'
import {regionList} from './workflow-phrases.mjs'

const actions=[
  ['subscription.verify',/验证.{0,16}(?:订阅|下载)|核验.*下载|下载验证|检查.*下载/],
  ['subscription.refresh',/刷新|重新发布|重发|更新(?:一下)?[^，]{0,14}订阅/],
  ['source.add',/(?:添加|新增|追加|增加)[^，]{0,12}(?:机场|来源)/],
  ['source.detach',/(?:删除|去掉|解绑|移除|清理)[^，]{0,12}(?:机场|来源)/],
  ['server.upgrade',/(?:升级|更新)(?:一下)?(?:云端|服务端|服务器)|(?:云端|服务端|服务器)升级/],
  ['subscription.rename',/改个?名|重命名|改叫/],
  ['subscription.pause',/暂停/],
  ['subscription.resume',/恢复(?!备份|快照)/],
  ['policy',/(?:策略组|分组|自动切换|ai\s*组?).{0,10}(?:改为|调整为|设为|改成|只保留|只允许|使用|切换到)|(?:设置|配置|修改|调整|批量编辑).*分组/i],
  ['monitor',/(?:开启|关闭|修改|调整).*监控/],
  ['server.backup',/备份/]
]
const localActions=new Set(['subscription.rename','subscription.pause','subscription.resume'])
const descriptions={
  'subscription.verify':'验证下载','subscription.refresh':'刷新订阅','source.add':'追加机场',
  'source.detach':'解绑机场','server.upgrade':'升级服务端','subscription.rename':'改名',
  'subscription.pause':'暂停订阅','subscription.resume':'恢复订阅','server.backup':'备份服务端',
  policy:'分组配置','policy.batch':'整批分组和地区限制',monitor:'监控设置',additional_action:'附加操作'
}
function failure(required,missing){
  const scope=missing.map(k=>descriptions[k]).join('、')||'操作顺序和范围'
  return {reason:'incomplete_request',required,missing,
    message:'无法完整核对'+scope+'。请保留全部目标和条件，未单独执行其中任何一步。'}
}

export function checkActions(text,candidates){
  if(candidates.some(c=>c.needs_target))return
  const required=actions.filter(([action,re])=>re.test(text)&&
    (!localActions.has(action)||!/软路由|路由器|采集器|监控|快照|恢复.*备份/.test(text))).map(([action])=>action)
  if(required.length&&/(?:，|并且|并|同时|之后|后)(?:再|顺便|另外|请|帮我)*(?:导出|复制|重启|重新部署|迁移|撤销)/.test(text))
    return failure(required,['additional_action'])
  if(required.length<2)return
  const covered=new Set()
  for(const {intent,input} of candidates){
    if(intent==='workflow.run'){
      for(const step of input?.steps??[])covered.add(stepName(step))
    }else if(intent==='subscription.edit'){
      covered.add(input?.values?.paused===undefined?'subscription.rename':
        input.values.paused?'subscription.pause':'subscription.resume')
    }else if(intent.startsWith('policy.'))covered.add('policy')
    else if(intent==='monitor.patch')covered.add('monitor')
    else covered.add(intent)
  }
  if(covered.has('subscription.autoname'))covered.add('subscription.rename')
  if(covered.has('source.cleanup'))covered.add('source.detach')
  const missing=required.filter(action=>!covered.has(action))
  if(missing.length||candidates.length!==1)return failure(required,missing)
}

const preset=value=>templateFor(value,true)
const groupVerb=/^(?:改为|改成|切换到|调整为|设置?为|换成|用|使用|选(?:择)?)\s*/
const regionVerb=/^(?:只(?:保留|允许|用)|仅(?:允许|保留)?|允许地区(?:改为|设为)|允许)\s*/
const instruction=/(自动切换|ai|proxies|final)\s*(?:策略组|分组|组)?\s*(?=改为|改成|切换到|调整为|设置?为|换成|用|使用|选|只保留|只允许|仅|允许)/gi
const unsupported=()=>failure(['policy.batch'],['policy.batch'])

// Recognise only complete, closed template edits. New groups, custom
// references and partial matches require a fresh, explicit batch wizard.
export function groupBundle(text,excluded=''){
  const source=text.replace(/[「“"]((?:自动切换|ai|proxies|final))[」”"]/gi,'$1')
    .replace(/，(?:等|等待)我确认$/,'')
    .replace(/，(?:请)?(?:先|只|只到)?(?:看|整批)?(?:预览|编译)(?:一下)?$/,'')
    .replace(/，(?:保留|不改)(?:原有?)?引用和域名$/,'')
  const checked=(target,requested)=>{
    if(requested.some(g=>excluded.toLowerCase().includes(g.name.toLowerCase())))
      return {reason:'constraint_conflict',message:'同一分组同时被指定修改和排除，请核对后再发起整批请求。'}
    return {target,requested}
  }
  const pair=/^(.*?)(自动切换|ai|proxies|final)(?:分组|组)?(?:和|与|、)(自动切换|ai|proxies|final)(?:这)?(?:两个)?(?:分组|组)?分别(?:设为|改成|改为|使用)([^，和与、]+)[和与、]([^，和与、]+)$/i.exec(source)
  if(pair){
    const requested=[{name:builtinGroup(pair[2]),preset:preset(pair[4])},{name:builtinGroup(pair[3]),preset:preset(pair[5])}]
    if(requested[0].name===requested[1].name||requested.some(g=>!g.preset))return unsupported()
    return checked(pair[1]+'分组',requested)
  }
  const terms=[...source.matchAll(instruction)]
  const edits=source.match(/(?:改成|改为|调整为|设置?为|切换到|只保留|只允许)/g)??[]
  if(terms.length<2){
    // A second, unparsed group reference must not disappear just because
    // only the first group had a recognisable template.
    if(terms.length&&/[，、并](?:且|同时|另外|顺便|再)?(?:把|将)?\s*(?:自动切换|ai(?!\s*优选)|proxies|final|[^，]{1,12}?(?:组|分组))/.test(source.slice(terms[0].index).toLowerCase()))return unsupported()
    if(terms.length&&/[，并](?:且|同时|另外|顺便|再)?(?:请|帮我)?(?:配置|设置|修改|调整|新增|移除|导出|启用|关闭|删除|开启)/.test(source))
      return unsupported()
    if((terms.length||/分组/.test(source))&&edits.length>1&&!/AI\s*优选[，且]?(?:只允许|只保留)/i.test(source))return unsupported()
    if(terms.length&&/(?:自动切换|ai|proxies|final)(?:分组|组)?(?:和|与|、)(?:自动切换|ai|proxies|final)/i.test(source))return unsupported()
    return
  }
  const requested=[]
  const prefix=source.slice(0,terms[0].index).replace(/，(?:请)?(?:使用|用)?(?:多组|批量)向导，?$/,'')
  if(/(?:操作|修改|编辑|设置|添加|调整|切换|更改|改成|改为).{0,16}(?:，|并)/.test(prefix))return unsupported()
  for(const [i,m] of terms.entries()){
    const name=builtinGroup(m[1])
    if(requested.some(g=>g.name===name))return unsupported()
    const value=source.slice(m.index+m[0].length,terms[i+1]?.index)
      .replace(/(?:，|并且|并|同时|和|与|、)(?:再|同时)?(?:把|将)?\s*$/,'').trim()
    const regionsOnly=regionVerb.test(value)
    if(!regionsOnly&&!groupVerb.test(value))return unsupported()
    const [template,areas,...rest]=regionsOnly?['privacy',value]:
      value.replace(groupVerb,'').split(/[，且]\s*(?=只保留|只允许|允许|仅)/)
    const kind=preset(template)
    if(!kind||rest.length||regionsOnly&&name!=='Ai'||areas&&kind!=='privacy')return unsupported()
    const change={name,preset:kind}
    if(areas){
      const regions=regionList(areas.replace(regionVerb,''))
      if(!regions)return {reason:'unclear_regions',message:'无法核对所有地区，整批未生成计划。'}
      change.allowed_regions=regions
      if(regionsOnly)change.region_only=true
    }
    requested.push(change)
  }
  return checked(prefix.endsWith('分组')?prefix:prefix+'分组',requested)
}
