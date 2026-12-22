// Local hints only. Never extract action arguments, approval or URLs from prose.
import {impact} from './management.mjs'

const labels={
  'server.setup':'检查并复用服务或部署','server.connect':'接入已有服务','server.upgrade':'升级服务端',
  'server.backup':'备份服务端','server.restore':'恢复服务端快照','server.repair':'修复服务端',
  'server.pair':'配对主机','server.site':'配置站点','auth.migrate':'迁移本机凭证',
  'router.upgrade':'升级软路由采集器','router.setup':'接入软路由','router.discover':'检查设备登记与本机关联',
  'router.status':'查看软路由状态','router.collection':'调整软路由采集设置','router.diagnose':'诊断软路由',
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
  ['server.upgrade',/升级|更新版本|更新.*服务|服务.*更新/],
  ['server.connect',/接入|连接|复用/],['server.setup',/部署|安装服务/],['server',/检查|状态|版本/],
  ['router.upgrade',/升级|更新/],['router.setup',/接入|安装|关联/],
  ['router.status',/纯观察|被动观察|业务活动/],['router.collection',/调整|设置|开启|关闭|暂停/],['router.status',/查看|状态|心跳/],
  ['router.discover',/登记|设备列表/],
  ['subscription.verify',/验证.*(下载|订阅)|订阅.*(下载|验证)|下载.*正常|检查.*下载/],
  ['network',/测速|延迟|质量|失败|卡顿|丢包|不稳定|网络异常|诊断|慢/],
  ['subscription.refresh',/刷新.*订阅|更新.*订阅|订阅.*(刷新|更新)/],
  ['subscription.edit',/改名|重命名|暂停订阅|恢复订阅/],['subscription.rollback',/回退.*订阅|订阅.*回滚/],
  ['source.detach',/(移除|解绑|去掉|删除).*(机场|来源)/],['source.add',/(添加|新增|追加|增加).*(机场|来源)/],
  ['source.import',/导入.*(机场|来源)/],['source',/(查看|列出|检查).*(机场|来源)/],
  ['policy.apply',/应用.*(策略|模板|分组)/],['profile.patch',/(修改|调整).*(策略|分组)/],
  ['policy.compile',/编译|检查.*(策略|分组)/],['policy.templates',/模板/],
  ['profile',/查看.*(策略|分组)/],['monitor.patch',/(开启|关闭|修改).*监控/],['monitor',/监控/],
  ['receipts',/回执/],['history',/发布历史/],['subscription',/订阅/]
]
export function recommend(request,env,lookup){
  const picks=new Map()
  const add=intent=>{
    const tool=lookup(intent)
    if(tool&&!picks.has(intent))picks.set(intent,{intent,tool:'viawisp_'+tool,title:labels[intent]})
  }
  const result=message=>({candidates:[...picks.values()].slice(0,3),message})
  if(env.restart_required)return result('请先重启 Agent，重新发现已安装的功能。')
  if(env.migration_pending){
    add('auth.migrate')
    return result('请先核实原服务并单独预览凭证迁移。')
  }
  const clauses=request.toLowerCase().split(/[，。！；,;!\n]|\s+(?=(?:软路由|服务器|服务端).{0,4}不)/u)
  for(const part of clauses){
    const clause=part.trim()
    if(!clause||/不要|不需要|暂不|不用|无需|禁止|别升级|先不|不更新|不升级|不动|保持不变/.test(clause))continue
    const server=/服务器|服务端|云端|服务|部署|实例|主机|快照/.test(clause)
    const router=/软路由|路由器|采集器|openclash|纯观察|被动观察|业务活动/.test(clause)
    for(const [intent,match] of rules){
      if(!match.test(clause))continue
      if(intent.startsWith('server.')||intent==='server'){
        if(!server)continue
      }else if(intent.startsWith('router.')&&!router)continue
      if(/只读|仅查|只查|只看|仅看/.test(clause)&&['plan','recover'].includes(lookup(intent)))continue
      add(intent)
      if(intent==='server.upgrade'&&router)add('router.upgrade')
      break
    }
  }
  if(!picks.size)return result('请说明目标和操作，或用空参数查看全部意图。')
  if(!env.service||env.permission!=='admin'||env.server_check==='admin_required'){
    for(const name of picks.keys()){
      if(['policy.templates','server.connect'].includes(name))continue
      if(!env.service&&['server.setup','subscription.setup'].includes(name))continue
      picks.delete(name)
      add('server.connect')
    }
    return result('请优先复用已部署实例。服务管理需要管理员连接。')
  }
  for(const name of picks.keys()){
    if(['source.add','source.detach'].includes(name)&&env.server?.source_workflows===false||
      ['policy.compile','policy.apply'].includes(name)&&env.server?.policy_templates===false||
      env.server_check==='upgrade_required'&&/^(source|profile|subscription|policy|monitor)\./.test(name)&&lookup(name)==='plan'){
      picks.delete(name)
      add('server.upgrade')
      continue
    }
    if(name==='router.collection'&&env.routers?.every(r=>r.state==='revoked')&&!env.inventory_incomplete){
      picks.delete(name)
      add('router.discover')
    }
    if(['subscription.refresh','subscription.verify','source.add','subscription.edit','network'].includes(name)&&
      env.subscriptions?.length===0&&!env.inventory_incomplete){
      picks.delete(name)
      add('subscription.setup')
    }
  }
  return result('根据当前权限和已知能力推荐。先核对目标，推荐不代表授权。')
}

