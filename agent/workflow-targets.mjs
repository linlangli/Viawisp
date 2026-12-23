// A missing object, an unresolved object and a verified inventory row are
// different states. Only the first may fall through to unique auto-selection.
const quotes=/[「“"『《]([^」”"』》]+)[」”"』》]/gu
const command=/^(?:请|帮我|麻烦|如果|若|查查|看下|看一下|查一下|帮忙|继续用|根据已有采集记录|给我|先|仅|只读|只|再|接着|顺便|然后|最后|想|一下|预览|重新|继续|将|把|给|为|对|用向导|向导|同名的?|名为|叫做|批量|离线|编辑|调整|操作|配置|设置|修改|选择|编译|检查|查看|看看|核验|校验|验证|查询|诊断|列出|清理|移除|删除|去掉|暂停|停用|启用|恢复|刷新|更新|发布|重发|重命名|改名|\s+)/
const implicit=/^(?:当前|所有|全部|现有|已有|我|默认|唯一|这条|那条|这个|那个|刚才|刚刚|上一个|上一条|同一条?|前面|该|此|之前|继续用|最新|指定)的?$/
const afterSubscription=/^(?:下载|链接|能否|是否|会不会|失效|发生|下不来|可用|正常|打不开|检查|验证|刷新|更新|重发|重新|暂停|恢复|启用|停用|改|重命名|先|只|有问题|如果|失败|成功|里|中|内|上|的(?:策略|分组|名称|名字|网络|下载|节点|来源|机场|链接|状态|自动切换|ai|Proxies|Final)|追加|新增|添加|用|绑定|当前|模板|可|详情|清单|列表|配置|策略|分组|怎么|多久|[吗呢呀?？])/i
const trailingAction=/(?:的)?(?:分组|策略组|自动切换|网络质量|网络异常|家庭网络|节点|下载|刷新|更新|重新发布|重发|暂停|停用|启用|恢复|改名|改个名|重命名|追加|添加|新增|移除|解绑|清理|先验证|验证|改成|改为|配置|能否|是否|还能|[?？])/
const policyOrAction=/(?:的\s*(?:(?:[多几两二三四五六七八九十0-9]+个)?分组|自动切换|ai\b|proxies\b|final\b|策略|网络|家庭网络|节点|延迟|测速|下载|[「“"])|(?:设置|修改|配置|调整)(?=(?:分组|策略))|(?:追加|添加|新增|解绑|移除|清理).*(?:机场|来源)|换个?名|改名|改叫|重命名|改个名|改为|改成|这条|那条|刷新|暂停|停用|启用|恢复)/i

function objectOf(part,names){
  let text=part.trim()
  while(text&&!names.has(text)&&!implicit.test(text)){
    const next=text.replace(command,'').trim()
    if(next===text)break
    text=next
  }
  if(names.has(text))return text
  text=text.replace(/(?:的|这条|那条|这个|那个)+$/,'').trim()
  if(names.has(text))return text
  if(!text||implicit.test(text))return
  return text
}

function subject(clause,names,labels){
  // Destinations of renames and quoted group names belong to other fields.
  if(/^(?:给我|让我|请)?(?:先|只)?看(?:一下)?(?:预览|差异|方案)/.test(clause))return
  const destination=clause.match(/^(?:请|帮我|将|把|先)*(?:(?:新增|添加|导入|追加)?(?:一个|一条)?(?:已有|现有|新的?)?(?:来源|机场).*?(?:到|至|给)|放到|加到|放进|加进)\s*(.+)$/)
  if(destination){
    const suffix=destination[1].trim()
    if(names.has(suffix))return suffix
    const name=suffix.replace(/^(?:订阅[:：]?\s*)|(?:的?订阅)$/g,'').trim()
    const quoted=/^「([^」]+)」$/.exec(name)
    if(quoted)return labels?.get(quoted[1])??quoted[1]
    return objectOf(name,names)
  }
  const rename=clause.search(/(?:的?(?:名字|名称))?改(?:名(?:为|成)?|叫|为|成)|重命名(?:为|成)?/u)
  const hasDestination=rename>0&&!/^(?:请|帮我|先|给我)+$/.test(clause.slice(0,rename))
  let part=(hasDestination?clause.slice(0,rename):clause)
    .replace(/的\s*[「“"『《][^」”"』》]+[」”"』》]\s*(?:策略组|分组|组)/gu,'的分组')
  if(!part)return
  if(names.has(part))return part
  const quoted=[...part.matchAll(quotes)]
  if(quoted.length){
    // A quoted name is an exact label, including punctuation and verbs.
    if(quoted.length!==1||/(?:和|与|还有|、)\s*[「“"『《]|[」”"』》]\s*(?:和|与|、)/.test(part))return null
    const q=quoted[0]
    if(!/(?:来源|机场)\s*$/.test(part.slice(0,q.index)))return labels?.get(q[1])??q[1]
  }
  // Separate setup/verification prefixes from the subscription object.
  part=part.replace(/^(?:完成后|通过后|成功后|结束后|之后)(?=再?(?:验证|检查|刷新|更新|重发))/,'')
  const at=part.indexOf('订阅')
  if(at>=0){
    const before=part.slice(0,at)
    const after=part.slice(at+2).trim()
    const name=objectOf(before,names)
    if(name&&names.has(name+'订阅'))return names.has(name)?null:name+'订阅'
    if(after&&names.has(after))return name?null:after
    if(after&&!afterSubscription.test(after)){
      const suffix=after.replace(/^(?:名为|叫做|叫|名称为|为|[:：])\s*/,'').split(trailingAction)[0].trim()
      if(suffix&&suffix!=='的'&&suffix!=='一下')return name?null:objectOf(suffix,names)
    }
    return name
  }
  if(hasDestination&&!part.includes('分组')&&!part.includes('的'))
    return objectOf(part,names)
  const position=part.search(policyOrAction)
  if(position>0){
    const before=part.slice(0,position)
    if(/(?:验证|检查|失败|成功|下载|别动|重发|发布|不动|不行|刷新|后|的话|就|才|时|正常|升级|新版本|需要|再|则)$/.test(before)&&!names.has(before))return
    if(/^(?:给|为|把)已有(?:来源|机场)/.test(part))return
    return objectOf(before,names)
  }
  if(/(?:分组|模板)$/.test(part)&&/批量|编译|调整|配置|编辑|检查|查看|修改|设置/.test(part))
    return objectOf(part.replace(/(?:分组|模板)$/,''),names)
  if(/^(?:请|帮我|先|把|给|将|再|只)*(?:刷新|更新|重新发布|暂停|停用|启用|恢复|重命名|改名|批量编辑)/.test(part)&&
    !/升级|服务器|服务端|云端|软路由|重启|版本/.test(part))return objectOf(part,names)
  if(/^(?:把|将|帮我把|给|为|只将|想将|配置|编译|批量编辑|更新|验证|检查|诊断)/.test(part)&&
    !/机场|来源|服务端|服务器|云端|分组|模板|网络|下载|情况|检查|核对|结果/.test(part))return objectOf(part,names)
}

// Keep punctuation, action words and negations inside quoted labels out of
// the command grammar. Restore them only for exact inventory comparison.
export function maskLabels(request){
  const labels=new Map()
  const text=request.replace(quotes,(_,name)=>{
    if(/^(?:自动切换|ai|proxies|final)$/i.test(name))return '「'+name+'」'
    const key='#'+labels.size
    labels.set(key,name)
    return '「'+key+'」'
  })
  return {text,labels}
}

export function targets(text,excluded,env,labels,repair){
  const rows=env.subscriptions??[]
  const names=new Set(rows.map(r=>r.name).filter(Boolean))
  const found=new Set()
  // Parse both sides of a connector. Dropping the prefix here could
  // accidentally apply a change to the verification target instead.
  const clauses=text.split(/，|(?:完成后|通过后|成功后|结束后|之后|同时|并且|并|再)(?=再?(?:验证|检查|刷新|更新|重发|恢复|暂停))/)
  for(const clause of clauses){
    const name=subject(clause,names,labels)
    if(name===null)return null
    if(name)found.add(name)
  }
  if(found.size>1)return null
  const [name]=found
  excluded=excluded.replace(/(?:其他|其它|别的)订阅/g,'').replace(quotes,(q,value)=>labels?.get(value)??q)
  if(rows.some(r=>r.name&&excluded.includes(r.name)&&(!name||r.name===name)))return null
  if(!name)return {}
  if(!names.has(name)){
    // The second parsing pass is for issuing a mandatory numbered question
    // only. Compound/ambiguous names cannot be collapsed onto one choice.
    if(!repair||!names.size||name.length>80||/(?:和|与|及|、|还有|或者|那条|这条|上一条|刚才|刚刚)/.test(name))return null
    repair.unmatched=true
    return {}
  }
  const matches=rows.filter(r=>r.name===name)
  if(matches.length>1)return {subscription_name:name}
  return /^[a-zA-Z0-9_-]{1,64}$/.test(matches[0]?.id??'')?{id:matches[0].id}:null
}
