// References are edges between actual groups. A preset title has no special
// meaning here. The server still compiles and validates the entire patch.
const builtins=['DIRECT','REJECT']

function reaches(edges,from,target,visited=new Set()){
  if(builtins.includes(from)||visited.has(from))return false
  if(from===target)return true
  visited.add(from)
  return (edges.get(from)??[]).some(child=>reaches(edges,child,target,visited))
}

export function referenceChoices(profile,patches,group){
  const edges=new Map(profile.groups.map((name,i)=>[name,profile.references[i]]))
  for(const patch of patches)edges.set(patch.name,patch.include??edges.get(patch.name)??[])
  return [...new Set([...edges.keys(),...builtins])].filter(name=>!reaches(edges,name,group))
}

export function checkReferences(ctx,profile,patches,guard,bulk){
  const edges=new Map(profile.groups.map((name,i)=>[name,profile.references[i]]))
  for(const patch of patches){
    if(patch.create)edges.set(patch.name,[])
    if(!edges.has(patch.name))return ctx.block('unknown_group','请先从当前策略选择分组。')
    if(patch.include!==undefined)edges.set(patch.name,patch.include)
  }
  for(const [index,patch] of patches.entries()){
    if(!patch.include)continue
    const invalid=patch.include.findIndex(name=>!edges.has(name)&&!builtins.includes(name))
    if(invalid<0)continue
    const names=[...new Set([...edges.keys(),...builtins])].filter(name=>
      !patch.include.includes(name)&&!reaches(edges,name,patch.name))
    const choices=[{title:'保留该组原有引用，不应用这次的引用列表'},
      ...names.map(name=>({title:'替换错误引用',name}))]
    // Keep the complete patch server-side in the MCP session. The model may
    // select a repair by number but cannot replace any other part of the plan.
    const answers=[undefined,...names.map(name=>patch.include.map((v,i)=>i===invalid?name:v))]
      .map(include=>bulk?patches.map((g,i)=>{
        if(i!==index)return g
        const corrected={...g}
        if(include===undefined)delete corrected.include
        else corrected.include=include
        return corrected
      }):include)
    return {...ctx.ask(bulk?'groups':'include',
      '引用的分组不存在。模板标题只用于选择模板。请用户选择保留原引用或替换错误项，尚未编译或写入。',
      choices,{id:ctx.item.id,group:patch.name,reference_number:invalid+1}),
      reason:'unknown_group_reference',questionGuard:guard,answers}
  }
  for(const patch of patches){
    if(patch.include?.some(name=>reaches(edges,name,patch.name)))
      return ctx.block('group_cycle','分组不能引用自身或形成环。请核对引用关系。')
  }
}
