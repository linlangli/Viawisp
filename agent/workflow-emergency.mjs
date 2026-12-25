import {createHash,randomBytes} from 'node:crypto'
import https from 'node:https'
import {z} from 'zod'
import {endpoint,hostname} from './onboarding.mjs'
import {followStep} from './workflow-jobs.mjs'

export const emergencyInput=z.strictObject({
  action:z.enum(['enable','rotate','disable']),domain:endpoint.optional(),onboard:z.literal(true).optional()
})
const statusSchema=z.object({enabled:z.boolean(),ready:z.boolean(),host:endpoint,subscriptions:z.int().nonnegative(),
  revision:z.string().regex(/^[a-f0-9]{64}$/)})

// Check the exact public TLS endpoint. No bearer, UUID, redirects or user traffic.
export function checkEmergency(host,signal,diagnostics){
  const key=randomBytes(16).toString('base64')
  const expected=createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  return new Promise(resolve=>{
    const req=https.get({hostname:host,path:'/viawisp-emergency',signal,agent:false,headers:{
      Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Key':key,'Sec-WebSocket-Version':'13'}})
    const timer=setTimeout(()=>req.destroy(),6000)
    req.once('upgrade',(res,socket)=>{
      socket.destroy()
      resolve(res.statusCode===101&&res.headers['sec-websocket-accept']===expected)
    })
    req.once('response',res=>{
      if(diagnostics)diagnostics.http_status=res.statusCode
      res.destroy()
      resolve(false)
    })
    req.once('error',error=>{
      if(diagnostics)diagnostics.failure=['ENOTFOUND','EAI_AGAIN'].includes(error.code)?'dns':
        /CERT|TLS|SSL/.test(error.code)?'tls':'connection'
      resolve(false)
    })
    req.once('close',()=>{clearTimeout(timer);resolve(false)})
  })
}

export async function emergencyStep(ctx,{action,domain,onboard},probe=checkEmergency){
  const {auth,call,done,block,stage}=ctx
  if(!auth.admin||auth.v1||!auth.url?.startsWith('https://'))
    return block('admin_required','请先用本机管理员连接 HTTPS 服务。')
  const current=new URL(auth.url).hostname
  if(domain&&domain!==current)return block('wrong_service','当前连接与预览目标不一致。')
  if((await call('doctor')).emergency!==1)return block('upgrade_required','当前服务缺少应急入口，请先检查服务端升级。')
  const read=async signal=>statusSchema.parse(await call('server emergency',signal))
  const {revision,...info}=await read()
  const data={...info,service:auth.url}
  const follow=onboard?{intent:'subscription.setup',input:{domain:current}}:undefined
  if(!action||action!=='rotate'&&info.enabled===(action==='enable')){
    const verified=info.ready&&await probe(info.host)
    const result=done({...data,verified},!info.enabled?'应急节点已关闭。':verified?
      '应急监听和公网 TLS 握手正常。可在 viawisp 菜单导出独立配置。':
      '已开启，尚未核实入口。请检查 HTTPS 反代是否转发 /viawisp-emergency 的 WebSocket 请求。')
    if(follow&&verified)result.next=followStep(follow)
    return result
  }
  if(action==='rotate'&&!info.enabled)return block('disabled','当前未开启应急节点，无需轮换。')
  const effect={
    enable:'开启后，所有当前和今后的受管订阅持有人都可使用服务器出口，产生服务器流量。客户端需先更新订阅。',
    rotate:'轮换会中断应急连接，所有旧凭据失效。须更新订阅并重新导出独立配置。',
    disable:'关闭会中断应急连接，所有订阅及独立配置中的旧凭据失效。请更新订阅。'
  }[action]
  return stage(info.host+' · 涉及 '+info.subscriptions+' 条未暂停的受管订阅。'+effect+' 保留上游发布和历史，不创建快照。',
    {...data,operation:action},async signal=>{
      const result=await ctx.run(['server','emergency'],{data:{origin:auth.url,action,revision,confirm:true}},signal)
      if(result.isError)return block('unverified','变更未核实，请查询应急状态并重新预览。')
      const saved=statusSchema.parse(result.structuredContent.result)
      const after=await read(signal)
      if(after.host!==info.host||after.revision!==saved.revision||after.revision===revision||
        after.enabled!==(action!=='disable')||after.ready!==after.enabled||
        after.enabled&&!await probe(after.host,signal))
        return {status:'recoverable',reason:'unverified',message:'设置可能已保存。请查询应急状态，检查 HTTPS 反代与 WebSocket 转发，勿重复提交。'}
      return done({enabled:after.enabled,verified:true,subscriptions:after.subscriptions},after.enabled?
        '已核实应急监听和公网 TLS 握手。请更新客户端订阅，或在 viawisp 中导出独立应急节点。':
        '已核实应急节点关闭，旧凭据失效。请更新客户端订阅。')
    },follow)
}

const gatewayProblem={
  binding_mismatch:'该主机没有匹配的外部反代实例。',
  listener_unavailable:'本机 8767 的 WebSocket 监听未通过检查。',
  local_identity_failed:'站点本机 TLS 或实例身份核验未通过。',
  local_ready:'服务器本机 HTTPS 握手正常，需核对公网 DNS、证书或前置网关。',
  nginx_unavailable:'无法核实 Nginx 运行状态及配置。',
  site_not_found:'找不到已加载的目标域名 HTTPS 站点。',
  ambiguous_site:'发现多个可匹配的 HTTPS 站点。',
  custom_layout:'站点使用自定义布局、共享域名或非标准上游。',
  existing_route:'站点已有应急路径，请核对原有转发规则。',
  site_changed:'站点配置已变化，请重新检查。'
}

export async function gatewayStep(ctx,ssh,instance,verify,probe=checkEmergency){
  const {call,service,stage,block,done}=ctx
  const read=async signal=>statusSchema.parse(await call('server emergency',signal))
  const current=await read()
  const domain=current.host
  if(!current.enabled||!current.ready||!hostname.safeParse(domain).success)
    return block('not_ready','仅支持启用且监听就绪的域名应急节点。')
  const diagnostics={}
  if(await probe(domain,undefined,diagnostics))return done({host:domain,verified:true},'公网握手已正常，无需修改网关。')
  const connected=ctx.auth?.url&&new URL(ctx.auth.url).hostname
  const destination=diagnostics.failure==='dns'&&connected!==domain&&hostname.safeParse(connected).success?connected:undefined
  if(diagnostics.failure==='dns'&&!destination)return block('dns_unavailable','应急域名未解析，无已核实的备用管理域名。')
  const host=destination??domain
  const target={domain,ssh,instance,destination}
  const site=await service('emergency_gateway',target)
  if(site.state!=='missing')return block(site.state,gatewayProblem[site.state]+' 未修改配置。',diagnostics)
  const change=destination?domain+' 解析失败，将应急节点改用已验证的管理域名 '+destination+'。会重建 Viawisp 服务容器，订阅下载可能短暂中断，须更新客户端订阅及独立配置。保留卷、凭据和原订阅地址。':domain+' · '
  return stage(change+'内部监听正常，专用 HTTPS 站点缺少应急转发。将备份站点并增加 /viawisp-emergency 到本机 8767 的 WebSocket 转发，检查配置并平滑重载 Nginx，可能短暂影响 HTTPS 连接。本机验证失败自动回滚。沿用原证书，不开放新端口。',
    {host,operation:'add_route',previous_host:destination?domain:undefined,subscriptions:current.subscriptions},async signal=>{
      const before=await read(signal)
      const evidence={}
      const available=await probe(domain,signal,evidence)
      if(before.host!==domain||before.revision!==current.revision||!before.enabled||!before.ready||
        await verify(signal)!==instance||available||destination&&evidence.failure!=='dns')
        return block('context_changed','实例、应急状态或入口已变化，未修改站点。')
      const result=await service('emergency_gateway',{...target,revision:site.revision,confirm:true},signal)
      if(gatewayProblem[result.state])return block(result.state,gatewayProblem[result.state]+' 未修改配置。')
      const data={host,result}
      if(result.state==='rolled_back')return {status:'failed',reason:'rolled_back',data,message:'本机验收未通过，已还原原站点并重载。'}
      if(result.state==='configured'){
        try{
          const after=await read(signal)
          if(after.host===host&&after.ready&&after.enabled&&await verify(signal)===instance&&await probe(host,signal))
            return done({...data,verified:true},'已核验实例和公网 WebSocket 握手。请验证订阅下载及实际连接。')
        }catch{ /* retain the site backup even if the public gateway is unreachable */ }
      }
      return {status:'recoverable',reason:'unverified',data,message:result.state==='rollback_unverified'?
        '站点回滚结果未核实，请保留站点备份，先检查 Nginx。':'本机验证通过，公网入口或管理连接仍待核实。请先查询应急状态。'}
    })
}
