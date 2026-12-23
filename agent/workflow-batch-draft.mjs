// The journal stores only references to existing groups. Rebuild the editor
// against an identical subscription + policy before issuing a new question.
import {z} from 'zod'
const hash=z.string().regex(/^[a-f0-9]{64}$/)
const patch=z.strictObject({
  name:hash,preset:z.enum(['basic','performance','privacy']).optional(),
  region_only:z.literal(true).optional(),
  allowed_regions:z.array(z.string().regex(/^[A-Z]{2}$/)).min(1).max(64).optional(),
  include:z.array(hash).max(64).optional(),domains:z.tuple([]).optional()
})
export const batchSnapshot=z.strictObject({
  page:z.enum(['groups','review','remove','name','preset','regions','options','references','domains','domainList']),
  returnPage:z.enum(['preset','options']).optional(),patches:z.array(patch).max(32),current:patch.optional()
})

export function encodeBatch(editor,requested,digest){
  if(!editor||!editor.current&&!editor.patches.length)return
  const encode=({name,include,...rest})=>({...rest,name:digest(name),include:include?.map(digest)})
  const patches=editor.page==='review'?requested:editor.patches
  if(!patches||[...patches,editor.current].some(g=>g?.create||g?.domains?.length))return
  const value=batchSnapshot.safeParse({...editor,patches:patches.map(encode),
    current:editor.current&&encode(editor.current)})
  if(value.success)return value.data
}

export function decodeBatch(snapshot,profile,digest){
  const names=new Map()
  for(const name of [...profile.groups.map(g=>g.name),'DIRECT','REJECT']){
    const key=digest(name)
    if(names.has(key))return
    names.set(key,name)
  }
  const decode=({name,include,...rest})=>({...rest,name:names.get(name),...(include&&{include:include.map(h=>names.get(h))})})
  const patches=snapshot.patches.map(decode)
  const current=snapshot.current&&decode(snapshot.current)
  if(patches.some(p=>!p.preset)||[...patches,...(current?[current]:[])].some(p=>
    !p.name||p.include?.some(n=>!n)||!profile.groups.some(g=>g.name===p.name&&
    !g.strategy&&!['keyword','selected','none'].includes(g.source))))return
  if(snapshot.page==='review')return {requested:patches}
  if([...patches,current].some(p=>p?.region_only))return
  if(Boolean(current)!==['preset','regions','options','references','domains','domainList'].includes(snapshot.page)||
    current&&!current.preset&&snapshot.page!=='preset')return
  return {editing:{state:{...snapshot,patches,current}}}
}
