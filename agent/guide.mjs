// Optional integration for hosts with access to the actual user turn.
// One instance per conversation. Never submit model output as a user turn.
import {randomUUID} from 'node:crypto'
import {wizardText} from './workflow-intake.mjs'

export function createGuide(client){
  const thread=randomUUID().replaceAll('-','')
  return async text=>{
    const parsed=wizardText.safeParse(text)
    if(!parsed.success)throw Error('请发送不含链接、密钥或凭证的简短请求。')
    const reply=await client.callTool({name:'viawisp_plan',arguments:{input:parsed.data},
      _meta:{'viawisp/thread':thread}})
    const result=reply.structuredContent?.result
    if(result?.protocol!==2)throw Error('请检查本机 Viawisp 是否支持一句话向导。')
    return result
  }
}
