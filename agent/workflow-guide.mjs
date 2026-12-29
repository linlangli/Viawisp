// Only catalogued operations, fixed options and verified inventory IDs can be suggested.
import {checkActions,groupBundle} from './workflow-coverage.mjs'
import {targets,maskLabels} from './workflow-targets.mjs'
import {impact} from './management.mjs'
import {autoName,checkCoverage,compileRequest,enforceGuidance,groupRequest,restrictions,tasksInOrder} from './workflow-language.mjs'
import {normalizeRequest,regionRequest} from './workflow-phrases.mjs'
import {stepName} from './workflow-rules.mjs'
import {declined,healthQuestion,healthSubject,inquiry,progressQuestion,querySubject,scheduleQuestion} from './workflow-intake.mjs'

const labels={
  'source.diagnose':'单机场拉取诊断',
  'interaction.check':'检查确认弹窗','subscription.schedule':'查询订阅刷新周期','workflow.resume':'恢复向导草稿',
  'server.emergency_gateway':'检查并修复应急网关',
  'server.emergency':'配置服务器应急节点','emergency.status':'查看应急节点',
  'policy.batch':'批量编辑分组','policy.batch.compile':'批量编译分组',
  'workflow.run':'按步骤处理订阅','source.cleanup':'核对失效机场','policy.wizard':'引导配置分组策略',
  versions:'检查组件版本','workflow.latest':'查询最近任务',
  'server.setup':'检查并复用服务或部署','server.connect':'接入已有服务','server.upgrade':'升级服务端',
  'server.backup':'备份服务端','server.restore':'恢复服务端快照','server.repair':'修复服务端',
  'server.pair':'配对主机','server.site':'配置站点','auth.migrate':'迁移本机凭证',
  'router.upgrade':'升级软路由采集器','router.setup':'接入软路由','router.discover':'检查设备登记与本机关联',
  'router.status':'查看软路由状态','router.collection':'调整软路由采集设置','router.diagnose':'诊断软路由',
  'subscription.health':'检查订阅健康','subscription.quota':'查看机场套餐',
  'subscription.setup':'引导创建订阅','subscription.verify':'验证订阅下载','subscription.refresh':'刷新订阅',
  'subscription.create':'发布新订阅','subscription.edit':'修改订阅','subscription.rollback':'回退订阅',
  subscription:'查看订阅',source:'查看机场来源','source.import':'导入机场','source.add':'追加机场',
  'source.detach':'解绑机场',profile:'查看策略','profile.create':'新建策略','profile.patch':'修改策略',
  'policy.templates':'查看分组模板','policy.compile':'检查分组策略','policy.apply':'应用分组模板',
  network:'诊断网络质量',monitor:'查看监控','monitor.patch':'修改监控',history:'查看发布历史',
  receipts:'查看近期回执',receipt:'核对变更回执',server:'检查服务状态',undo:'撤销变更'
}
const rules=[
  ['subscription.setup',/新建.*订阅|创建.*订阅|从零|首次.*订阅|一键.*订阅|部署.*订阅/],
  ['server.restore',/恢复.*(备份|快照|服务器)|还原.*服务/],['server.backup',/备份/],
  ['server.upgrade',/升级|更新版本|更新.*(?:服务|云端)|(?:服务|云端).*更新/],
  ['server.connect',/接入|连接|复用/],['server.setup',/部署|安装服务/],['server',/检查|状态|版本/],
  ['router.upgrade',/升级|更新/],['router.setup',/接入|安装|关联/],
  ['router.status',/纯观察|被动观察|业务活动/],['router.collection',/调整|设置|开启|关闭|暂停/],['router.status',/查看|状态|心跳/],
  ['router.discover',/登记|设备列表/],
  ['subscription.verify',/验证.*(下载|订阅)|订阅.*(下载|验证)|下载.*正常|(?:检查|查查|看下|看看|查一下).*下载/],
  ['subscription',/(?:构建|发布|刷新)(?:失败|错误|异常|诊断)|build_failed/i],
  ['network',/测速|延迟|质量|失败|卡顿|丢包|不稳定|网络异常|诊断|慢/],
  ['subscription.refresh',/(刷新|更新|重发|重新发布).*(订阅|那条|这条)|(订阅|那条|这条).*(刷新|更新|重发|重新发布)/],
  ['subscription.edit',/改名|重命名|换个?名|改个?名|改叫|暂停订阅|恢复订阅/],['subscription.rollback',/回退.*订阅|订阅.*回滚/],
  ['source.detach',/(移除|解绑|去掉|删除).*(机场|来源)/],['source.add',/(添加|新增|追加|增加).*(机场|来源)/],
  ['source.import',/导入.*(机场|来源)/],['source',/(查看|列出|检查).*(机场|来源)/],
  ['policy.wizard',/(策略|分组).*向导|向导.*(策略|分组)|(选择|配置|新增|新建|修改|调整|设置).*分组|配置.*策略/],
  ['policy.wizard',/应用.*(策略|模板|分组)/],['profile.patch',/(修改|调整).*(策略|分组)/],
  ['policy.compile',/编译|检查.*(策略|分组)/],['policy.templates',/模板/],
  ['profile',/查看.*(策略|分组)/],['monitor.patch',/(开启|关闭|修改).*监控/],['monitor',/监控/],
  ['receipts',/回执/],['history',/发布历史/],['subscription',/订阅/]
]
const serverWords=/服务端|服务器|云端|服务|部署|实例|主机|快照/
const routerWords=/软路由|路由器|采集器|openclash|纯观察|被动观察|业务活动/
const negative=/不能|不允许|不许|不得|不要|不需要|暂不|不用|无需|禁止|先不|^不(?:保存|写入|执行|提交|落盘)|保持不变|(?:别|不)(?:再)?(?:暂停|恢复|启用|停用|部署)|^保留(?:其他|其它)(?:订阅|分组|来源|机场)$|(?:别|不)(?:碰|影响|调整|操作|动|升级|更新|改|执行|清理|移除|去掉|解绑|删除|刷新|重发|重新发布|验证|配置)/
const changeQuestion=/是否|有没有|需要吗|要不要|能不能|检查|看看|查一下|[吗？?]/
const targetIntents=new Set(['subscription.health','subscription.quota','workflow.run','policy.wizard','subscription.verify','subscription.refresh','subscription.edit','source.add','source.detach',
  'subscription.rollback','profile.patch','monitor.patch','monitor','network','history','policy.batch','policy.batch.compile','policy.compile','policy.apply','subscription'])

