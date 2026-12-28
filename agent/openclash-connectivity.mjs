import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {z} from 'zod'
import {execute} from './ssh.mjs'
import {connectionKey,hash} from './openclash-history.mjs'

const load=name=>readFileSync(new URL('./openclash'+name+'.rb',import.meta.url),'utf8')
const overlay=readFileSync(new URL('../lib/google_access.rb',import.meta.url),'utf8')+'\n'+load('-overlay')
const script=['VIAWISP_NETWORK_JOB = true',load(''),load('-network'),overlay,load('-connectivity'),
  `begin
  action, host, owner, stamp, source = 5.times.map { DATA.gets.chomp }
  puts YAML.dump(ViawispNetwork.apply(action, host, owner, stamp, DATA.read, source))
rescue StandardError
  puts YAML.dump('error'=>'unverified')
end
__END__
`].join('\n')
const reasons={
  input:'只支持已关联的标准 HTTPS 域名。',profile:'未确认当前配置或采集器归属。',busy:'软路由正在更新或存在未提交的设置。',
  policy:'当前配置存在自定义解析规则或无法确认内核直连能力。',unsupported:'此设备不支持已验证的覆写入口。',
  dns:'至少需要两个现有 DNS 上游分别通过所有节点域名解析和云端直连验证。',changed:'配置或原备份有变化，停止覆盖。',
  incompatible:'已有规则、分组或配置与本次覆写不兼容。',rolled_back:'未通过热重载验收，已恢复之前的文件和运行配置。',
  unverified:'未核实变更结果，请只读核对运行配置和备份，不要重试写入。'
}
const result=z.union([
  z.object({error:z.enum(Object.keys(reasons)),backup:connectionKey.optional()}),
  z.object({status:z.literal('ready'),revision:z.string().regex(/^[a-f0-9]{64}$/),hosts:z.int().positive(),repair:z.literal(true).optional(),
    resolvers:z.array(z.string().regex(/^(?:ipv4|[0-9.]{7,15})$/)).length(2),backup:connectionKey.optional()}),
  z.object({status:z.literal('absent')}),
  z.object({status:z.enum(['current','installed','restored']),backup:connectionKey,direct:z.boolean()})
])
async function exchange(target,fields,signal){
  const timeout=AbortSignal.timeout(165000)
  const output=await execute(target,'ruby -',script+fields.join('\n')+'\n'+overlay,signal?AbortSignal.any([signal,timeout]):timeout)
  const decoded=spawnSync('ruby',['-ryaml','-rjson','-e','puts JSON.generate(YAML.safe_load(STDIN.read))'],
    {input:output,encoding:'utf8',timeout:5000,maxBuffer:4096})
  return result.parse(JSON.parse(decoded.stdout))
}
export async function connectivity(state,args,signal,notify,send=exchange){
  const {service,connection_id,router_id,subscription_id,ssh}=state
  const host=new URL(service).hostname
  const owner=router_id+':'+hash(service)+':'+subscription_id
  const data={service,connection_id,router_id}
  const stop=(reason,backup)=>({status:'blocked',reason,...data,...(backup&&{result:{backup}}),next:{kind:'stop',message:reasons[reason]}})
  const done=(r,message)=>({status:r.status,...data,result:r,next:{kind:'done',message}})
  const remove=args.action==='restore_connectivity'
  if (service!=='https://'+host || !/^[a-z0-9][a-z0-9.-]+\.[a-z]{2,63}$/.test(host))return stop('input')
  const check=(step,stamp='-')=>send(ssh,[step+(remove?'_restore':'_enable'),host,owner,stamp,state.proof?.source??'-'],signal)
  const plan=await check('plan')
  if(plan.error)return stop(plan.error,plan.backup)
  if(state.proof && !plan.repair)return stop('changed')
  if(plan.status==='absent')return done(plan,'尚未配置此网络覆写。')
  if(plan.status==='current')return done(plan,plan.direct?'已配置专用解析和云端直连优先规则，请核对心跳。':'已安装覆写，当前未确认首选直连，请检查运行状态。')
  if(plan.status!=='ready')return stop('unverified')
  const revision=hash([connection_id,owner,args.action,state.proof?.binding,plan.revision])
  if(!args.confirm)return {status:'ready',...data,resolvers:plan.resolvers,hosts:plan.hosts,backup:plan.backup,repair:plan.repair,
    next:{kind:'confirm',tool:'viawisp_execute',arguments:{action:args.action,connection_id,revision},
      message:(state.proof?'旧源文件未匹配云端版本，已核实原订阅地址和定时任务。只修复运行配置，等待原定时更新。':'')+(remove?'移除本插件的专用 DNS 和云端分流，恢复原覆写脚本，保留备份。':
        (plan.repair?'检测到覆写缺失。备份运行配置及旧脚本，重新应用原专用 DNS 和分流，保留 Google 域名策略。':'在软路由上备份运行配置和覆写脚本。')+
        '当前配置的节点及 '+host+' 使用已验证的 DNS（'+plan.resolvers.join('、')+'）。该域名优先 DIRECT，失败回退 Final。隐藏组每 180 秒检查公开入口，可能消耗少量代理流量。')+
      '热重载 OpenClash 可能短暂断网，验收失败尝试回退。保留源订阅、定时任务、手选设置和采集历史。'}}
  if(args.revision!==revision)return stop('changed')
  await notify?.(plan.repair?'已核对原备份和 DNS，将备份当前配置、修复覆写并热重载 OpenClash。':'已核对配置，将备份并热重载 OpenClash，随后验证运行规则。',undefined,'executing')
  const r=await check('apply',plan.revision).catch(()=>({error:'unverified'}))
  if(r.error)return stop(r.error,r.backup)
  if(r.status!==(remove?'restored':'installed')||r.direct===remove)return stop('unverified',r.backup)
  return done(r,remove?'已核对原覆写脚本和运行规则。':'热重载、云端直连选择和 HTTPS 入口已通过验证，另查心跳及订阅更新。')
}
