// Canonicalize commands, never the names used to resolve an inventory target.
const vocabulary=[
  [/升(?:一下|个)级/g,'升级'],
  [/(?:更新|升级)(?:一下)?云端/g,'升级云端'],
  [/(?:别管|不用管|先放着|暂时放着|不管(?=$|[，。；])|先不管|先放一边)/g,'保持不变'],
  [/(?:加个|加一个|加上|加一条)(?=(?:已有的?|新的?)?(?:机场|来源))/g,'追加'],
  [/(?:看看|查查|看下|查一下|看一下)(?=[^，。；]{0,28}(?:下载|订阅链接|订阅能不能用))/g,'检查'],
  [/(?:还能不能|能不能|是否能|能否)下载/g,'下载'],
  [/订阅(?:链接失效|无法打开)/g,'订阅下载失败'],
  [/订阅(?:链接|能不能用)/g,'订阅下载'],
  [/(?:下不来|打不开|下载不通|下载不了|无法下载|链接失效)/g,'下载失败'],
  [/(?:没问题|没有问题|无异常)(?:的话)?(?=(?:就|再|才|则|时|，|请|帮我)*(?:刷新|更新|重发|重新发布))/g,'成功'],
  [/(?:有问题|不行|不正常|有异常)(?:的话)?(?=(?:就|再|才|则|时|，|请|帮我)*(?:刷新|更新|重发|重新发布))/g,'失败'],
  [/(?:失败|不通过)(?:的话)?(?:就|再|才|则|时|，|请|帮我)*更新(?![^，。]{0,12}(?:服务|云端|路由))/g,'失败才刷新'],
  [/发版/g,'发布'],
  [/(ai\s*(?:组|分组)?\s*)([\p{L}、]{2,60})以外的?不要(?=$|[，。；])/giu,'$1只保留$2']
]
export function normalizeRequest(request,subscriptions=[]){
  const names=[...new Set(subscriptions.map(r=>r.name).filter(n=>n&&request.includes(n)))]
    .sort((a,b)=>b.length-a.length).map(n=>n.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))
  const protectedText=new RegExp(['「[^」]*」','“[^”]*”','"[^"]*"',...names].join('|'),'gu')
  const normalize=s=>vocabulary.reduce((v,[re,word])=>v.replace(re,word),s)
  let text='',offset=0
  for(const match of request.matchAll(protectedText)){
    text+=normalize(request.slice(offset,match.index))+match[0]
    offset=match.index+match[0].length
  }
  return text+normalize(request.slice(offset))
}

const countries=new Map(Object.entries({
  日本:'JP',新加坡:'SG',美国:'US',香港:'HK',中国香港:'HK',台湾:'TW',中国台湾:'TW',韩国:'KR',
  英国:'GB',德国:'DE',法国:'FR',加拿大:'CA',澳大利亚:'AU',澳洲:'AU',马来西亚:'MY',泰国:'TH',印度:'IN'
}))
export function regionList(value){
  if(typeof value!=='string'||value.length>300)return
  const parts=value.trim().split(/\s*(?:和|与|及|、|，|,|\s+)\s*/u)
  const codes=parts.map(p=>countries.get(p)??(/^[a-z]{2}$/i.test(p)?p.toUpperCase():undefined))
  if(codes.length<=64&&codes.every(Boolean))return [...new Set(codes)]
}

export function regionRequest(text){
  const m=/^(.*?)的\s*[「“"]?ai[」”"]?\s*(?:组|分组)?\s*(?:只(?:保留|允许|用)|仅(?:保留|允许)|允许地区(?:改为|设为))\s*(.+)$/i.exec(text)
  if(!m)return
  const target=m[1]
  const regions=regionList(m[2])
  return regions?{target,group:'Ai',preset:'privacy',regions,region_only:true}:
    {reason:'unclear_regions',message:'无法完整识别 AI 地区列表。请只提供地区名或两位地区代码，未生成变更计划。'}
}
