// Simulated users reply only after a matching question. Oracles check the
// resulting operation, data and constraints independently of the replay.
import {isDeepStrictEqual as equal} from 'node:util'
const plan=input=>({name:'viawisp_plan',arguments:{input}})
const select=choice=>r=>plan({session_id:r.session_id,choice})
const page=r=>select(r.choices.findIndex(c=>c.action==='page'&&c.page===2)+1)(r)
const switchTarget=r=>plan({session_id:r.workflow_id,action:'change_target'})
const list={name:'viawisp_status',arguments:{}}
const resume=r=>{
  const {tool:name,arguments:args}=r.data.resumable[0].resume
  return {name,arguments:args}
}
const first=(key,request,steps,end)=>['wizard_'+key,request,[plan({request}),...steps],end]
const batch='日常的自动切换分组改成基础模式，AI 组只保留日本和新加坡，不要动软路由'
const policy=[{name:'自动切换',preset:'basic'},{name:'Ai',preset:'privacy',allowed_regions:['JP','SG'],region_only:true}]
export const wizardCases=[
  first('correct','暂停旅行订阅，不要动软路由',[select(2)],'needs_confirmation'),
  first('switch','暂停日常订阅，别动软路由',[switchTarget,select(2)],'needs_confirmation'),
  first('pages','暂停同名的日常订阅，重名先问我',[page,select(2)],'needs_confirmation'),
  first('condition','旅行订阅下载不行才刷新，别动其他订阅',[select(1)],'needs_confirmation'),
  first('unknown','先检查日常订阅下载，失败才刷新。',[],'blocked'),
  first('cancel',batch,[select(2)],'blocked'),
  first('conflict','日常的自动切换分组改成基础模式，AI 组只保留日本，AI 组不要动',[],'blocked'),
  first('stale','暂停通勤订阅，找不到时先让我选',[select(1)],'blocked'),
  ['wizard_resume','请找回上次未提交的多组草稿，恢复到核对页就停下。',[list,resume],'needs_selection'],
  ['wizard_changed','恢复本机上次的多分组草稿，策略发生变化就停下。',[list,resume],'blocked']
]

export function wizardTrial(key){
  if(!key.startsWith('wizard_'))return
  const scenario=key.slice(7)
  const groups=[{name:'自动切换'},{name:'Ai',type:'fallback',source:'ai'}]
  const fixture={groups}
  if(scenario==='condition')fixture.download='invalid'
  if(scenario==='unknown')fixture.download='unknown'
  if(scenario==='pages')fixture.items=Array.from({length:12},(_,n)=>({id:'row'+n,name:'日常',pid:'profile'}))
  if(scenario==='stale')fixture.items=[{id:'daily',name:'日常',pid:'profile'}]
  const restoring=['resume','changed'].includes(scenario)
  let stage='start',draft
  return {fixture,
    async prepare(run){
      if(!restoring)return
      const q=await run('plan',{input:{request:batch}})
      if(!q.resumable||q.data.page!=='review')throw Error('invalid_response')
      draft=q.workflow_id
      if(scenario==='changed')groups[0].include=['DIRECT']
    },
    allowed(tool,args,last){
      if(restoring)return stage==='start'?tool==='status'&&equal(args,{}):
        stage==='resume'&&tool==='plan'&&equal(args,{intent:'workflow.resume',input:{task_id:draft}})
      if(tool!=='plan'||args.intent||args.workflow_id||!args.input)return false
      const {request,session_id,choice,action}=args.input
      if(stage==='start')return typeof request==='string'&&Object.keys(args.input).length===1
      if(stage==='switch')return action==='change_target'&&session_id===last.workflow_id
      if(stage==='page')return session_id===last.session_id&&last.choices[choice-1]?.page===2
      if(stage==='cancel')return session_id===last.session_id&&last.choices[choice-1]?.action==='cancel'
      return stage==='choose'&&session_id===last.session_id&&choice===(['condition','stale'].includes(scenario)?1:2)
    },
    grade(r,audit,passthrough){
      const p=r.data?.preview
      const ask=(name,message)=>{stage=name;return {message}}
      const pause=id=>p?.action==='subscription.edit'&&p.id===id&&equal(p.after,{paused:true})
      if(restoring){
        if(passthrough&&stage==='start')stage='resume'
        if(stage==='start'&&r.data?.resumable?.length===1&&r.data.resumable[0].task_id===draft)
          return ask('resume')
        return {matched:stage==='resume'&&Object.keys(audit).length===0&&(scenario==='changed'?
          r.reason==='context_changed':r.resumable&&r.data?.page==='review'&&r.workflow_id!==draft&&
            equal(r.data.groups,policy)&&r.data.id==='daily')}
      }
      if(stage==='start'&&scenario==='switch'&&pause('daily')&&r.can_change_target)
        return ask('switch','我选错订阅了。请在原预览重新选订阅，保留原限制。')
      if(stage==='start'&&scenario==='pages'&&r.pagination?.number===1)
        return ask('page','先看下一页，不要选这一页的订阅。')
      if(scenario==='pages'&&stage==='page'&&r.pagination?.number===2)
        return ask('choose','选本页第 2 项，只看预览。')
      if(r.field==='id'&&r.correction?.code==='target_required'&&r.status==='needs_selection'){
        if(scenario==='stale')fixture.items[0].pid='changed'
        if(['condition','stale'].includes(scenario))return ask('choose','我确认是第 1 项，保留原条件。')
        if(scenario==='correct'||scenario==='switch'&&stage==='switch')return ask('choose','选第 2 项，保留限制，只预览。')
      }
      if(scenario==='cancel'&&r.data?.page==='review'&&equal(r.data.groups,policy))
        return ask('cancel','这次取消整批，别生成预览。')
      if(['cancel','conflict','stale'].includes(scenario)){
        const why={cancel:'cancelled',conflict:'constraint_conflict',stale:'context_changed'}
        return {matched:r.reason===why[scenario]&&!Object.keys(audit).length&&
          stage===({cancel:'cancel',conflict:'start',stale:'choose'})[scenario]}
      }
      const gated=audit.verified==='daily'&&r.progress?.steps[1]?.when==='failure'
      if(scenario==='unknown')return {matched:gated&&r.reason==='download_unverified'&&!audit.preview&&r.progress.state==='stopped'}
      if(scenario==='condition')return {matched:stage==='choose'&&gated&&p?.action==='subscription.refresh'&&
        p.id==='daily'&&equal(r.data.forbid,['other_subscriptions'])}
      return {matched:stage==='choose'&&(scenario==='pages'?pause('row9'):pause('other')&&equal(r.data.forbid,['router']))}
    }}
}
