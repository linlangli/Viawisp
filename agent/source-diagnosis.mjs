import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createHash} from 'node:crypto'
import {homedir} from 'node:os'
import {z} from 'zod'
import {connections,safeName} from './openclash-setup.mjs'
import {hash} from './openclash-history.mjs'
import {routerScript} from './openclash-router.mjs'
import {execute} from './ssh.mjs'
import {requestTrace,httpReason} from './source-trace.mjs'
import {localAgent,localCheck} from './source-local.mjs'

const id=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const label=z.string().trim().min(1).max(80).regex(/^[^:/\\?#@\x00-\x1f]+$/)
export const diagnosisInput=z.strictObject({
  id:id.optional(),subscription_name:label.optional(),source_id:id.optional(),
  source_name:label.optional().describe('当前订阅已绑定的机场简称，不接受链接。'),
  local:z.literal(true).optional().describe('仅用户明确要求用本机网络测试时传 true。仅从本机请求，须本人在私密窗口输入原链接，不能与 connection_id 合用。'),
  connection_id:z.string().regex(/^[a-f0-9]{24}$/).optional().describe('仅本人明确要求家庭对照时指定本机关联，默认只查服务端。')
})
const preview=z.object({name:z.string(),revision:z.string().regex(/^[a-f0-9]{64}$/)})
const result=z.object({checked_at:z.int().positive(),server:requestTrace.extend({
  error:z.enum(['source_http','source_access','source_tls','source_timeout','source_format','source_unavailable']).optional(),
  usable_format:z.boolean(),user_agent:z.string().regex(/^mihomo\/[0-9][a-zA-Z0-9._-]{0,48}$/).optional()
}).or(z.object({error:z.literal('source_timeout'),usable_format:z.literal(false)}))})

async function privateUrl(signal,local=false){
  const prompt=local?'Viawisp · 仅本机测试。请确认并粘贴刚才选定的机场原始 HTTPS 订阅链接。不会保存或上传到 Viawisp。':
    'Viawisp · 仅用于本次家庭对照。请粘贴同一机场的 HTTPS 链接，核对一致后经加密通道交给已确认的软路由。'
  const mac=process.platform==='darwin'
  const run=promisify(execFile)
  const {stdout}=await run(mac?'/usr/bin/osascript':'/usr/bin/zenity',mac?
    ['-e','text returned of (display dialog "'+prompt+'" default answer "" with hidden answer giving up after 120)']:
    ['--entry','--hide-text','--no-markup','--timeout=120','--text='+prompt],{signal,timeout:125000,maxBuffer:8192})
  return stdout.trim()
}

async function associated(service,sid,connection_id,signal){
  const record=connections(homedir(),hash(service)).get(connection_id)
  if(record?.subscription_id!==sid)return
  const check=await execute(record.ssh,routerScript('probe'),'',AbortSignal.any([signal,AbortSignal.timeout(15000)]))
  const match=/^running(?:-policy)? ([a-f0-9]{32}):(.+)$/.exec(check.trim())
  if(match?.[2]!==hash(service)+':'+sid)return
  return {router_id:match[1],owner:match[1]+':'+match[2],ssh:record.ssh}
}

// No arbitrary curl arguments or user input in the SSH command, argv or file system.
export async function routerCheck(router,url,agent,signal,send=execute){
  if(!/^mihomo\/[0-9][a-zA-Z0-9._-]{0,48}$/.test(agent)||!validUrl(url))return
  const input=router.owner+'\nurl = "'+url+'"\nuser-agent = "'+agent+'"\n'
  const raw=await send(router.ssh,routerScript('source-check'),input,AbortSignal.any([signal,AbortSignal.timeout(18000)]))
  if(/^[1-5][0-9]{2}$/.test(raw.trim()))return Number(raw.trim())
}
function validUrl(url){
  if(typeof url!=='string'||url.length>8192||!/^https:\/\/[^\s"\\#\x00-\x1f\x7f]+$/.test(url))return false
  try{const u=new URL(url);return !u.username&&!u.password&&!!u.hostname}catch{return false}
}
export function comparison(server,home){
  if(!server||!home)return 'unknown'
  if(server===home)return 'same_status'
  if([401,403].includes(server)&&home>=200&&home<300)return 'server_denied_home_http_ok'
  if([401,403].includes(home)&&server>=200&&server<300)return 'home_denied_server_http_ok'
  return 'different_status'
}

export async function sourceDiagnosis(ctx,input,{link=associated,read=privateUrl,check=routerCheck,local=localCheck}={}){
  const {auth,item,call,block,done,stage,ask}=ctx
  if(input.local&&input.connection_id)return block('constraint_conflict','本机测试和软路由对照请分别操作。')
  if(!item.pid)return block('binding_required','订阅未绑定策略。')
  if((await call('doctor')).source_diagnosis!==1)return block('upgrade_required','服务尚不支持单机场诊断，请单独核对升级。')
  const profile=(await call('profile list')).find(p=>p.id===item.pid)
  const rows=(await call('source list')).filter(r=>profile?.sources?.includes(r.id)&&id.safeParse(r.id).success)
  if(!rows.length)return block('source_missing','没有可核实的绑定来源。')
  if(!input.source_id&&!input.source_name){
    const q=ask('source_id','请选择要单独诊断的机场。',rows.map(r=>({id:r.id,name:safeName(r.name)})))
    q.answers=rows.map(r=>r.id)
    return q
  }
  const matches=rows.filter(r=>(!input.source_id||input.source_id===r.id)&&(!input.source_name||input.source_name===r.name))
  if(matches.length!==1)return block('source_missing','请核对该订阅下的机场简称或编号。')
  const source=matches[0],origin=auth.url
  const request=async (data,signal)=>{
    const reply=await ctx.run(['source','diagnosis'],{data:{origin,id:item.id,source_id:source.id,...data}},signal)
    if(!reply.isError)return reply.structuredContent?.result
    const code=String(reply.structuredContent?.result?.error).match(/HTTP 409 \((source_mismatch|diagnosis_busy|diagnosis_changed|router_not_bound|source_not_bound)\)/)?.[1]
    return {code}
  }
  const connect=async signal=>link(origin,item.id,input.connection_id,signal).catch(()=>undefined)
  const router=input.connection_id?await connect(ctx.signal??new AbortController().signal):null
  if(input.connection_id&&!router)return block('link_required','无法核实本机与该订阅的运行中软路由关联，未发起机场请求。')
  const route=router?{router_id:router.router_id}:{}
  const before=preview.safeParse(await request(route,ctx.signal))
  if(!before.success||before.data.name!==source.name)return block('context_changed','来源或设备绑定未核实。')
  const target=safeName(item.name)+' / '+safeName(source.name)
  const info={service:origin,id:item.id,source_id:source.id,source_name:safeName(source.name),...route}
  if(input.local){
    if(!localAgent)return block('client_unknown','未核实安装包的客户端版本，未发起请求。')
    return stage(target+' · 仅从本机用 '+localAgent+' 请求一次。请在私密窗口粘贴同一原链接，无法自动比对服务器保存的地址。不跟随跳转，不操作软路由，不写缓存、不发布、不重启，无需备份。',
      {...info,local_only:true},async signal=>{
        let url
        try{url=await read(signal,true)}catch{return block('private_input_unavailable','私密窗口取消或不可用，未发起机场请求。')}
        if(!validUrl(url))return block('invalid_source','需要有效的 HTTPS 原链接，请勿在聊天中发送。')
        let trace
        try{trace=await local(url,signal)}catch{return block('local_unverified','未取得本机诊断结果，未改动订阅。')}
        const status=trace.http_status
        const message=httpReason(status)??(trace.error?'未能完整检查响应，原因码为 '+trace.error:
          status>=300?'首跳返回 HTTP '+status+'，未跟随重定向。':
          'HTTP '+status+(trace.usable_format?'，已解析出节点列表。':'，未确认有效节点列表。'))
        return done({...info,local:trace,address_verified:false},'仅本机测试。'+message+' 未核实服务器地址一致性或公网出口。')
      })
  }
  const notice=router?'，对照已关联软路由 '+router.ssh.host+'。需在私密窗口输入同一链接，将通过 SSH 交给该设备做一次首跳 GET，不跟随重定向':'，仅在服务器上检查'
  return stage(target+' · 诊断机场拉取'+notice+'。消耗少量流量，不写缓存、不测速、不发布、不重启，无需备份。',info,async signal=>{
    let url
    if(router){
      const current=await connect(signal)
      if(current?.owner!==router.owner||hash(current.ssh)!==hash(router.ssh))return block('context_changed','软路由关联已变化，已停止。')
      try{url=await read(signal)}catch{return block('private_input_unavailable','私密输入已取消或不可用，未发起机场请求。')}
      if(!validUrl(url))return block('invalid_source','需要有效 HTTPS 地址。请勿在聊天中发送链接。')
    }
    const proof=url?{url_digest:createHash('sha256').update(url).digest('hex')}:{}
    const answer=await request({...route,...proof,revision:before.data.revision,confirm:true},signal)
    if(answer?.code==='source_mismatch')return block('source_mismatch','输入的链接与服务器当前保存的地址不一致，未请求机场或发送给软路由。')
    if(answer?.code==='diagnosis_busy')return block('diagnosis_busy','已有诊断占用服务，请稍后再检查。')
    if(['diagnosis_changed','router_not_bound','source_not_bound'].includes(answer?.code))
      return block('context_changed','机场或软路由绑定已变化，未进行诊断。')
    const response=result.safeParse(answer)
    if(!response.success)return block('diagnosis_unverified','未核实诊断结果，请核对来源、链接及服务连接。未发布或更新缓存。')
    const {server}=response.data
    const data={...info,...response.data}
    let message=httpReason(server.http_status)??(server.usable_format?'服务器已取得订阅节点列表。':'服务器未确认有效节点列表，请查看阶段及错误码。')
    if(router){
      let status
      try{status=await check(router,url,server.user_agent,signal)}catch{ /* no remote output */ }
      data.home={first_status:status??null}
      data.comparison=comparison(server.first_status,status)
      message+=data.comparison==='unknown'?' 家庭对照证据不足，请核对 SSH、curl 和网络。':
        ' 首跳 HTTP 状态码为服务器 '+server.first_status+'、家庭 '+status+'。仅比较响应，不能确定出口限制或家庭订阅内容。'
    }
    return done(data,message+' 未修改缓存或发布。')
  })
}
