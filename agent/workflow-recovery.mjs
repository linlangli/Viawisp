// At most one bounded read through an existing manager. Never feed a remote
// message, a suggested command, or an unconfirmed repair back to dispatch.
const local={
  admin_required:'核对当前服务和管理员权限，优先复用原连接。',
  wrong_service:'核对当前实例和预期域名，勿重新部署。',
  binding_mismatch:'核实原部署关联，勿自动改绑或重新配对。',
  instance_mismatch:'SSH 与 HTTPS 实例未核实，保留原关联，停止变更。',
  host_key_changed:'请本人核对主机指纹，禁止自动配对。',
  restart_required:'请重启 Agent 并重新发现插件能力。',
  migration_required:'请先核对并单独预览原凭证迁移。',
  unavailable:'检查本机插件与管理权限，再核对原任务状态。'
}
const resource=/^[a-zA-Z0-9_-]{1,64}$/
const status=args=>({tool:'viawisp_status',arguments:args})

export async function assessFailure(result,{manager,tool,signal}){
  if(!['blocked','recoverable','failed'].includes(result.status)||signal?.aborted)return result
  const {reason,data,workflow_id,receipt}=result
  const evidence={}
  let check,advice,next
  const read=async(name,args)=>{
    check=name
    const r=await manager(name,args,signal)
    if(r.status!=='done'&&r.outcome!=='pending')throw Error('check_incomplete')
    return r.data
  }
  try{
    if(reason==='publication_unverified'){
      check='publication'
      evidence.undo_available=data?.can_undo===true
      if(data?.diagnostic)evidence.diagnostic=data.diagnostic
      advice=evidence.undo_available?'发布未通过，核对原版本后可单独预览撤销。':'先检查当前发布版本，避免重复提交。'
      if(data?.admission==='not_activated')advice='本次未切换绑定。核对原因后可从机场库选择已有来源，勿重复导入。'
      if(data?.diagnostic?.advice)advice=data.diagnostic.advice+advice
    }else if(result.status==='recoverable'&&workflow_id&&data?.action==='source.add'&&data.state==='unverified'){
      // The receipt check already tried the download. Never turn an unknown
      // edition into a second fetch or a new mutation inside error handling.
      check='publication'
      evidence.download_verified=false
      advice=data.admission==='published'?'已发布，下载校验未通过。按原编号复查，无需再次导入或刷新。':
        '当前版本与原接入回执无法对应。先核对绑定和当前发布摘要，勿重复提交。'
      if(tool==='execute')next=status({workflow_id})
    }else if(result.status==='recoverable'&&workflow_id){
      advice='保留原任务编号和备份，核实结果前不要重发。'
      if(tool==='execute'&&receipt){
        const r=await read('status',{task:{action:'receipt',id:receipt}})
        if(r.receipt!==receipt)throw Error('receipt_mismatch')
        evidence.receipt_state=['queued','running','done','failed','unverified'].includes(r.state)?r.state:'unknown'
        advice='已只读检查回执，按原编号复核结果，不重复执行。'
        next=status({workflow_id})
      }else if(data?.verification){
        check='verification'
        const v=data.verification
        evidence.build_verified=v.build===true
        evidence.inventory_verified=v.inventory===true
        if(Number.isSafeInteger(v.failed))evidence.download_failures=v.failed
        if(reason==='download_unverified')advice='先检查下载和已发布内容，恢复后按原编号重新验收，勿重复升级。'
        if(tool==='execute')next=status({workflow_id})
      }else{
        check='workflow'
        if(tool==='execute')next=status({workflow_id})
      }
    }else if(reason==='download_unverified'&&typeof data?.id==='string'&&resource.test(data.id)){
      advice='检查订阅绑定、暂停状态和最近发布版本。未启动重筛。'
      const report=await read('diagnose',{task:{action:'subscription',id:data.id}})
      if(report.subscription?.id!==data.id)throw Error('wrong_subscription')
      evidence.paused=!!report.subscription.paused
      evidence.bound=!!report.subscription.pid
      evidence.issues=(report.issues??[]).filter(i=>['paused','unbound','source_degraded','no_available_nodes'].includes(i))
      if(evidence.paused)advice='订阅已暂停，核对暂停原因后再决定是否恢复。'
      else if(!evidence.bound)advice='未发现策略绑定，请先核对订阅与策略。'
      else if(evidence.issues.includes('source_degraded'))advice='发现来源异常，请先核对机场状态和最近发布版本。'
      next=status({intent:'history',input:{id:data.id}})
    }else if(Object.hasOwn(local,reason)||['upgrade_required','server_upgrade_required','collector_upgrade_required'].includes(reason)){
      const localOnly=Object.hasOwn(local,reason)
      advice=localOnly?local[reason]:'先核对组件版本和缺失能力，需要升级时逐项预览。'
      const env=await read('discover',{environment:true,local_only:localOnly})
      evidence.connected=!!env.service
      evidence.admin=env.permission==='admin'
      evidence.restart_required=!!env.restart_required
      if(!localOnly){
        evidence.compatible=env.server_check==='compatible'
        next=status({intent:'versions',input:{scope:reason==='collector_upgrade_required'?'router':'server'}})
      }
    }else if(['link_required','no_router','unknown_connection','unknown_router'].includes(reason)){
      check='router'
      advice='先核对云端登记与本机关联。云端在线不能证明本机可以管理设备。'
      next=status({intent:'router.discover',input:{local_only:true}})
    }else return result
  }catch{
    evidence.incomplete=true
    if(workflow_id&&tool==='execute')next=status({workflow_id})
  }
  return {...result,recovery:{read_only:true,check,evidence,advice},...(!result.next&&next&&{next})}
}
