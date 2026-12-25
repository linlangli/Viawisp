import {z} from 'zod'
import {endpoint,hostname} from './onboarding.mjs'
import {ssh} from './ssh.mjs'
import {digest, key} from './workflow-state.mjs'
import {inventory,acceptService} from './workflow-checks.mjs'
import {gatewayStep} from './workflow-emergency.mjs'

const target={domain:endpoint.optional(),ssh:ssh.optional()}
const proxy=z.enum(['external','caddy']).optional()
const emergency=z.literal(true).optional().describe('接入后单独预览开启应急节点，仍需本人确认。')
const onboard=z.literal(true).optional().describe('接入完成后引导创建订阅，每一步独立确认。')
export const serverInputs={
  'server.emergency_gateway':z.strictObject({}),
  'server.setup':z.strictObject({...target,proxy,onboard,emergency}),
  'server.pair':z.strictObject({ssh}),
  'server.site':z.strictObject({domain:hostname,ssh,service:z.enum(['nginx','caddy']),accept_acme_terms:z.boolean()}),
  'server.connect':z.strictObject({domain:endpoint.optional(),onboard,emergency,method:z.enum(['saved','file','service_ssh']).optional(),service_ssh:ssh.optional()}),
  ...Object.fromEntries(['upgrade','repair','backup','restore'].map(op=>['server.'+op,z.strictObject({
    ...target,...(op==='upgrade'?{when:z.literal('needed').optional()}:{}),...(op==='restore'?{backup:z.string().regex(/^[a-f0-9]{24}$/)}:{})
  })]))
}
const sshQuestion='请提供该服务主机已授权的 SSH 别名或用户名、地址。勿发送密码或私钥。'
const sameHost=(a,b)=>a.host===b.host && a.user===b.user && a.port===b.port && a.sudo===b.sudo
const stable=({environment,...data})=>{
  const {memory_kib,disk_kib,...features}=environment
  return digest([data,features])
}

