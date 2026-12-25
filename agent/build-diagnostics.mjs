import {readFileSync} from 'node:fs'

// Only codes and bounded ordinals cross the wire. Never display remote
// descriptions, command suggestions, exception strings or provider names.
const catalog=JSON.parse(readFileSync(new URL('../server/build_diagnostics.json',import.meta.url)))
const known=value=>typeof value==='string'&&Object.hasOwn(catalog,value)
const timestamp=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
const identifier=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(value)
const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=10000000
export function sourceStats(row){
  const result={}
  for(const k of ['received','malformed','candidates','excluded','duplicates','unique','isolated','tested','unreachable','filtered','passed'])
    if(count(row?.[k]))result[k]=row[k]
  if(['online','cache','missing'].includes(row?.state))result.state=row.state
  if(known(row?.fetch_error)&&catalog[row.fetch_error][0]==='source')result.fetch_error=row.fetch_error
  const issues={}
  for(const k of ['kernel_protocol','kernel_parameter','kernel_config'])
    if(count(row?.isolation_reasons?.[k]))issues[k]=row.isolation_reasons[k]
  if(Object.keys(issues).length)result.isolation_reasons=issues
  return result
}

export function buildFailure(value){
  const error=known(value?.error)?value.error:'build_failed'
  const detail=value?.diagnostic
  const code=error==='build_failed'&&known(detail?.code)?detail.code:error
  const [stage,title,advice]=catalog[code]
  const index=detail?.source_index
  const indexed=(['source','candidates'].includes(stage)||code.startsWith('source_'))&&code===detail?.code&&Number.isSafeInteger(index)&&index>=1&&index<=10000
  const message=(indexed?'构建时的第 '+index+' 个来源，':'')+title
  return {error,diagnostic:{stage,code,message,advice,...(indexed&&{source_index:index})},
    ...(Array.isArray(value?.source_report)&&{source_report:value.source_report.slice(0,10000).map(sourceStats)}),
    ...(timestamp(value?.created)&&{created:value.created})}
}

export function failedPublication(row){
  if(row.receipt){
    return {state:'failed',receipt:row.receipt,can_undo:row.can_undo===true,
      ...(row.action==='source.add'&&row.admission==='not_activated'&&identifier(row.source_id)&&identifier(row.subscription)&&
        {admission:'not_activated',source_id:row.source_id,subscription:row.subscription}),
      ...(identifier(row.job)&&{job:row.job}),
      ...(typeof row.action==='string'&&/^[a-z_.]{1,48}$/.test(row.action)&&{action:row.action}),
      ...buildFailure(row)}
  }
  const result=buildFailure(row.result)
  return {state:'failed',result,diagnostic:result.diagnostic,
    ...(identifier(row.id)&&{id:row.id}),...(timestamp(row.created)&&{created:row.created}),
    ...(['create','refresh','preview','source_add'].includes(row.kind)&&{kind:row.kind})}
}
