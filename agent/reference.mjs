// Static generation only. Never enumerate a user's service or local credentials.
import {readFileSync,writeFileSync} from 'node:fs'
import {workflowReference,workflowTools} from './workflow.mjs'
import {topics,helpView} from './workflow-help.mjs'
import {templates} from './templates.mjs'
const output=new URL('../skills/viawisp/references/intents.md',import.meta.url)
function type(schema){
  if(schema.enum)return schema.enum.join(' / ')
  if(schema.const!==undefined)return String(schema.const)
  if(schema.anyOf||schema.oneOf)return [...new Set((schema.anyOf??schema.oneOf).map(type))].join(' 或 ')
  if(schema.type==='array')return '['+type(schema.items)+']'
  if(schema.properties)return '{'+fields(schema)+'}'
  return schema.type??'value'
}
function fields(schema){
  return Object.entries(schema.properties??{}).map(([field,item])=>
    field+(schema.required?.includes(field)?'':'?')+' '+type(item)).join(', ')
}
const lines=['# Viawisp 意图索引','','由 npm run docs:generate 从当前 MCP 注册表生成。问号表示可选，方括号表示列表。精确限制和默认值以 discover 指定 intent 后返回的 input 为准。','',
  '## 分组模板','','| preset | 名称 | 场景 | 必需能力 | 使用范围 |','|---|---|---|---|---|']
for(const t of templates)lines.push('| '+[t.preset,t.title,t.scene,t.required.join(', '),t.description].join(' | ')+' |')
lines.push('','## 按需说明','','viawisp_discover 传 intent 为 `help` 可列出主题。','')
for(const key of Object.keys(topics)){
  const {intent,title}=helpView('help.'+key)
  lines.push('- `'+intent+'` '+title)
}
const actions=workflowReference()
for(const t of workflowTools()){
  lines.push('','## '+t.name,'',t.description,'','参数 `'+fields(t.inputSchema)+'`')
  const entries=actions.filter(a=>a.tool===t.name)
  if(entries.length)lines.push('','| intent | input |','|---|---|')
  for(const {intent,input} of entries)lines.push('| `'+intent+'` | `'+(fields(input)||'{}')+'` |')
}
const result=lines.join('\n')+'\n'
if(process.argv.includes('--check')){
  if(readFileSync(output,'utf8')!==result)throw Error('参数表过期，请执行 npm run docs:generate')
}else writeFileSync(output,result)
