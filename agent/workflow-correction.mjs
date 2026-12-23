// Diagnostics are drawn only from fixed messages and schema keys. Never echo
// the invalid payload or turn an authorization failure into a retry.
const tips={
  target_required:'先核对目标。明确指定的名称不可替换为默认项或上一条记录。',
  invalid_domains:'请填写域名，例如 example.org，多个域名用逗号分隔。不能含链接、端口或路径。',
  group_exists:'该名称已占用，请换一个组名。',
  invalid_group_name:'请输入 1 至 80 个字符的组名，不能使用链接或保留名。',
  invalid_regions:'请填日本、新加坡等已知地区名或两位地区代码，保留原设置可填“保留”。',
  reference_in_use:'请先撤回引用这个新分组的改动，或修改对应引用。',
  group_limit:'一批最多编辑 32 个分组，请撤回一项或先核对本批。',
  reference_limit:'最多引用 64 项，请先取消一项。',
  group_cycle:'请调整引用，避免自身引用和循环。',
  unknown_group_reference:'请保留原引用，或从有效分组中选择替代项。',
  unknown_preset:'模板不存在，请按编号选择可用模板。不要把模板标题填入引用。',
  unclear_regions:'请列出所有允许的地区名或两位代码，保留原目标和限制。',
  unknown_group:'请选择已有分组，新增分组需要明确选择新增。',
  regions_require_ai:'只有 AI 优选接受地区设置。请核对所选模板。',
  mixed_policy_input:'单组用向导，多组用批量向导，不能同时传两套参数。',
  invalid_answer:'仅按本次问题的格式回答。',
  invalid_request:'请只传当前步骤需要的参数。不要附带额外编号、确认或凭证。',
  wrong_intent:'通过 discover 查询此意图应使用的工具。',
  invalid_sequence:'请核对前置检查、执行条件和顺序。',
  incomplete_request:'请核对遗漏的步骤，保持全部限制。',
  unsupported_condition:'请明确触发条件，不能将该任务改成无条件执行。'
}
export function correction(code,field,action='clarify',extra={}){
  return {code,field,action,expected:tips[code]??tips.invalid_request,...extra}
}
export function retryAnswer(q,id,simple=false){
  const range=q.options?{min:1,max:q.options.length}:{}
  const expected=q.options?'只填选项编号 1 至 '+q.options.length+'。':
    q.renameOnly?'请只提供已确认的新名称，不能用布尔值或启停指令代替。':
    q.intent==='subscription.edit'&&q.field==='values'?'请核对改名或暂停、恢复的意图，不要把操作词填成新名称。':
    q.field==='regions'?tips.invalid_regions:q.field==='handle'?'请仅提供 32 位一次性导入编号。':'请只补充本轮所需的一个字段。'
  const retry=simple?{tool:'viawisp_plan',arguments:{input:{session_id:id}}}:
    {tool:'viawisp_'+q.tool,arguments:{workflow_id:id,input:{}}}
  const answer=q.options?'choice':simple?'answer':q.field
  return correction('invalid_answer',q.field,'retry',{...range,answer,expected,retry})
}
export function schemaCorrection(issue,properties){
  let spec={properties}
  const path=[]
  for(const key of issue.path){
    const child=typeof key==='number'?spec.items:Object.hasOwn(spec.properties??{},key)&&spec.properties[key]
    if(!child)break
    path.push(key)
    spec=child
  }
  const field=path.join('.')||'input'
  const choices=spec.enum?.filter(x=>typeof x==='string')
  const expected=choices?.length?'请选择 '+choices.join('、')+'。':
    issue.code==='unrecognized_keys'?'请移除未声明字段。':spec.description??'请根据当前字段格式填写。'
  return correction('invalid_field',field,'review_schema',{expected,...(choices?.length&&{choices})})
}
export function withCorrection(result){
  const {reason,field}=result
  if(!result.correction&&Object.hasOwn(tips,reason))
    result.correction=correction(reason,field??'request',result.choices?'choose':'clarify')
  if(result.correction){
    const {expected,retry,answer}=result.correction
    if(retry&&result.next===retry)
      result.summary={...result.summary,outcome:'本次答案无效，原问题仍有效',next_step:expected+' 按原问题在 next.arguments.input 补 '+answer+'。'}
    else if(expected&&result.summary&&!result.summary.next_step.includes(expected))
      result.summary={...result.summary,next_step:expected+' '+result.summary.next_step}
  }
  return result
}
