// Local-only diagnostic. The URL comes from the desktop's hidden prompt,
// never MCP arguments. A single HTTPS GET, no proxy agent, redirects or retries.
import https from 'node:https'
import {lookup} from 'node:dns'
import {BlockList,isIP} from 'node:net'
import {readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {endpoint} from './onboarding.mjs'

// Use the package's own pinned client identity. Do not allow arbitrary headers.
const version=readFileSync(new URL('../server/compose/Dockerfile',import.meta.url),'utf8')
  .match(/\/mihomo\/releases\/download\/v(\d+\.\d+\.\d+)\//)?.[1]
export const localAgent=version&&'mihomo/'+version

const globalV6=new BlockList()
globalV6.addSubnet('2000::',3,'ipv6')
const specialV6=new BlockList()
for(const [base,bits] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])
  specialV6.addSubnet(base,bits,'ipv6')
function publicIP(ip){
  return isIP(ip)===4?endpoint.safeParse(ip).success:
    isIP(ip)===6&&globalV6.check(ip,'ipv6')&&!specialV6.check(ip,'ipv6')
}

// Resolve in the socket lookup callback to prevent re-resolution after validation.
function lookupPublic(host,options,callback){
  lookup(host,{all:true},(error,rows)=>{
    if(error)return callback(error)
    const valid=rows.filter(row=>publicIP(row.address))
    if(!valid.length)return callback(Object.assign(Error(),{code:'NON_PUBLIC'}))
    if(options.all)return callback(null,valid)
    callback(null,valid[0].address,valid[0].family)
  })
}

const parser=`
  require 'yaml'
  doc=YAML.safe_load(STDIN.read, permitted_classes: [], permitted_symbols: [], aliases: true)
  exit 1 unless doc.is_a?(Hash) && doc['proxies'].is_a?(Array)
  exit(doc['proxies'].any? { |n| n.is_a?(Hash) && n['name'].is_a?(String) && n['type'] } ? 0 : 1)
`
function contentType(header){
  const type=header?.split(';')[0]?.trim().toLowerCase()
  if(!type)return 'unknown'
  if(type==='text/html')return 'html'
  if(type==='application/json')return 'json'
  if(type==='text/plain')return 'text'
  return /^(text|application)\/(x-)?yaml$/.test(type)?'yaml':'other'
}

export async function localCheck(value,signal,get=https.get){
  const url=new URL(value)
  const host=url.hostname.replace(/^\[|\]$/g,'')
  if(!localAgent||url.protocol!=='https:'||url.username||url.password||url.hash||
     (isIP(host)?!publicIP(host):!endpoint.safeParse(host).success))throw Error('invalid_source')
  const timeout=AbortSignal.timeout(15000)
  const options={agent:false,rejectUnauthorized:true,lookup:lookupPublic,
    signal:signal?AbortSignal.any([signal,timeout]):timeout,
    headers:{'User-Agent':localAgent,'Accept-Encoding':'identity','Accept':'*/*'}}
  const trace={checked_at:Math.floor(Date.now()/1000),user_agent:localAgent,attempts:1,redirects:0}
  try{
    const res=await new Promise((resolve,reject)=>get(url,options,resolve).once('error',reject))
    const status=res.statusCode
    Object.assign(trace,{http_status:status,response:contentType(res.headers['content-type'])})
    if(status<200||status>=300){
      res.destroy()
      return trace
    }
    const chunks=[]
    let bytes=0
    for await(const chunk of res){
      bytes+=chunk.length
      if(bytes>20*1024*1024)return {...trace,error:'too_large'}
      chunks.push(chunk)
    }
    // Only a boolean leaves the parser. Bodies and YAML errors stay private.
    const parsed=spawnSync('ruby',['-EUTF-8:UTF-8','-e',parser],{
      input:Buffer.concat(chunks),stdio:['pipe','ignore','ignore'],timeout:4000})
    if(parsed.error||parsed.status===null)return {...trace,error:'parse_unavailable'}
    return {...trace,usable_format:parsed.status===0}
  }catch(error){
    if(signal?.aborted)throw Error('cancelled')
    const reason=timeout.aborted?'timeout':error.code==='NON_PUBLIC'?'non_public':
      ['ENOTFOUND','EAI_AGAIN'].includes(error.code)?'dns':
      /TLS|CERT|SSL/.test(error.code??'')?'tls':'network'
    return {...trace,error:reason}
  }
}
