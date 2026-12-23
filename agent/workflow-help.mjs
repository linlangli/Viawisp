// One packaged document backs both the Skill fallback and the MCP topic views.
// A request can select a known heading, never a path, URL or arbitrary offset.
import {readFileSync} from 'node:fs'

export const topics=Object.freeze({
  wizard:'向导与纠错',policy:'分组与编译',subscription:'订阅与机场',
  sequence:'条件与连续任务',server:'服务部署与授权',router:'采集与软路由',recovery:'恢复与验收'
})
export function helpView(intent){
  if(intent==='help')return {topics:Object.entries(topics).map(([key,title])=>({intent:'help.'+key,title}))}
  const key=intent.slice(5)
  if(!intent.startsWith('help.')||!Object.hasOwn(topics,key))return
  const text=readFileSync(new URL('../skills/viawisp/references/guides.md',import.meta.url),'utf8')
  const title=topics[key]
  const topic=text.split(/^## /m).find(part=>part.startsWith(title+'\n'))
  if(!topic)throw Error('missing_guide')
  return {intent,title,guide:topic.slice(title.length).trim()}
}