export function recommend(request,env,lookup,repair){
  const picks=new Map()
  let forbid=[]
  const result=message=>{
    const candidates=[...picks.values()].slice(0,3)
    const denied=enforceGuidance(candidates,forbid)
    return denied?{...denied,candidates:[]}:{candidates,message}
  }
  const masked=maskLabels(request)
  request=masked.text
  const readonly=inquiry(request)||/(?:只|仅)(?:做|进行)?(?:离线)?编译|不(?:要)?(?:保存|写入|落盘)/.test(request)||
    /订阅.*(?:要不要|是否需要|需不需要|是不是要|有必要吗)(?:更新|刷新)/.test(request)
  const add=(intent,input={})=>{
    const tool=intent==='network'?'diagnose':lookup(intent)
    if(!tool||readonly&&['plan','recover'].includes(tool))return
    if(!picks.has(intent))picks.set(intent,{intent,tool:'viawisp_'+tool,title:labels[intent],
      ...(input===null?{needs_target:true}:{input})})
  }
  if(env.restart_required)return result('请先重启 Agent，重新发现已安装的功能。')
  if(env.migration_pending){
    add('auth.migrate')
    return result('请先核实原服务并单独预览凭证迁移。')
  }
  const text=normalizeRequest(request.replace(/https?:\/\/\S+/gi,''),env.subscriptions)
    .replace(/要不要|需不需要/g,'是否需要').replace(/能不能/g,'是否可以')
  const clauses=text.replace(/(订阅(?:下载)?)[，,；;]?(?:正常|没问题|没有问题)(?:的话)?(?:就)?(?:别动|不用动|不动|保持不变)[，,；;]\s*(?:如果)?失败(?=(?:就|再|才|则|请|帮我)*(?:刷新|重发|重新发布))/g,'$1失败')
    .replace(/(升级|更新)(服务器|服务端|软路由)(?=(?:先|暂时)?不(?:升级|更新))/g,'$1$2，')
    .replace(/(升级|服务端|服务器|机场|来源|订阅)(?=(?:不要|禁止|不能|不得)(?:重启|中断|发布|重发|重新发布))/g,'$1，')
    .replace(/(软路由|服务器|服务端|采集器)(?=(?:先|暂时)?(?:不|别|保持不变))/g,'，$1')
    .replace(/([^\s，。；])(?=(?:不要|别|不)(?:修改|改|动|调整)(?:其它|其他|别的)(?:组|分组|订阅))/g,'$1，')
    .split(/[，。！；,;!\n]|但是|但(?=不要|不准|禁止|不能|别)|不过|然后/u).map(x=>x.trim()).filter(Boolean)
  forbid=restrictions(clauses)
  const deniedClause=c=>negative.test(c)||declined(c)
  const positive=clauses.filter(c=>!deniedClause(c))
  const selected=positive.join('，'),excluded=clauses.filter(deniedClause).join('，')
  if(repair){
    const denied=excluded.replace(/(?:其他|其它|别的)订阅/g,'').replace(/「([^」]+)」/g,(q,v)=>masked.labels.get(v)??q)
    if(env.subscriptions?.some(row=>row.name&&denied.includes(row.name)))repair.excluded=true
  }
  const resolve=part=>targets(part,excluded,env,masked.labels,repair?.allowMissing?repair:undefined)
  const joined=selected.toLowerCase()
  const hasRouter=routerWords.test(joined),hasServer=serverWords.test(joined)
  const component=hasServer||hasRouter?joined:text.toLowerCase()
  const scope=routerWords.test(component)?(serverWords.test(component)?'all':'router'):serverWords.test(component)?'server':'all'
  const prior=progressQuestion(joined)||/(?:上次|上回|刚才|之前|最近).*(?:升级|任务|完成|结果|进度|执行)/.test(joined)
  const linkCheck=hasRouter&&/连通|连不|连上|连接|访问|可达|https|离线|上报失败/.test(joined)&&
    /服务|云端|https/.test(joined)&&!/升级|部署/.test(joined)
  const deviceCheck=/^(?:请|帮我|只读)*(?:核对|验证|检查|诊断)(?:一下)?(?:这台|本机已关联的)?(?:软路由|路由器|openclash)的?订阅(?:下载|文件)(?:(?:和|与|及)(?:加载|运行)(?:状态|节点)?)?[?？]?$/.test(joined)
  const compile=/编译/.test(selected)
  const batch=/(?:多个|多组|批量|一批|几个|[两二三四五六七八九十0-9]+个).{0,16}(?:分组|策略组)|多(?:分组|策略组)|(?:分组|策略组).{0,8}批量/.test(selected)&&
    /编译|批量|向导|编辑|修改|配置|调整|设置|新增|添加|新建|创建/.test(selected)
  const bundle=groupBundle(selected,excluded)
  if(bundle?.reason)return {...bundle,candidates:[]}
  const group=!bundle&&!batch&&!readonly&&!compile&&(regionRequest(selected)??groupRequest(selected))
  if(group?.reason)return {...group,candidates:[]}
  const rename=!readonly&&/^(?:请|帮我|给我|把|将|\s)*[「“"]?([^」”"，]{1,80}?)[」”"]?(?:订阅)?改(?:成|为)[^，]{1,80}$/.exec(selected)
  if(group?.group&&excluded.toLowerCase().includes(group.group.toLowerCase()))
    return {reason:'constraint_conflict',message:'分组目标与排除项冲突，未生成计划。',candidates:[]}
  const stateEdit=(/订阅/.test(selected)||/^(?:请|帮我|先|把|将)*(?:暂停|恢复).+/.test(selected))&&!/备份|快照|策略|分组|采集|监控|软路由|路由器|服务端|服务器|应急/.test(selected)&&
    /暂停|恢复/.test(selected)
  const task=!prior&&!readonly&&!hasRouter&&tasksInOrder(joined)
  if(task?.reason)return {...task,candidates:[]}
  if(batch&&(task?.steps||task?.upgrade||/升级|部署|添加机场|追加来源|清理机场|订阅改名|验证下载/.test(selected)))
    return {reason:'incomplete_request',message:'批量分组和其他操作需要分别核对目标与先后条件，尚未发起操作。',candidates:[]}
  const uncovered=!prior&&!readonly&&checkCoverage(joined,task,excluded)
  if(uncovered)return {...uncovered,candidates:[]}
  // Only parse a complete, single host binding. Never infer a suffix from
  // a bare host or drop a trailing condition when constructing a patch.
  const routeEdit=/^(?:请|帮我|给|为|把|将|\s)*(?:(「[^」]+」)(?:订阅)?的?)?(?:把|让|将)?\s*(域名后缀|精确域名|域名)?\s*((?:[a-z0-9][a-z0-9-]*\.)+[a-z][a-z0-9-]*)\s*(?:走|改走|指向)\s*([a-z0-9_\-\p{Script=Han}]+?)(?:分组)?$/iu.exec(selected)
  const quotaEdit=/^(?:请|帮我|给|为)*(?:(「[^」]+」)(?:订阅)?的?)?((?:把)?套餐信息放到节点名称(?:前面|后面)|开启套餐显示|关闭套餐显示|关闭节点上的套餐余额显示|只显示剩余流量|只显示剩余天数|到期前\s*\d+\s*天提醒|剩余流量低于\s*\d+%提醒)$/.exec(selected)
  const sourceCheck=/^(?:请|帮我|只预览|预览|\s)*((?:用|在)?本机(?:网络)?(?:单独|主动)?|单独|主动)诊断(?:「([^」]+)」(?:订阅)?的)?机场\s*(?:「([^」]+)」|([A-Za-z0-9_.-]{1,64}))$/.exec(selected)
  if(sourceCheck&&!readonly&&!excluded&&!request.includes('://')){
    const [,mode,subject,quoted,plain]=sourceCheck
    const source_name=masked.labels.get(quoted)??quoted??plain
    const target=resolve(subject?'「'+subject+'」':'')
    if(!/[:/?#@\\]/.test(source_name))add('source.diagnose',target&&{...target,source_name,...(mode.includes('本机')&&{local:true})})
  }else if(readonly&&healthQuestion(request)){
    // Keep explicit names intact, including unknown and ambiguous targets.
    add('subscription.health',resolve(healthSubject(selected)))
  }else if(routeEdit&&!readonly&&!excluded&&!changeQuestion.test(selected)&&!request.includes('://')){
    const [,subject,mode,host,groupName]=routeEdit
    const target=resolve(subject??'')
    const kind=mode==='域名后缀'?'suffix':'exact'
    add('profile.patch',target&&{...target,values:{routing:{[kind]:{[host.toLowerCase()]:groupName}}}})
  }else if(quotaEdit&&!readonly){
    const [,subject,option]=quotaEdit
    const n=Number(option.match(/\d+/)?.[0])
    const quota_label=option.includes('放到')?{position:option.endsWith('前面')?'prefix':'suffix'}:
      option.startsWith('到期前')?{warn_days:n}:option.startsWith('剩余流量')?{warn_percent:n}:
      {mode:option.startsWith('关闭')?'off':option.includes('流量')?'traffic':option.includes('天数')?'days':'both'}
    const target=resolve(subject??'')
    add('profile.patch',target&&{...target,values:{quota_label}})
  }else if(/^(?:请|帮我)*(?:查询|查看|看看|检查)(?:「[^」]+」(?:订阅)?的?)?(?:所有|全部)?(?:机场的?)?(?:套餐余额|流量余额|剩余流量|剩余天数)$/.test(selected)){
    add('subscription.quota',resolve(selected.match(/「[^」]+」/)?.[0]??''))
  }else if(readonly&&scheduleQuestion(selected)){
    add('subscription.schedule',resolve(querySubject(selected)))
  }else if(/^(?:请|帮我|我想)*(?:查看|查询|列出|显示)(?:当前)?(?:全部|所有)(?:的)?订阅(?:列表|清单)?(?:，有摘要时展开原查询详情)?$/.test(selected)){
    add('subscription')
  }else if(/^(?:请|帮我)?(?:测试|检查)\s*(?:viawisp\s*)?(?:确认|授权)?弹窗$/.test(joined)){
    add('interaction.check',{test:joined.includes('测试')})
  }else if(prior){
    add('workflow.latest',{scope,...(/升级/.test(joined)&&{upgrade:true})})
  }else if(task?.steps){
    const target=resolve(selected.replace(autoName,''))
    add('workflow.run',target&&{...target,steps:task.steps,
      ...(task.steps.includes('source.add')&&/(?:新的|全新|新机场)/.test(selected)&&{addition:'new'})})
  }else if(task?.upgrade){
    add('server.upgrade',{when:'needed'})
  }else if(bundle){
    const target=resolve(bundle.target)
    add(compile||readonly?'policy.batch.compile':'policy.batch',target&&{requested:bundle.requested,...target})
  }else if(batch){
    add(compile||readonly||/检查|核对|查看|只看/.test(selected)?'policy.batch.compile':'policy.batch',resolve(selected))
  }else if(compile){
    const {target:phrase,...options}=compileRequest(selected)
    const target=resolve(phrase)
    add('policy.compile',target&&{...target,...options})
  }else if(group){
    const {target:phrase,...options}=group
    const target=resolve(phrase)
    add('policy.wizard',target&&{...target,...options})
  }else if(stateEdit){
    const target=resolve(selected)
    if(/暂停/.test(selected)&&/暂停/.test(excluded)||/恢复/.test(selected)&&/恢复/.test(excluded))
      return {reason:'constraint_conflict',message:'订阅启停要求互相冲突，未生成计划。',candidates:[]}
    if(readonly||changeQuestion.test(selected)||/状态|查询|查看/.test(selected)&&!/改成|设为/.test(selected))add('subscription',target)
    else if(/暂停/.test(selected)&&/恢复/.test(selected))return {reason:'incomplete_request',message:'暂停和恢复方向冲突，请确认操作。',candidates:[]}
    else add('subscription.edit',target&&{...target,values:{paused:/暂停/.test(selected)}})
  }else if(rename&&env.subscriptions?.some(item=>item.name===(masked.labels.get(rename[1])??rename[1]))){
    add('subscription.edit',resolve(selected))
  }else if(deviceCheck){
    add('router.diagnose',{verify_subscription:true})
  }else if(linkCheck){
    add('router.diagnose',{check_service:true})
  }else for(const phrase of positive){
    const clause=phrase.toLowerCase()
    const server=serverWords.test(clause),router=routerWords.test(clause)
    if(/应急.*(?:网关|反代|转发)/.test(clause)&&/修复|补齐/.test(clause)&&!readonly&&!changeQuestion.test(clause)){
      add('server.emergency_gateway')
      continue
    }
    if(/应急节点|应急线路/.test(clause)){
      const action=/关闭|停用|禁用/.test(clause)?'disable':/轮换|重置/.test(clause)?'rotate':
        /启用|开启|打开/.test(clause)?'enable':null
      if(!action||readonly||changeQuestion.test(clause))add('emergency.status')
      else if(action==='enable'&&/部署/.test(clause))add('server.setup',{emergency:true})
      else add('server.emergency',{action})
      continue
    }
    if(readonly&&/订阅/.test(clause)&&/更新|刷新|改名|重命名/.test(clause)&&!server&&!router){
      add('subscription',resolve(querySubject(selected)))
      continue
    }
    if(server&&/升级(?:方案|计划)|升级.*(?:预览|过目)/.test(clause)&&!readonly){
      add('server.upgrade')
      continue
    }
    if(/版本|有更新|有新版本/.test(clause)||/升级|更新/.test(clause)&&(server||router)){
      if(!/预览|执行升级/.test(clause)&&(changeQuestion.test(clause)||readonly||/版本号|当前版本|查看版本/.test(clause))){
        add('versions',{scope})
        continue
      }
    }
    if(/(?:复用|继续使用).{0,8}(?:已有|现有|原来|已部署).{0,4}(?:服务|实例)/.test(clause)){
      add(env.service?'server.setup':'server.connect')
      continue
    }
    if(/接入.*新实例|新建.*实例/.test(clause)){add('server.setup');continue}
    for(const [intent,match] of rules){
      if(!match.test(clause))continue
      if(intent.startsWith('server.')||intent==='server'){
        if(!server)continue
      }else if(intent.startsWith('router.')&&!router)continue
      if(readonly&&['plan','recover'].includes(lookup(intent)))continue
      const input=intent==='router.status'?{view:/观察|业务活动/.test(clause)?'scenes':'collection'}:
        targetIntents.has(intent)?resolve(selected):{}
      if(intent==='source.add'&&!/已有|现有/.test(clause))
        add('workflow.run',input&&{...input,steps:['source.add'],...(/新的|全新|新机场/.test(clause)&&{addition:'new'})})
      else add(intent,input)
      if(intent==='server.upgrade'&&router)add('router.upgrade')
      break
    }
  }
  // server.setup already checks and reuses the current service.
  if(picks.has('server.setup')&&/已有服务就复用|有就复用|优先复用已有服务|继续使用现有实例|复用现有实例/.test(selected))
    picks.delete('server.connect')
  const incomplete=!prior&&!picks.has('subscription.health')&&checkActions(selected,[...picks.values()])
  if(incomplete)return {...incomplete,candidates:[]}
  if(!picks.size)return result('请说明目标和操作，或用空参数查看全部意图。')
  if(forbid.length){
    const denied=enforceGuidance([...picks.values()],forbid)
    if(denied)return {...denied,candidates:[]}
  }
  if(!env.service||env.permission!=='admin'||env.server_check==='admin_required'){
    for(const name of [...picks.keys()]){
      if(['policy.templates','server.connect','workflow.latest'].includes(name))continue
      if(!env.service&&['server.setup','subscription.setup'].includes(name))continue
      picks.delete(name)
      add('server.connect')
    }
    return result('请优先复用已部署实例。服务管理需要管理员连接。')
  }
  for(const name of [...picks.keys()]){
    if(picks.get(name).needs_target)continue
    if(['source.add','source.detach'].includes(name)&&env.server?.source_workflows===false||
      (name==='source.add'||name==='workflow.run'&&picks.get(name).input?.steps?.some(s=>stepName(s)==='source.add'))&&env.server?.source_preflight===false||
      ['policy.compile','policy.apply','policy.wizard','policy.batch','policy.batch.compile'].includes(name)&&env.server?.policy_templates===false||
      env.server_check==='upgrade_required'&&/^(source|profile|subscription|policy|monitor)\./.test(name)&&lookup(name)==='plan'){
      picks.delete(name)
      if(readonly||lookup(name)==='status'||serverWords.test(excluded))add('versions',{scope:'server'})
      else add('server.upgrade')
      continue
    }
    if(name==='router.collection'&&env.routers?.every(r=>r.state==='revoked')&&!env.inventory_incomplete){
      picks.delete(name)
      add('router.discover')
    }
    if(targetIntents.has(name)&&name!=='subscription'&&env.subscriptions?.length===0&&!env.inventory_incomplete){
      picks.delete(name)
      add(readonly||['status','diagnose'].includes(lookup(name))?'subscription':'subscription.setup')
    }
  }
  return result('请核对推荐目标。下一步只查询或预览，不包含授权。')
}

const states={needs_input:'需要补充信息',needs_selection:'需要选择目标',needs_confirmation:'等待确认',
  running:'处理中',succeeded:'本步骤已完成',failed:'操作失败',blocked:'无法继续',recoverable:'结果待核实'}
const actions={needs_input:'按提示补充缺少的字段。',needs_selection:'请从候选项中选择，不自动猜测。',
  needs_confirmation:'说明目标和风险，按 next 调用 execute 触发交互确认。',running:'用原任务编号查询进度，勿重复提交。',
  failed:'核对失败原因和可用备份。',blocked:'检查权限、目标和提示信息。',recoverable:'按原编号核对结果，勿重复执行。'}
const count=n=>Number.isSafeInteger(n)&&n>=0
export function summarize(result,tool,intent){
  const {status,data={},next}=result
  const action=result.intent??intent
  const actual=data.action??data.sequence?.step??result.diff?.action
  const key=['subscription.setup','workflow.run','policy.wizard','policy.batch'].includes(action)&&Object.hasOwn(labels,actual)?actual:action
  const title=labels[key]??({discover:'发现可用功能',status:'查询任务',diagnose:'诊断',recover:'恢复操作',plan:'预览操作',execute:'执行任务'})[tool]
  const read=['discover','diagnose','status'].includes(tool)&&!result.workflow_id
  let scope=read?'只读检查，无配置变更。':impact[key]??(key?.startsWith('server.')?'仅涉及服务端及其管理连接，软路由不变。':
    key?.startsWith('router.')?'涉及指定软路由及其关联配置。':'以本步骤的预览范围为准。')
  let outcome=states[status],step=actions[status]??'无需后续操作。'
  const v=data.verification
  if(v&&[v.total,v.downloads,v.failed,v.skipped].every(count))
    outcome+='。共 '+v.total+' 条订阅，下载通过 '+v.downloads+' 条，失败 '+v.failed+' 条，跳过 '+v.skipped+' 条'
  if(action==='source.diagnose'){
    scope='仅检查选定机场的拉取响应，不改缓存、分组或订阅发布。'
    if(status==='succeeded')outcome=result.message
  }
  if(status==='succeeded'){
    if(tool==='discover'&&data.intent){
      outcome='已获取参数格式'
      step='按所列格式查询或预览，不自动执行。'
    }else if(action==='subscription.health'){
      outcome=result.message
      step=data.actions?.[0]??'无需后续操作。'
    }else if(action==='versions'){
      if(data.scope==='server')outcome=({matched:'服务端与当前插件构建一致',different:'服务端与当前插件构建不同，版本先后待核实'})[data.server?.state]??'无法确认服务端构建'
      else outcome=data.collectors?'已核对 '+(data.totals?.collectors??data.collectors.length)+' 台采集器的版本信息':'采集器版本信息不完整'
      if(data.incomplete)step='清单不完整，请核实当前服务权限与连接。'
    }else if(action==='workflow.latest'){
      outcome=data.found?'已定位最近的执行记录':'最近 24 小时没有匹配的本机执行记录'
      if(data.found)step='按原编号查询执行结果。'
    }else if(data.admission==='published'&&data.download_verified===true)
      outcome='已核对当前发布和下载，新增机场通过 '+data.source.passed+' 个节点，下载共 '+data.download.nodes+' 个节点'
    else if(data.verified===true&&[data.nodes,data.groups,data.rules].every(count))
      outcome='下载和解析通过，'+data.nodes+' 个节点，'+data.groups+' 个分组，'+data.rules+' 条规则。'+
        (data.route_match?'已核对目标域名的首条匹配规则。':'')+
        (data.google_access?'已核实 Google 分流与专用加密 DNS。':'')+'未测试节点连通性'
    else if(data.reused)outcome=action==='subscription.setup'?'已找到现有订阅，无需重复创建':'已复用当前服务，无需部署'
    else if(data.connected===false)outcome='尚未连接目标服务'
    else if(data.state==='done'&&data.job)outcome='已发布'+(count(data.passed)?'，通过检测 '+data.passed+' 个节点':'')
    else if(key==='source.import')outcome='来源已保存'
    else if(key==='profile.create')outcome='策略已保存'
    else if(Array.isArray(data.subscriptions))outcome='发现 '+(data.totals?.subscriptions??data.subscriptions.length)+' 条订阅'
    if(next?.arguments?.intent)step='下一步'+(labels[next.arguments.intent]??'请按提示继续')+'。'
    else if(data.job)step='请在客户端刷新订阅。'
    if(data.candidates){
      outcome='推荐 '+data.candidates.length+' 个候选意图'
      step=data.candidates[0]?.needs_target?'先查询可用目标，请用户核对。':
        next?.tool==='viawisp_discover'?'查看所需字段后补充参数。':
        next?'核对目标后按 next '+(next.tool==='viawisp_plan'||next.tool==='viawisp_recover'?'预览':'查询')+'「'+data.candidates[0].title+'」。':data.message
    }
    if(data.reused||data.connected===false)scope='只读检查，无配置变更。'
    if(data.issues?.length)outcome='发现 '+data.issues.length+' 项需要核对的状态'
    const isolated=data.isolated??data.result?.isolated??data.subscription?.summary?.isolated
    if(count(isolated)&&isolated>0)outcome+='，已隔离 '+isolated+' 个配置无效的节点'
    if(result.more)step+=' 需要完整数据时按 more 查看原查询详情。'
  }
  if(result.reason==='publication_unverified')outcome='发布结果未通过验证'
  const failure=data.subscription?.last_build_failure?.diagnostic??data.diagnostic
  if(failure?.code&&failure.message){
    outcome=(data.admission==='not_activated'?'机场未激活，原订阅未切换，':data.subscription?'最近一次刷新失败，':'发布失败，')+failure.message+'（'+failure.code+'）'
    step=failure.advice+' 请先核对当前发布版本，勿重复提交。'
  }
  if(data.admission==='not_activated')step='核对原因后可从机场库重新选择，无需再次导入。'
  if(data.admission==='pending')outcome='预检中，原订阅继续使用'
  if(data.admission==='published'&&data.download_verified===false)outcome='已发布，下载版本待核实'
  if(data.action==='source.add'&&data.state==='unverified')step='按原编号复查发布版本和下载，勿重复导入或刷新。'
  if(next?.tool==='viawisp_recover')step='先核对回执，必要时单独预览恢复。'
  if(status==='needs_selection'&&result.choices?.length)outcome+='，共 '+result.choices.length+' 项'
  if(result.form?.answer==='choice')step='核对选项后，只在 next.arguments.input 填 choice，编号从 1 开始。'
  if(status==='needs_confirmation'&&result.authorized)step='已获本人单次授权，按原计划执行。'
  if(status==='needs_confirmation'&&result.risk==='standard'){
    outcome='预览已就绪'
    step='用户已要求执行时按 next 直接继续。仅要求预览时到此停止。'
  }
  if(status==='blocked'&&result.reason==='paused')outcome='订阅已暂停，跳过下载'
  if(status==='blocked'&&result.reason==='download_unverified')outcome='订阅下载或解析未通过'
  if(key==='server.emergency'&&count(data.subscriptions))
    scope='应急设置影响全部受管订阅，当前未暂停 '+data.subscriptions+' 条。'
  if(['server.emergency','emergency.status'].includes(key)&&status==='succeeded'&&typeof data.enabled==='boolean'){
    outcome=data.enabled?(data.verified?'已开启，监听和 TLS 握手通过':'已开启，入口待核实'):'已关闭'
    if(!next&&data.enabled)step=data.verified?'更新客户端订阅，可在终端导出独立应急配置。':'请检查 HTTPS 网关的 WebSocket 转发。'
  }
  if(status==='needs_confirmation'&&key==='server.upgrade')scope+='先备份，重启时订阅下载可能短暂中断。'
  if(key==='server.emergency_gateway'&&status==='needs_confirmation')
    scope=(data.previous_host?'应急入口从 '+data.previous_host+' 切换到 '+data.host+'，重建服务容器。':'')+
      '备份站点，补充应急路径并平滑重载 Nginx，可能短暂影响 HTTPS 连接。'
  if(key==='server.emergency_gateway'&&status==='succeeded'&&data.verified)
    step='核对订阅下载，更新客户端订阅和独立配置，再实测应急节点。'
  if(key==='subscription.verify'||data.skipped)scope='只读检查，无配置变更。'
  if(data.sequence?.merged)scope+=' 已合并重复刷新。'
  if(status==='succeeded'&&action==='workflow.run'&&next?.arguments?.intent==='workflow.run'&&next.arguments.input?.steps?.length)
    step='下一步'+labels[stepName(next.arguments.input.steps[0])]+'，按 next 继续。'
  if(data.sequence?.skipped?.length)outcome+='。条件不满足，已跳过'+data.sequence.skipped.map(s=>labels[s]).join('、')
  if(data.sequence?.condition==='failure')scope+=' 下载验证未通过，刷新前会再次核验。'
  if((action==='policy.batch'||action==='policy.batch.compile')&&data.page){
    const count=data.groups?.length??data.saved
    outcome='已暂存 '+count+' 组改动，'+(status==='needs_input'?'等待填写':'等待选择')
    scope=data.mode==='compile'?'本轮只做离线编译，不保存。':result.resumable?'本机 24 小时内可恢复，恢复后须重新核对整批。':
      data.draft==='session_only'?'本批含无法保存的内容，仅当前会话有效。':'整批预览后才可申请授权。'
    step=result.message
  }
  if(['constraint_conflict','unsupported_condition','incomplete_request'].includes(result.reason))step=result.message
  if(result.diff?.description)scope+=' '+result.diff.description
  return {title,outcome,impact:scope,next_step:result.recovery?.advice??step}
}
