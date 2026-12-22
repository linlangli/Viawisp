// Only bounded, non-executable metadata survives restart. No task bodies,
// private import handle, execution ticket or credentials in execution records.
// Terminal approval prompts include the visible target and expire separately.
import {randomBytes,createHash} from 'node:crypto'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {lstatSync,mkdirSync,readdirSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs'
import {createInterface} from 'node:readline/promises'
import {z} from 'zod'

export const key=z.string().regex(/^[a-f0-9]{32}$/)
export const nonce=()=>randomBytes(16).toString('hex')
export const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const hash=z.string().regex(/^[a-f0-9]{64}$/)
const record=z.strictObject({
  workflow_id:key, intent:z.string().regex(/^[a-z_.0-9]{1,64}$/),
  status:z.enum(['running','recoverable','succeeded','failed','blocked']),
  origin:hash, at:z.number().int(), receipt:key.optional(), backup:z.string().regex(/^[a-f0-9]{24}$/).optional()
})
const challenge=z.strictObject({expires:z.number().int(),prompt:z.string().max(1600),binding:hash})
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
    const path=file(id,kind), tmp=replace?file(nonce(),'tmp'):path
    writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flag:'wx'})
    if(replace)renameSync(tmp,path)
  }
  function get(id) {
    const row=read(id,'json',record)
    if(row?.workflow_id===id && clock()-row.at<ttl)return row
  }
  function list(){
    file(nonce(),'tmp')
    const rows=[]
    for(const name of readdirSync(dir)){
      if(!/^[a-f0-9]{32}\.(json|tmp|request|approved)$/.test(name))continue
      const path=join(dir,name)
      const st=lstatSync(path,{throwIfNoEntry:false})
      if(!st?.isFile())continue
      if(Date.now()-st.mtimeMs>(name.endsWith('.json')?ttl:600000)){
        try{unlinkSync(path)}catch{}
      }else if(name.endsWith('.json')){
        const row=get(name.slice(0,32))
        if(row)rows.push(row)
      }
    }
    return rows.sort((a,b)=>b.at-a.at)
  }
  return {get,list,
    start(row){list();write(row.workflow_id,'json',record.parse(row))},
    finish:row=>write(row.workflow_id,'json',record.parse(row),true),
    challenge:(id,data)=>write(id,'request',challenge.parse(data)),
    request:id=>read(id,'request',challenge),
    accept:(id,data)=>write(id,'approved',challenge.parse(data)),
    consume(id,binding){
      const data=read(id,'approved',challenge)
      if(!data || data.expires<=clock() || data.binding!==binding)return false
      unlinkSync(file(id,'approved'))
      return true
    }
  }
}

export async function approve(id) {
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error()
  const store=journal(), data=store.request(id)
  if(!data || data.expires<=Date.now())throw Error()
  const terminal=createInterface({input:process.stdin,output:process.stdout})
  try{
    console.log('Viawisp · 单次授权',id)
    console.log(data.prompt.replace(/[\p{Cc}\p{Cf}]/gu,' '))
    const answer=await terminal.question('同意上述具体操作请输入 YES，其他输入取消  ')
    if(answer!=='YES'||data.expires<=Date.now())throw Error()
    store.accept(id,data)
    console.log('已授权此计划，请返回 Agent 继续。')
  }finally{terminal.close()}
}