const states={needs_input:'需要补充信息',needs_selection:'需要选择目标',needs_confirmation:'等待确认',
  running:'处理中',succeeded:'本步骤已完成',failed:'操作失败',blocked:'无法继续',recoverable:'结果待核实'}
const actions={needs_input:'按提示补充缺少的字段。',needs_selection:'请从候选项中选择，不自动猜测。',
  needs_confirmation:'核对预览的目标、影响和风险，获得本人同意后执行。',running:'用原任务编号查询进度，勿重复提交。',
  failed:'核对失败原因和可用备份。',blocked:'检查权限、目标和提示信息。',recoverable:'按原编号核对结果，勿重复执行。'}
const count=n=>Number.isSafeInteger(n)&&n>=0
export function summarize(result,tool,intent){
  const {status,data={},next}=result
  const action=result.intent??intent
  const key=action==='subscription.setup'&&Object.hasOwn(labels,data.action)?data.action:action
  const title=labels[key]??({discover:'发现可用功能',status:'查询任务',diagnose:'诊断',recover:'恢复操作',plan:'预览操作',execute:'执行任务'})[tool]
  const read=['discover','diagnose','status'].includes(tool)&&!result.workflow_id
  let scope=read?'只读检查，无配置变更。':impact[key]??(key?.startsWith('server.')?'仅涉及服务端及其管理连接，软路由不变。':
    key?.startsWith('router.')?'涉及指定软路由及其关联配置。':'以本步骤的预览范围为准。')
  let outcome=states[status],step=actions[status]??'无需后续操作。'
  const v=data.verification
  if(v&&[v.total,v.downloads,v.failed,v.skipped].every(count))
    outcome+='。共 '+v.total+' 条订阅，下载通过 '+v.downloads+' 条，失败 '+v.failed+' 条，跳过 '+v.skipped+' 条'
  if(status==='succeeded'){
    if(tool==='discover'&&data.intent){
      outcome='已获取参数格式'
      step='按所列格式查询或预览，不自动执行。'
    }else if(data.verified===true&&[data.nodes,data.groups,data.rules].every(count))
      outcome='下载和解析通过，'+data.nodes+' 个节点，'+data.groups+' 个分组，'+data.rules+' 条规则。未测试节点连通性'
    else if(data.reused)outcome=action==='subscription.setup'?'已找到现有订阅，无需重复创建':'已复用当前服务，无需部署'
    else if(data.connected===false)outcome='尚未连接目标服务'
    else if(data.state==='done'&&data.job)outcome='已发布'+(count(data.passed)?'，通过检测 '+data.passed+' 个节点':'')
    else if(key==='source.import')outcome='来源已保存'
    else if(key==='profile.create')outcome='策略已保存'
    else if(Array.isArray(data.subscriptions))outcome='发现 '+data.subscriptions.length+' 条订阅'
    if(next?.arguments?.intent)step='下一步'+(labels[next.arguments.intent]??'请按提示继续')+'。'
    else if(data.job)step='请在客户端刷新订阅。'
    if(data.candidates){
      outcome='推荐 '+data.candidates.length+' 个候选意图'
      step=data.candidates.length===1?'查看「'+data.candidates[0].title+'」的参数格式。':data.message
    }
    if(data.reused||data.connected===false)scope='只读检查，无配置变更。'
    if(data.issues?.length)outcome='发现 '+data.issues.length+' 项需要核对的状态'
  }
  if(result.reason==='publication_unverified')outcome='发布结果未通过验证'
  if(next?.tool==='viawisp_recover')step='先核对回执，必要时单独预览恢复。'
  if(status==='needs_selection'&&result.choices?.length)outcome+='，共 '+result.choices.length+' 项'
  if(status==='needs_confirmation'&&result.authorized)step='已获本人单次授权，按原计划执行。'
  if(status==='needs_confirmation'&&result.approval?.command)step='请本人在终端核对并批准本次计划。'
  if(status==='blocked'&&result.reason==='paused')outcome='订阅已暂停，跳过下载'
  if(status==='blocked'&&result.reason==='download_unverified')outcome='订阅下载或解析未通过'
  if(status==='needs_confirmation'&&key==='server.upgrade')scope+='先备份，重启时订阅下载可能短暂中断。'
  return {title,outcome,impact:scope,next_step:step}
}
