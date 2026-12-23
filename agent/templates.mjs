import {readFileSync} from 'node:fs'
import {z} from 'zod'

const presets=JSON.parse(readFileSync(new URL('../server/presets.json',import.meta.url)))
const {scenes}=JSON.parse(readFileSync(new URL('../router/catalog.json',import.meta.url)))
export const templates=Object.entries(presets).map(([preset,item])=>{
  const scene=scenes.find(s=>s.id===item.scene)
  if(!scene?.source)throw Error('Unbound policy template')
  return {preset,...item,execution:scene.execution,source:scene.source,type:scene.group_type,
    required:scene.requires,optional:scene.optional}
})
const name=z.string().trim().min(1).max(80).regex(/^[^,\x00-\x1f\x7f]+$/).refine(v=>!v.includes('://'))
export const templateGroups=z.array(z.strictObject({
  name,preset:z.enum(Object.keys(presets)),create:z.boolean().optional().describe('仅新增分组时显式为 true'),
  allowed_regions:z.array(z.string().regex(/^[A-Z]{2}$/)).min(1).max(64).optional()
    .describe('仅 privacy，作用于此策略全部 AI 来源分组。地区集合不区分顺序。'),
  include:z.array(name).max(64).optional().describe('仅在明确修改引用时提供。填写分组名、DIRECT 或 REJECT，不能用模板标题代替组名。省略保留现有引用。'),
  domains:z.array(name).max(128).optional()
})).min(1).max(32)

export const templateErrors={
  explicit_groups_required:'此策略沿用隐式分组。先检查当前配置，不能自动替换整套分组。',
  unknown_group:'请核对分组名称。只有在明确需要新增分组时才传 create=true。',
  unknown_group_reference:'include 中的分组不存在，请核对分组名称。',
  group_cycle:'分组存在循环引用，请检查 include 引用链。',
  group_exists:'目标组已存在，请核对修改范围或更换新组名称。',
  duplicate_group:'同一分组只能声明一次。',
  custom_group_conflict:'该组包含自定义策略或成员限制，模板不能直接覆盖。',
  missing_capability:'服务端缺少模板必需的能力，请核对模板与服务版本。',
  validation_core_required:'服务端无法执行 Mihomo 配置检查，未保存配置。',
  regions_require_ai:'仅 AI 优选模板支持 allowed_regions。',
  conflicting_ai_regions:'同一策略中的 AI 来源分组需使用相同的允许地区。',
  invalid_policy:'分组配置未通过检查，请核对分组、规则及关联监控。',
  unchanged:'与当前配置一致，无需重新发布。'
}
