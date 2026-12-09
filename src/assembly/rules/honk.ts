// Honk Native API 后端的 rules 组装:拉取 /api/v1/rules 映射为 Rule 列表。
import { fetchHonkRules } from '@/api/honk/client'
import { ruleProviderList, rules } from './index'

export const fetchRules = async () => {
  const data = await fetchHonkRules()
  rules.value = (data.rules ?? []).map((rule) => ({
    type: rule.kind === 'fallback' ? 'Fallback' : rule.must ? 'Rule (must)' : 'Rule',
    payload: rule.expression,
    proxy: rule.outbound,
    size: 0,
    uuid: rule.rule_id,
    index: rule.index,
  }))
  ruleProviderList.value = []
}
