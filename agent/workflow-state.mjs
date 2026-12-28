// Only allowlisted deployment targets and non-secret checks survive restart.
// No private import handles, closures, execution tickets or credentials.
// Terminal approval prompts include the visible target and expire separately.
import {randomBytes,createHash} from 'node:crypto'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {linkSync,lstatSync,mkdirSync,readdirSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs'
import {createInterface} from 'node:readline/promises'
import {z} from 'zod'
import {batchSnapshot} from './workflow-batch-draft.mjs'
import {ledger} from './workflow-progress.mjs'
import {ssh} from './ssh.mjs'
import {reportSchema} from './workflow-diff.mjs'
import {limits,sequenceSteps,stepName} from './workflow-rules.mjs'

export const key=z.string().regex(/^[a-f0-9]{32}$/)
export const nonce=()=>randomBytes(16).toString('hex')
export const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const hash=z.string().regex(/^[a-f0-9]{64}$/)
const domain=z.string().max(253).regex(/^[a-zA-Z0-9.-]+$/)
const snapshot=z.string().regex(/^[a-f0-9]{24}$/)
const onboard=z.literal(true).optional()
const resource=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const serverInput=z.strictObject({domain:domain.optional(),ssh:ssh.optional(),proxy:z.enum(['caddy','external']).optional(),onboard,emergency:z.literal(true).optional(),
  when:z.literal('needed').optional(),backup:snapshot.optional(),service:z.enum(['nginx','caddy']).optional(),accept_acme_terms:z.boolean().optional(),...limits})
const serverPlan=z.strictObject({
  intent:z.enum(['server.upgrade','server.restore','server.backup','server.repair','server.setup','server.site','server.pair']),
  origin:hash,input:serverInput,expires:z.number().int(),binding:hash,terminal:z.boolean()
})
const sequencePlan=serverPlan.extend({
  intent:z.literal('workflow.run'),
  input:z.strictObject({id:resource,steps:sequenceSteps.refine(s=>stepName(s[0])==='server.upgrade'),
    ssh:ssh.optional(),anchor:hash.optional(),...limits})
})
const pending=z.discriminatedUnion('intent',[serverPlan,sequencePlan,serverPlan.extend({
  intent:z.enum(['router.upgrade','router.connectivity','router.restore_connectivity','router.refresh']),
  input:z.strictObject({connection_id:z.string().regex(/^[a-f0-9]{24}$/).optional(),...limits})
})])
const counts=z.strictObject({identity:z.boolean(),build:z.boolean(),inventory:z.boolean(),
  total:z.int().nonnegative(),downloads:z.int().nonnegative(),failed:z.int().nonnegative(),skipped:z.int().nonnegative()})
const check=z.strictObject({target:z.strictObject({domain,ssh}),instance:hash,binding:hash,build:z.string().max(64).optional(),
  version:z.string().max(80).optional(),inventory:hash.optional(),snapshot:z.boolean()})
const record=z.strictObject({
  workflow_id:key, intent:z.string().regex(/^[a-z_.0-9]{1,64}$/),
  status:z.enum(['running','recoverable','succeeded','failed','blocked']),
  origin:hash, at:z.number().int(), receipt:key.optional(), backup:snapshot.optional(),
  step:z.enum(['source.import','profile.create','subscription.create','policy.apply','source.add','source.detach','subscription.edit','subscription.refresh']).optional(),
  ledger:ledger.optional(),subject:resource.optional(),admitted:hash.optional(),report:reportSchema.optional(),
  acceptance:z.strictObject({passed:z.int().positive(),isolated:z.int().nonnegative(),
    source:z.strictObject({passed:z.int().positive(),isolated:z.int().nonnegative(),tested:z.int().nonnegative()}),
    download:z.strictObject({nodes:z.int().positive(),groups:z.int().nonnegative(),rules:z.int().nonnegative()}),
    refreshed_after_admission:z.boolean()}).optional(),
  stage:z.enum(['queued','checking','executing','build','backup','restart','rollback','verify','accept','downloads']).optional(),
  heartbeat:z.number().int().optional(),reason:z.string().regex(/^[a-z_]{1,64}$/).optional(),
  job:z.union([serverPlan,sequencePlan]).optional(),check:check.optional(),verification:counts.optional(),applied:z.boolean().optional(),
  follow:z.union([
    z.strictObject({intent:z.literal('workflow.run'),input:z.strictObject({id:resource,steps:sequenceSteps,anchor:hash,...limits})}),
    z.strictObject({intent:z.enum(['server.setup','server.connect']),input:z.strictObject({
      domain,onboard,emergency:z.literal(true).optional(),ssh:ssh.optional(),proxy:z.enum(['caddy','external']).optional(),service_ssh:ssh.optional(),
      method:z.literal('service_ssh').optional()})}),
    z.strictObject({intent:z.literal('server.emergency'),input:z.strictObject({domain,action:z.literal('enable'),onboard})}),
    z.strictObject({intent:z.literal('subscription.setup'),input:z.strictObject({
      domain,source_id:resource.optional(),profile_id:resource.optional()})}),
    z.strictObject({intent:z.literal('subscription.verify'),input:z.strictObject({id:resource})})
  ]).optional()
})
const challenge=z.strictObject({expires:z.number().int(),prompt:z.string().max(1600),binding:hash})
// A draft cannot authorize anything. Store stable IDs, constraints and hashes
// only. Never serialize an arbitrary operation input or a remote response.
const draftSchema=z.strictObject({
  origin:hash,expires:z.int(),phase:z.enum(['question','preview','continuation']),
  batch:batchSnapshot.optional(),
  intent:z.enum(['workflow.run','policy.wizard','policy.batch','subscription.refresh','subscription.edit',
    'source.add','source.detach','subscription.bind']),
  ledger:ledger.optional(),target:hash.optional(),guard:hash.optional(),group:hash.optional(),selection:hash.optional(),label:hash.optional(),
  input:z.strictObject({id:resource.optional(),steps:sequenceSteps.optional(),anchor:hash.optional(),
    source_id:resource.optional(),addition:z.union([z.literal('new'),z.strictObject({source_id:resource})]).optional(),preset:z.enum(['basic','performance','privacy']).optional(),
    regions:z.literal('keep').optional(),...limits,
    values:z.union([z.strictObject({source_id:resource}),z.strictObject({profile:resource}),
      z.strictObject({paused:z.boolean()})]).optional()})
})
const ttl=86400000
export function journal(home=homedir(),clock=Date.now) {
  const dir=join(home,'.config','viawisp','workflows')
  function file(id,kind) {
    mkdirSync(dir,{recursive:true,mode:0o700})
    const st=lstatSync(dir)
    if(!st.isDirectory() || st.uid!==process.getuid() || st.mode&0o077) throw Error('unsafe_directory')
    return join(dir,key.parse(id)+'.'+kind)
  }
  function read(id,kind,schema) {
    const path=file(id,kind), st=lstatSync(path,{throwIfNoEntry:false})
    if(!st)return
    if(!st.isFile()||st.mode&0o077||st.uid!==process.getuid()||st.size>8192)throw Error('unsafe_record')
    return schema.parse(JSON.parse(readFileSync(path,'utf8')))
  }
  function write(id,kind,value,replace=false) {
    const path=file(id,kind), tmp=file(nonce(),'tmp')
    const data=JSON.stringify(value)
    if(Buffer.byteLength(data)>8192)throw Error('record_too_large')
    writeFileSync(tmp,data,{mode:0o600,flag:'wx'})
    if(replace)renameSync(tmp,path)
    else try{linkSync(tmp,path)}finally{unlinkSync(tmp)}
  }
  function drop(id,kind){
    try{unlinkSync(file(id,kind));return true}catch(e){if(e.code!=='ENOENT')throw e;return false}
  }
  function get(id) {
    const row=read(id,'json',record)
    if(row?.workflow_id===id && clock()-row.at<ttl)return row
  }
  function list(){
    file(nonce(),'tmp')
    const rows=[]
    for(const name of readdirSync(dir)){
      if(!/^[a-f0-9]{32}\.(json|tmp|request|approved|plan|claim|used|draft)$/.test(name))continue
      const path=join(dir,name)
      const st=lstatSync(path,{throwIfNoEntry:false})
      if(!st?.isFile())continue
      if(Date.now()-st.mtimeMs>(/\.(json|claim|used|draft)$/.test(name)?ttl:600000)){
        try{unlinkSync(path)}catch{}
      }else if(name.endsWith('.json')){
        const row=get(name.slice(0,32))
        if(row)rows.push(row)
      }
    }
    return rows.sort((a,b)=>b.at-a.at)
  }
  function draft(id){
    const row=read(id,'draft',draftSchema)
    if(row&&row.expires>clock())return row
  }
  return {get,list,draft,
    saveDraft(id,data){
      const row=draftSchema.safeParse({...data,expires:clock()+ttl})
      if(!row.success||Buffer.byteLength(JSON.stringify(row.data))>8192)return false
      list()
      write(id,'draft',row.data)
      return true
    },
    drafts(origin){
      const rows=readdirSync(dir).filter(n=>/^[a-f0-9]{32}\.draft$/.test(n)).flatMap(n=>{
        const task_id=n.slice(0,32),row=draft(task_id)
        if(!row||row.origin!==origin||row.input.anchor&&read(row.input.anchor.slice(0,32),'used',key))return []
        return [{task_id,...row}]
      })
      const active=new Set(rows.filter(r=>r.phase!=='continuation').map(r=>r.input.anchor))
      return rows.filter(r=>r.phase!=='continuation'||!active.has(r.input.anchor)).sort((a,b)=>b.expires-a.expires)
    },
    takeDraft(id){
      if(!drop(id,'draft'))return false
      drop(id,'request')
      drop(id,'approved')
      return true
    },
    savePlan(id,data){list();write(id,'plan',pending.parse(data))},
    plan:id=>read(id,'plan',pending),
    pending(){
      list()
      return readdirSync(dir).filter(n=>/^[a-f0-9]{32}\.plan$/.test(n)).flatMap(n=>{
        const id=n.slice(0,32),p=read(id,'plan',pending)
        return p&&p.expires>clock()?[{...p,workflow_id:id}]:[]
      })
    },
    take(id){
      if(!drop(id,'plan'))return false
      drop(id,'request')
      drop(id,'approved')
      return true
    },
    claim:id=>write(id,'claim',{}),
    advanced:anchor=>read(anchor.slice(0,32),'used',key),
    advance(anchor,id){
      try{write(anchor.slice(0,32),'used',key.parse(id));return true}
      catch(e){if(e.code==='EEXIST')return false;throw e}
    },
    start(row){list();write(row.workflow_id,'json',record.parse(row))},
    finish:row=>write(row.workflow_id,'json',record.parse(row),true),
    challenge:(id,data)=>write(id,'request',challenge.parse(data)),
    request:id=>read(id,'request',challenge),
    cancel(id){
      drop(id,'draft')
      drop(id,'request')
      drop(id,'approved')
      drop(id,'plan')
    },
    accept:(id,data)=>write(id,'approved',challenge.parse(data)),
    approved(id,binding){
      const data=read(id,'approved',challenge)
      return Boolean(data&&data.expires>clock()&&data.binding===binding)
    },
    consume(id,binding){
      const data=read(id,'approved',challenge)
      if(!data || data.expires<=clock() || data.binding!==binding)return false
      if(!drop(id,'approved'))return false
      return drop(id,'request')
    }
  }
}

export function approvalProblem(data,now,answer) {
  if(!data)return '找不到这条计划，可能已清理、取消或处理。请让 Agent 先核对原计划状态。'
  if(data.expires<=now)return '计划已过期，请让 Agent 重新预览并使用新编号。'
  if(answer!==undefined && answer!=='YES')return '未输入完整的大写 YES，本次计划已取消。'
}

export async function approve(id) {
  if(!process.stdin.isTTY||!process.stdout.isTTY)return '请本人在本机交互式终端执行，不能使用管道或重定向。'
  if(!key.safeParse(id).success)return '计划编号格式不正确，请核对完整命令。'
  const store=journal(), data=store.request(id)
  const problem=approvalProblem(data,Date.now())
  if(problem)return problem
  const terminal=createInterface({input:process.stdin,output:process.stdout})
  try{
    console.log('Viawisp · 单次授权',id)
    console.log(data.prompt.replace(/[\p{Cc}\p{Cf}]/gu,' '))
    console.log('本机时间有效至',new Date(data.expires).toLocaleString('zh-CN',{hour12:false}))
    const answer=await terminal.question('同意上述具体操作请输入 YES，其他输入取消  ')
    if(answer!=='YES'||data.expires<=Date.now()){
      store.cancel(id)
      return approvalProblem(data,Date.now(),answer) || '本次计划已取消。'
    }
    store.accept(id,data)
    console.log('已授权此计划，请返回 Agent 继续。')
  }finally{terminal.close()}
}
