// Only counts and verification flags leave the download client. The URL and YAML stay in Ruby.
import {z} from 'zod'
import {digest} from './workflow-state.mjs'

const download=z.object({verified:z.literal(true),id:z.string(),nodes:z.int().positive(),
  emergency_nodes:z.int().positive().optional(),
  groups:z.int().nonnegative(),rules:z.int().nonnegative(),google_access:z.literal(true).optional(),route_match:z.boolean().optional()})
export async function verifyDownload(run,origin,id,signal,reportFailure=false,expectedEdition,route){
  try{
    const reply=await run(['subscription','verify',id],{data:{origin,...(route&&{route}),...(reportFailure&&{report_failure:true}),
      ...(expectedEdition&&{expected_edition:expectedEdition})}},signal)
    const result=reply.structuredContent.result
    if(expectedEdition&&result?.edition_match!==true)return
    if(reportFailure&&!signal?.aborted&&!reply.isError&&result?.id===id&&result.verified===false&&result.reason==='invalid_content')
      return {verified:false,id}
    const value=download.parse(result)
    if(!reply.isError&&value.id===id)return value
  }catch{}
}

export async function inventory(call,signal){
  return (await call('subscription list',signal)).map(({id,pid,name,paused})=>({id,pid,name,paused}))
    .sort((a,b)=>a.id.localeCompare(b.id))
}

// May run again after a lost reply. Never call a mutating service here.
export async function acceptService({call,service,run,auth},check,backup,signal,progress){
  const data={identity:false,build:false,inventory:false,downloads:0,failed:0,skipped:0,total:0}
  function pending(reason){
    return {status:'recoverable',reason,data:{verification:data},
      message:'服务操作待核实。请保留备份，按原编号复查，勿重复执行。'}
  }
  try{
    const {target}=check
    const saved=await call('server binding',signal)
    if(digest(saved)!==check.binding||new URL(auth.url).hostname!==target.domain)return pending('binding_mismatch')
    if(digest(await service('identity',target,signal))!==check.instance)return pending('instance_mismatch')
    data.identity=true
    const health=await call('doctor',signal)
    if(health.api!==2||!check.build||health.server_digest!==check.build||
      check.version&&health.server_version!==check.version)return pending('build_unverified')
    data.build=true
    const state=await service('server_inspect',target,signal)
    if(!state.managed||state.maintenance_busy||state.blockers.length||state.active_digest!==check.build||
      check.version&&state.active_version!==check.version)
      return pending('service_unverified')
    if(check.snapshot&&(!backup||!state.snapshots.includes(backup)))return pending('backup_unverified')
    const rows=await inventory(call,signal)
    data.total=rows.length
    if(check.inventory&&digest(rows)!==check.inventory)return pending('inventory_changed')
    data.inventory=true
    for(const row of rows){
      if(row.paused){data.skipped++;continue}
      progress?.(data)
      const result=await verifyDownload(run,auth.url,row.id,signal)
      if(result)data.downloads++
      else data.failed++
    }
    if(data.failed)return pending('download_unverified')
    if(digest(await inventory(call,signal))!==digest(rows)){
      data.inventory=false
      return pending('inventory_changed')
    }
    return {status:'succeeded',data:{subscriptions_verified:rows.length,verification:data},
      message:'已核对实例、服务构建及 '+rows.length+' 条订阅和绑定。下载与 YAML 验证通过 '+data.downloads+' 条，跳过暂停 '+data.skipped+' 条。'}
  }catch{return pending('verification_interrupted')}
}
