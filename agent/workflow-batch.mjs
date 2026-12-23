// Only the session owns this draft. The client may select a displayed index
// or answer one text field. No group array or authority is restored from text.
import {domainToASCII} from 'node:url'
import {isIP} from 'node:net'
import {templates,templateGroups} from './templates.mjs'
import {correction} from './workflow-correction.mjs'
import {regionList} from './workflow-phrases.mjs'
import {referenceChoices,checkReferences} from './workflow-policy.mjs'

export const batchMode=intent=>intent==='policy.batch'||intent==='policy.batch.compile'
const choice=(action,title,name)=>({action,title,...(name&&{name})})
const keep=choice('keep','保留原设置')
const clear=choice('clear','清空列表')
const back=choice('back','返回上一步')
const cancel=choice('cancel','取消整批编辑')
const nameSchema=templateGroups.element.shape.name

function domains(text){
  if(/[:/?#@\\%\p{Cf}]/u.test(text))return
  const values=text.split(/[\s,，、]+/).map(d=>domainToASCII(d).toLowerCase())
  if(values.length>128||values.some(v=>isIP(v)||v.length>80||!v.includes('.')||
    v.split('.').some(s=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))))return
  return [...new Set(values)]
}

export function editBatch(ctx,profile,guard,readOnly,requested){
  const {state,reply}=ctx.editing??{}
  // The parsed list is immutable. Only the ordinary editor can alter a draft.
  const draft=state??(requested?{page:'review',patches:requested.map(({region_only,...g})=>g)}:{page:'groups',patches:[]})
  const patches=draft.patches
  const start=()=>{delete draft.current; draft.page='groups'}
  const current=draft.current
  const replace=patch=>patches.some(p=>p.name===patch.name)?
    patches.map(p=>p.name===patch.name?patch:p):[...patches,patch]
  const names=()=>[...profile.groups,...patches.filter(p=>p.create).map(p=>p.name)]
  const id=ctx.item.id
  function show(error){
    const {current:g,page,patches}=draft
    const data={id,mode:readOnly?'compile':'preview',page,
      ...(page==='groups'||page==='remove'?{groups:structuredClone(patches)}:{saved:patches.length}),
      ...(g&&{editing:structuredClone(g)}),
      ...(page==='regions'&&{current_regions:profile.regions})}
    let prompt,options
    switch(page){
      case 'review':
        data.groups=structuredClone(requested)
        prompt='请逐组核对全部要求。仅改地区会保留分组类型，未指定的引用和域名保持不变。内容不符请取消并重新说明。'
        options=[choice('finish',readOnly?'只读编译全部要求':'生成整批预览，不执行'),cancel]
        break
      case 'groups':{
        const available=[...profile.editable,...patches.filter(p=>p.create).map(p=>p.name)]
        prompt='选择分组。已编辑的分组可再次修改。确认整批内容后才会编译。'
        options=available.map(n=>choice('edit',patches.some(p=>p.name===n)?'修改草稿':'编辑分组',n))
        if(patches.length<32)options.push(choice('create','新增分组'))
        if(patches.length)options.push(choice('remove','撤回一个分组的改动'),
          choice('finish',readOnly?'核对并只读编译整批':'核对整批并生成一次预览'))
        options.push(cancel)
        break
      }
      case 'remove':
        prompt='撤回本次草稿中的改动，不删除已发布的分组。'
        options=[...patches.map(p=>choice('drop','撤回改动',p.name)),back]
        break
      case 'name':prompt='请输入新分组名。不能与现有分组或保留名称重名。';break
      case 'preset':
        prompt='为当前组选择模板。'
        options=[...templates.map(t=>({...choice('preset',t.title,t.preset),description:t.description})),back]
        break
      case 'regions':
        prompt='输入允许地区，如日本和新加坡，或填保留。所有 AI 来源组共享此设置。'
        break
      case 'options':
        prompt='核对当前分组。未指定的引用和域名将保留原设置。'
        options=[choice('save','加入草稿并返回分组列表'),choice('references','设置引用分组'),
          choice('domains','设置域名'),choice('template','重选模板'),
          ...(g.preset==='privacy'?[choice('regions','调整共享地区')]:[]),choice('discard','放弃当前编辑')]
        break
      case 'references':{
        prompt='逐个选择引用项，已选项可取消。替换时只保留本次选中的引用。'
        data.original_references=profile.references[profile.groups.indexOf(g.name)]??[]
        const selected=g.include??[]
        const available=referenceChoices(profile,replace(g),g.name)
        options=[...available.map(n=>choice('toggle',selected.includes(n)?'取消引用':'加入引用',n)),
          ...(selected.length?[choice('done','使用选中的引用')]:[]),keep,clear]
        break
      }
      case 'domains':
        prompt='选择域名处理方式。'
        options=[choice('replace','输入新的域名列表'),keep,clear,back]
        break
      case 'domainList':prompt='输入完整域名列表，用空格或逗号分隔。只填域名，不含协议、路径或端口。';break
      default:throw Error('invalid_draft')
    }
    if(!options)prompt+=' 可填“返回”或“取消整批”。'
    const field=options?'choice':'answer'
    const question=ctx.ask(field,prompt,options,data)
    return {...question,editor:draft,questionGuard:guard,answers:options,
      ...(error&&{reason:error,correction:correction(error,page,'retry')})}
  }

  if(!state)return show()
  const {action,name}=reply
  if(action==='cancel'||reply.text==='取消整批')return ctx.block('cancelled','整批编辑已取消，未生成计划。')
  if(reply.text==='返回'){
    if(draft.page==='name')start()
    else draft.page=draft.page==='domainList'?'domains':draft.returnPage
    return show()
  }
  switch(draft.page){
    case 'review':
    case 'groups':
      if(action==='finish'){
        const groups=templateGroups.parse(patches)
        const error=checkReferences(ctx,profile,groups,guard,true)
        if(error)return show(error.reason)
        return {params:{id,groups}}
      }
      if(action==='create')draft.page='name'
      if(action==='remove')draft.page='remove'
      if(action==='edit'){
        const existing=patches.find(p=>p.name===name)
        draft.current=existing?structuredClone(existing):{name}
        draft.page=existing?'options':'preset'
      }
      break
    case 'remove':
      if(action==='drop'){
        if(patches.some(p=>p.name===name&&p.create)&&patches.some(p=>p.include?.includes(name)))
          return show('reference_in_use')
        draft.patches=patches.filter(p=>p.name!==name)
      }
      start()
      break
    case 'name':{
      const value=nameSchema.safeParse(reply.text)
      if(!value.success||/[:/?#@\\\p{Cf}]/u.test(value.data))return show('invalid_group_name')
      if([...names(),'DIRECT','REJECT'].some(n=>n.toLowerCase()===value.data.toLowerCase()))return show('group_exists')
      draft.current={name:value.data,create:true}
      draft.page='preset'
      break
    }
    case 'preset':
      if(action==='back'){start();break}
      current.preset=name
      delete current.allowed_regions
      if(name==='privacy'){
        const shared=patches.find(g=>g.preset==='privacy')
        if(!shared){draft.returnPage='preset';draft.page='regions';break}
        if(shared.allowed_regions)current.allowed_regions=shared.allowed_regions
      }
      draft.page='options'
      break
    case 'regions':{
      const retain=['保留','keep','保持不变'].includes(reply.text)
      const codes=retain?undefined:regionList(reply.text)
      if(!retain&&!codes)return show('invalid_regions')
      if(retain)delete current.allowed_regions
      else current.allowed_regions=codes
      draft.page='options'
      break
    }
    case 'options':
      if(action==='save'){
        if(patches.length===32&&!patches.some(p=>p.name===current.name))return show('group_limit')
        draft.patches=replace(current)
        if(current.preset==='privacy')for(const patch of draft.patches){
          if(patch.preset!=='privacy')continue
          if(current.allowed_regions)patch.allowed_regions=current.allowed_regions
          else delete patch.allowed_regions
        }
        start()
      }else if(action==='discard')start()
      else{
        if(action==='regions')draft.returnPage='options'
        draft.page=action==='template'?'preset':action
      }
      break
    case 'references':
      if(action==='toggle'){
        const list=new Set(current.include??[])
        if(list.has(name))list.delete(name)
        else if(list.size<64)list.add(name)
        else return show('reference_limit')
        current.include=[...list]
        break
      }
      if(action==='keep')delete current.include
      if(action==='clear')current.include=[]
      draft.page='options'
      break
    case 'domains':
      if(action==='keep')delete current.domains
      if(action==='clear')current.domains=[]
      draft.page=action==='replace'?'domainList':'options'
      break
    case 'domainList':{
      const values=domains(reply.text)
      if(!values)return show('invalid_domains')
      current.domains=values
      draft.page='options'
      break
    }
  }
  return show()
}