// One approval per side effect. Never infer a fresh install from an HTTP,
// authentication or SSH error. Re-read the saved binding on every execution.
export async function serverStep(ctx,intent,input){
  const {auth,call,service,manage,router,ask,block,done,stage}=ctx
  const current=auth.url?new URL(auth.url).hostname:null
  const {ssh,proxy}=input
  const domain=input.domain??current
  if(intent==='server.pair'){
    return stage('生成此主机的 SSH 公钥配对请求。需本人核对指纹并在本机完成配对。',{ssh},async signal=>{
      const result=await service('ssh_setup',{ssh,confirm:true},signal)
      return done(result,'已生成配对请求，尚未完成连接。请本人在终端执行 local_command，完成后重新预览原任务。')
    })
  }
  if(!domain)return ask('domain','请输入服务域名或稳定公网 IPv4，不含协议和路径。')
  if(intent==='server.connect')return router('connect',{domain,method:input.method,service_ssh:input.service_ssh})
  if(intent==='server.site'){
    const inspect=signal=>service('server_inspect',{domain,ssh,proxy:'external'},signal)
    const state=await inspect()
    if(state.blockers.length||state.maintenance_busy||state.proxy!=='external')
      return block('site_conflict','不能安全新增独立站点，已保留现有配置。')
    const plan=stage('将新增 '+input.service+' 站点并重载反代。'+(input.accept_acme_terms?
      '同意 Let’s Encrypt 订户协议并申请及自动续期证书。':'沿用已有证书，不申请证书。'),input,async signal=>{
      if(digest(state)!==digest(await inspect(signal)))return block('server_changed','主机状态变化，请重新预览。')
      const result=await service('proxy_configure',{...input,confirm:true},signal)
      if(!result.configured)return block('unverified','未核实代理配置。')
      return done(result,'已核实站点配置，请继续预览服务接入。')
    })
    return {...plan,guard:digest(state)}
  }
  if(intent==='server.setup'){
    if(current===domain){
      if(!auth.admin||auth.v1||auth.migration_pending)
        return block('admin_required','此实例已有连接记录。先检查凭证或使用 server.connect，不会重新部署。')
      const health=await call('doctor')
      if(health.api!==2)return block('unverified','已有服务不可验证，保留连接。')
      return done({domain,version:health.server_version,reused:true},'已核实并复用当前服务，无需部署。')
    }
    if(!ssh)return ask('ssh',sshQuestion+' 已部署时也可选择 server.connect。')
    const inspect=signal=>service('server_plan',{domain,ssh,proxy},signal)
    let state
    try{state=await inspect()}catch(error){
      if(['unknown_host_key','authentication_failed'].includes(error.message))
        return block(error.message,'请先单独预览 server.pair，并在本机终端核对主机指纹。',{intent:'server.pair',input:{ssh}})
      throw error
    }
    if(state.plan?.managed){
      if(state.blockers.length||state.plan.maintenance_busy)return block('server_not_ready','已有实例，请核对域名、主机和维护状态。',state)
      return router('connect',{domain,method:'service_ssh',service_ssh:ssh})
    }
    if(state.blockers.length===1&&state.blockers[0]==='dependencies_missing'&&state.environment.root &&
      ['debian','ubuntu'].includes(state.environment.os)){
      const guard=stable(state)
      const plan=stage('仅限确认是全新主机。将安装缺少的 Python、Docker 官方源、Engine 和 Compose，并启用服务。',{domain,ssh,missing:state.missing},async signal=>{
        if(stable(await inspect(signal))!==guard)return block('server_changed','主机状态变化，请重新预览。')
        await service('server_prepare',{ssh,confirm:true},signal)
        const checked=await inspect(signal)
        if(checked.missing.length)return block('unverified','依赖安装未核实。')
        return done({domain},'依赖已核验，部署仍需单独预览。')
      },{intent,input})
      return {...plan,guard,background:true}
    }
    if(state.blockers.length||!['deploy','migrate'].includes(state.plan?.action))
      return block('server_not_ready','请核对 DNS、依赖、端口与已有安装。保留原实例，不覆盖现有反代。',state)
    const action='server.'+state.plan.action
    const plan=await manage({action,domain,ssh,...(action==='server.deploy'&&proxy?{proxy}:{})})
    if(plan.apply){
      plan.background=true
      plan.guard=stable(state)
      plan.message+=(state.https==='external'?' 外部反代需单独配置并验证。':' 需同意 Let’s Encrypt 订户协议，申请和续期证书。')+
        (action==='server.migrate'?' 迁移保留原数据和令牌，到期任务可能立即执行。':' 将下载并启动服务。')
      plan.continuation={intent:'server.connect',input:{domain,method:'service_ssh',service_ssh:ssh,...(input.onboard&&{onboard:true}),...(input.emergency&&{emergency:true})}}
    }
    return plan
  }
  if(current!==domain || !auth.admin || auth.v1 || auth.migration_pending)
    return block('wrong_service','仅维护当前管理员已连接的实例。请先通过 server.connect 核对目标。')
  const {when,...params}=input
  if(intent==='server.upgrade'&&when==='needed'){
    // Compare this instance only. A different fingerprint alone cannot
    // establish a version direction or replace the deployment preflight.
    const state=await ctx.environment()
    if(state.status!=='succeeded')return state
    const server=state.data.components?.server
    if(state.data.service!==auth.url||!['matched','different'].includes(server?.state))
      return block('version_unknown','无法确认服务端构建，停止按需升级。')
    if(server.state==='matched')return done({skipped:true},'已核对服务端构建，一致，跳过升级。')
  }
  const saved=await call('server binding')
  if(intent==='server.emergency_gateway'&&!saved.ssh)
    return block('binding_required','应急网关维护需要已核实的主机关联。')
  if(saved.domain!==domain || saved.ssh && ssh && !sameHost(saved.ssh,ssh))
    return block('binding_mismatch','主机与已保存关联不一致，先核对连接。')
  if(!saved.ssh && !ssh)return ask('ssh',sshQuestion)
  const host=serverInputs['server.pair'].parse({ssh:saved.ssh??ssh}).ssh
  const expected=saved.instance && key.parse(saved.instance)
  const verify=async signal=>{
    const binding=await call('server binding',signal)
    if(digest(binding)!==digest(saved))throw Error('binding_mismatch')
    const instance=await service('identity',{domain,ssh:host},signal)
    if(expected && instance!==expected)throw Error('instance_mismatch')
    return instance
  }
  // A stopped stack may be repaired only through its previously pinned host.
  if(intent==='server.repair'&&!expected)return block('binding_required','修复需要已核验的部署关联。')
  const identity=intent==='server.repair'?null:await verify()
  if(intent==='server.emergency_gateway')return gatewayStep(ctx,host,identity,verify)
  // Scheduled jobs may republish while the image builds. Compare the stable
  // subscription identity and binding, not timestamps or measured node counts.
  const before=intent==='server.upgrade'?await inventory(call):null
  const plan=await manage({action:intent,...params,domain,ssh:host})
  if(plan.apply){
    plan.background=true
    const preview=plan.data.preview
    plan.guard=digest([saved,identity,expected,before])
    if(intent!=='server.backup'){
      plan.check={target:preview.target,instance:digest(identity??expected),binding:digest(saved),
        build:before?preview.target_digest:preview.inspect.active_digest,
        version:before?preview.version:preview.inspect.active_version,
        inventory:before?digest(before):undefined,snapshot:intent!=='server.repair'}
    }
    if(before){
      plan.data.subscriptions_count=before.length
      plan.message+=' 将核对 '+before.length+' 条原订阅及绑定，并下载检查未暂停的订阅。只更新服务端，软路由保持不变。'
    }
    if(intent==='server.restore')plan.message+=' 将覆盖当前数据，快照之后的修改可能丢失。完成后验证恢复后的订阅下载。'
    const apply=plan.apply
    plan.apply=async(...args)=>{
      if(identity ? await verify(args[0])!==identity : digest(await call('server binding',args[0]))!==digest(saved))
        return block('instance_mismatch','实例已变化，未执行维护。')
      if(before && digest(before)!==digest(await inventory(call,args[0])))
        return block('inventory_changed','订阅或绑定已有变化，未执行升级。')
      const result=await apply(...args)
      if(result.status!=='succeeded')return result
      if(plan.check){
        await args[1]?.('viawisp:accept')
        const verified=await acceptService(ctx,plan.check,result.data.result.backup,args[0],
          counts=>args[1]?.('viawisp:downloads',counts))
        return {...verified,data:{...result.data,...verified.data}}
      }
      try{
        if(await verify(args[0])!==(identity??expected))throw Error()
        return result
      }catch{
        return {status:'recoverable',reason:'unverified',message:'服务操作已执行，未核实原实例、版本或订阅。请保留快照编号，勿重复操作。',data:result.data}
      }
    }
  }
  return plan
}
