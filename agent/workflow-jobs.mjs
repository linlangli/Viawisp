import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {digest,key} from './workflow-state.mjs'

export function launchJob(id){
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[fileURLToPath(new URL('./workflow-worker.mjs',import.meta.url)),key.parse(id)],
      {stdio:'ignore',detached:true})
    child.once('error',reject)
    child.once('spawn',()=>{child.unref();resolve()})
  })
}

// A fresh preflight must match every material fact covered by the approval.
// Expiration is pinned to the original plan. Free memory/disk drift is expected.
export function serverBinding(id,scope,result,expires,terminal,installed){
  const {expires:ignored,...data}=structuredClone(result.data)
  if(result.guard && data.resolved?.connection_id)delete data.free_kib
  const env=data.preview?.inspect?.environment
  if(env){delete env.memory_kib;delete env.disk_kib}
  return digest([id,scope,expires,terminal,installed?.mcp,installed?.server,result.message,
    data,result.guard,result.check,result.continuation])
}

const labels={
  queued:'已提交后台任务',checking:'正在复核原计划和目标',executing:'正在执行服务操作',
  build:'正在构建服务镜像',backup:'正在备份数据库',restart:'正在切换服务并等待重启',
  rollback:'正在尝试恢复原版本',verify:'正在核对组件及 HTTPS 服务',
  accept:'正在验收服务版本、订阅及绑定',downloads:'正在检查订阅下载与 YAML'
}
export function running(row){
  return {status:'running',workflow_id:row.workflow_id,intent:row.intent,stage:row.stage,
    backup:row.backup,data:{verification:row.verification},message:(labels[row.stage]??'正在处理原任务')+'。请按原编号查询进度。',
    next:{tool:'viawisp_status',arguments:{workflow_id:row.workflow_id}}}
}

export function reportProgress(row,store,clock){
  return (line,counts,stage)=>{
    const backup=/^viawisp:snapshot:([a-f0-9]{24})$/.exec(line)?.[1]
    if(backup)row.backup=backup
    else if(stage&&Object.hasOwn(labels,stage))row.stage=stage
    else if(line?.startsWith('viawisp:')&&Object.hasOwn(labels,line.slice(8)))row.stage=line.slice(8)
    if(row.stage==='accept')row.applied=true
    if(line==='viawisp:downloads')row.verification={...counts}
    row.heartbeat=clock()
    store.finish(row)
  }
}

// Give clients a deterministic distinction between no write and lost evidence.
export function executionState(result){
  if(result.status==='running')return 'running'
  if(result.status==='succeeded')return 'verified'
  if(result.status==='needs_confirmation'||result.status==='blocked'||result.reason==='worker_unavailable')return 'not_started'
  if(result.status==='failed')return 'failed'
  if(result.data?.verification?.build||result.data?.admission==='published'||result.reason==='publication_unverified')return 'partial'
  return 'unknown'
}

export const followStep=follow=>({tool:follow.intent==='subscription.verify'?'viawisp_status':'viawisp_plan',arguments:follow})
export function outcome(row){
  const status=row.status==='running'?'recoverable':row.status
  const result={status,workflow_id:row.workflow_id,intent:row.intent,receipt:row.receipt,backup:row.backup,
    reason:row.reason,stage:row.stage,data:{verification:row.verification,...(row.step&&{action:row.step})},
    message:{succeeded:'原任务已核验，未重复执行。',blocked:'执行前检查未通过，请核对目标并重新预览。',
      failed:'任务失败，请核对失败原因和备份。',recoverable:'任务结果待核实，请检查目标状态和备份，禁止重放。'}[status]}
  if(row.acceptance&&status==='succeeded'){
    Object.assign(result.data,row.acceptance,{admission:'published',download_verified:true})
    result.message='已完成机场接入和下载验收，显示本次验收记录。'
  }
  if(row.verification){
    const v=row.verification
    result.message+=' 共 '+v.total+' 条订阅，下载验证通过 '+v.downloads+' 条，失败 '+v.failed+' 条，跳过暂停 '+v.skipped+' 条。'
  }
  if(status==='succeeded'&&row.follow)result.next=followStep(row.follow)
  return result
}
