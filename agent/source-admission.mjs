// Attest the exact served edition, including optional server-side overlays.
// Never retain a token, download URL, digest or remote error string in a workflow.
import {z} from 'zod'
import {verifyDownload} from './workflow-checks.mjs'
import {sourceStats} from './build-diagnostics.mjs'

const id=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const count=z.int().nonnegative().max(10000000)
const identity=z.object({receipt:id,action:z.literal('source.add'),subscription:id,source_id:id,job:id})
const proof=identity.extend({
  state:z.literal('done'),admission:z.literal('published'),publication_job:id,passed:count.positive(),
  isolated:count.optional(),delivery_sha256:z.string().regex(/^[a-f0-9]{64}$/)
})
function evidence(row){
  const checked=proof.safeParse(row)
  if(!checked.success)return
  const source=sourceStats(row.source)
  if(!['online','cache'].includes(source.state)||!source.passed||source.passed>checked.data.passed||
    (source.state==='cache'&&row.publication_job===row.job)||
    (source.state==='online'&&source.received!==source.candidates+source.malformed)||
    !(source.tested>=source.passed)||!(source.unique>=source.tested)||
    source.unique!==source.tested+source.isolated||source.candidates!==source.unique+source.duplicates+source.excluded||
    source.tested!==source.passed+source.unreachable+source.filtered)return
  return {...checked.data,source}
}

export async function acceptSource(row,{read,run,origin,signal}){
  const pending={receipt:row.receipt,action:'source.add',state:'unverified',can_undo:false}
  const target=identity.safeParse(row)
  if(target.success&&row.admission==='pending'&&['queued','running'].includes(row.state))
    return {...target.data,state:row.state,admission:'pending',can_undo:false}
  if(target.success&&row.admission==='not_activated'&&row.state==='cancelled')
    return {...target.data,state:row.state,admission:'not_activated',can_undo:false}
  const initial=evidence(row)
  if(!initial)return pending
  const {delivery_sha256,...info}=initial
  const download=await verifyDownload(run,origin,info.subscription,signal,false,delivery_sha256)
  const incomplete={...info,state:'unverified',can_undo:false,download_verified:false}
  if(!download||download.nodes<info.passed)return incomplete
  const latest=await read()
  if(JSON.stringify(evidence(latest))!==JSON.stringify(initial))return pending
  return {...info,can_undo:latest.can_undo===true,download_verified:true,download,
    refreshed_after_admission:info.publication_job!==info.job}
}
