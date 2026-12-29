import {z} from 'zod'

export const httpCode=z.int().min(100).max(599)
export const requestTrace=z.object({
  stage:z.enum(['prepare','request','dns','connect','tls','read','http','redirect','parse','proxies']),
  client:z.enum(['unknown','mihomo','clash.meta']),
  response:z.enum(['unknown','html','json','yaml','text','other']),
  attempts:z.int().min(0).max(2),redirects:z.int().min(0).max(10),
  http_status:httpCode.optional(),first_status:httpCode.optional()
})

export function httpReason(code){
  if(code===401)return 'HTTP 401，未通过身份验证，请核对订阅授权。'
  if(code===403)return 'HTTP 403，访问被拒绝，无法仅凭状态码确定限制原因。'
  if(code===404||code===410)return 'HTTP '+code+'，订阅资源不存在或已移除，请核对原地址。'
  if(code===429)return 'HTTP 429，请求受限，请暂停重试。'
  if(code>=500)return 'HTTP '+code+'，上游服务异常。'
  if(code>=400)return 'HTTP '+code+'，请求未成功。'
}
