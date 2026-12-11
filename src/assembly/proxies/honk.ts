// Honk Native API 后端的代理「组装逻辑」:拉取 /api/v1/groups、/api/v1/nodes、/api/v1/providers,
// 映射组选、订阅流量(ProviderTrafficOverview)与 /api/v1/probes(支持 timeout_ms)测速。
import {
  fetchHonkAllNodes,
  fetchHonkAllProviders,
  fetchHonkGroupDetail,
  fetchHonkGroups,
  fetchHonkGroupsFull,
  refreshHonkProvider,
  runHonkProbe,
  selectHonkGroupMember,
  type RawHonkGroupDetail,
  type RawHonkHealthSample,
  type RawHonkNode,
  type RawHonkOperationStatus,
} from '@/api/honk/client'
import { disconnectByIdAPI } from '@/assembly/connections'
import { NOT_CONNECTED, PROXY_TYPE } from '@/constant'
import { getConnectionChains } from '@/helper'
import { showNotification } from '@/helper/notification'
import { i18n } from '@/i18n'
import { activeConnections } from '@/store/connections'
import { automaticDisconnection, iconReflectList, speedtestTimeout } from '@/store/settings'
import type { Proxy, ProxyProvider, SubscriptionInfo } from '@/types'
import pLimit from 'p-limit'
import { honkNameById } from './honkCatalog'
import { proxyGroupList, proxyMap, proxyProviederList } from './index'

const MAX_HONK_PROBE_TIMEOUT_MS = 30_000

const groupIdByName = new Map<string, string>()
const nodeIdByName = new Map<string, string>()
const providerIdByName = new Map<string, string>()
const providerKindByName = new Map<string, string>()
const memberIdByGroup = new Map<string, Map<string, string>>()

let fetchVersion = 0

export const resetHonkProxies = () => {
  groupIdByName.clear()
  nodeIdByName.clear()
  providerIdByName.clear()
  providerKindByName.clear()
  memberIdByGroup.clear()
  honkNameById.clear()
}

const sampleObservedMs = (sample?: RawHonkHealthSample): number => {
  if (!sample?.observed_at) return -Infinity
  const ts = Date.parse(sample.observed_at)
  return Number.isFinite(ts) ? ts : -Infinity
}

const isNewerSample = (
  candidate?: RawHonkHealthSample,
  current?: RawHonkHealthSample,
): candidate is RawHonkHealthSample => {
  if (!candidate) return false
  if (!current) return true
  return sampleObservedMs(candidate) >= sampleObservedMs(current)
}

const pickNewestSample = (samples: RawHonkHealthSample[]): RawHonkHealthSample | undefined => {
  let best: RawHonkHealthSample | undefined
  for (const sample of samples) {
    if (isNewerSample(sample, best)) {
      best = sample
    }
  }
  return best
}

const pickHealthSample = (samples?: RawHonkHealthSample[]): RawHonkHealthSample | undefined => {
  const usable = samples?.filter((s) => s.state !== 'unknown')
  if (!usable?.length) return undefined
  const dataTcp = usable.filter((s) => s.purpose === 'data' && s.transport === 'tcp')
  if (dataTcp.length) return pickNewestSample(dataTcp)
  const data = usable.filter((s) => s.purpose === 'data')
  if (data.length) return pickNewestSample(data)
  return pickNewestSample(usable)
}

const applyProbeOperationResults = (op?: RawHonkOperationStatus) => {
  const rows = (op?.data ?? op)?.result?.results
  if (!rows?.length) return
  const byLeaf = new Map<string, RawHonkHealthSample[]>()
  for (const row of rows) {
    const leafId = row.resolved_leaf_node_id || row.member_id
    if (!leafId) continue
    const leafName = honkNameById.get(leafId)
    if (!leafName) continue
    const list = byLeaf.get(leafName) ?? []
    list.push(row)
    byLeaf.set(leafName, list)
  }
  if (!byLeaf.size) return
  const next = { ...proxyMap.value }
  let changed = false
  for (const [leafName, samples] of byLeaf) {
    const target = next[leafName]
    if (!target || target.all?.length) continue
    const sample = pickHealthSample(samples)
    if (!sample) continue
    next[leafName] = { ...target, history: healthToHistory(sample) }
    changed = true
  }
  if (changed) {
    proxyMap.value = next
  }
}

const healthToHistory = (sample?: RawHonkHealthSample): Proxy['history'] => {
  if (!sample) return []
  const delay =
    sample.state === 'healthy' && sample.latency_ms != null
      ? Math.max(1, Math.round(sample.latency_ms))
      : NOT_CONNECTED
  return [
    {
      time: sample.observed_at || new Date().toISOString(),
      delay,
    },
  ]
}

const mapPolicyType = (kind?: string, native?: string): string => {
  const val = (native || kind || '').toLowerCase()
  switch (val) {
    case 'selector':
    case 'manual':
      return PROXY_TYPE.Selector
    case 'urltest':
    case 'min_avg':
    case 'min_moving_avg':
    case 'min':
      return PROXY_TYPE.URLTest
    case 'fallback':
      return PROXY_TYPE.Fallback
    case 'load_balance':
    case 'loadbalance':
    case 'random':
      return PROXY_TYPE.LoadBalance
    default:
      return native || kind || PROXY_TYPE.Selector
  }
}

const nodeToProxy = (node: RawHonkNode, providerName?: string): Proxy => {
  const sample = pickHealthSample(node.health)
  return {
    name: node.name,
    type: node.protocol,
    now: '',
    history: healthToHistory(sample),
    extra: {},
    icon: '',
    'provider-name': providerName || node.subscription_tag || undefined,
  }
}

const parseProviderTraffic = (
  traffic?: {
    upload_bytes?: string | null
    download_bytes?: string | null
    total_bytes?: string | null
  } | null,
  expiresAt?: string | null,
): SubscriptionInfo | undefined => {
  const upload = traffic?.upload_bytes != null ? Number(traffic.upload_bytes) : undefined
  const download = traffic?.download_bytes != null ? Number(traffic.download_bytes) : undefined
  const total = traffic?.total_bytes != null ? Number(traffic.total_bytes) : undefined
  const expireMs = expiresAt ? Date.parse(expiresAt) : NaN
  const expire = Number.isFinite(expireMs) ? Math.floor(expireMs / 1000) : undefined

  if (upload == null && download == null && total == null && expire == null) {
    return undefined
  }

  return {
    Upload: upload,
    Download: download,
    Total: total,
    Expire: expire,
  }
}

const loadAllGroupDetails = async (): Promise<RawHonkGroupDetail[]> => {
  try {
    const full = await fetchHonkGroupsFull()
    if (Array.isArray(full) && full.every((g) => Array.isArray(g.members))) {
      return full
    }
  } catch {
    // 兼容不支持 ?detail=full 的旧版 honk 服务端,限制并发避免打满 HTTP/1.1 槽位。
  }
  const summaries = await fetchHonkGroups()
  const limit = pLimit(3)
  return Promise.all(summaries.map((s) => limit(() => fetchHonkGroupDetail(s.id))))
}

export const fetchProxies = async () => {
  const currentVersion = ++fetchVersion
  const [details, nodes, rawProviders] = await Promise.all([
    loadAllGroupDetails(),
    fetchHonkAllNodes().catch(() => [] as RawHonkNode[]),
    fetchHonkAllProviders().catch(() => []),
  ])

  if (currentVersion !== fetchVersion) return

  resetHonkProxies()

  const providerNameById = new Map<string, string>()
  for (const p of rawProviders) {
    providerNameById.set(p.id, p.name)
    providerIdByName.set(p.name, p.id)
    providerKindByName.set(p.name, p.kind)
  }

  const nextProxyMap: Record<string, Proxy> = {}
  const latestSampleByName = new Map<string, RawHonkHealthSample>()
  const nodesByProviderId = new Map<string, Proxy[]>()

  for (const node of nodes) {
    honkNameById.set(node.id, node.name)
    nodeIdByName.set(node.name, node.id)
    const resolvedProviderId =
      node.provider_id ??
      (node.subscription_tag ? providerIdByName.get(node.subscription_tag) : undefined)
    const providerName = resolvedProviderId
      ? (providerNameById.get(resolvedProviderId) ?? node.subscription_tag ?? undefined)
      : (node.subscription_tag ?? undefined)
    const sample = pickHealthSample(node.health)
    if (sample) {
      latestSampleByName.set(node.name, sample)
    }
    const proxy = nodeToProxy(node, providerName)
    nextProxyMap[node.name] = proxy

    if (resolvedProviderId) {
      const list = nodesByProviderId.get(resolvedProviderId) ?? []
      list.push(proxy)
      nodesByProviderId.set(resolvedProviderId, list)
    }
  }

  const nextGroupList: string[] = []
  for (const detail of details) {
    honkNameById.set(detail.id, detail.name)
    groupIdByName.set(detail.name, detail.id)

    const membersMap = new Map<string, string>()
    const memberNames: string[] = []
    const memberNameById = new Map<string, string>()
    for (const member of detail.members ?? []) {
      membersMap.set(member.name, member.id)
      memberNameById.set(member.id, member.name)
      honkNameById.set(member.id, member.name)
      memberNames.push(member.name)

      if (member.kind === 'node' && !nextProxyMap[member.name]) {
        const sample = pickHealthSample(
          detail.runtime?.health?.filter(
            (h) => h.member_id === member.id || h.resolved_leaf_node_id === member.id,
          ),
        )
        if (sample) {
          latestSampleByName.set(member.name, sample)
        }
        nextProxyMap[member.name] = {
          name: member.name,
          type: 'node',
          now: '',
          history: healthToHistory(sample),
          extra: {},
          icon: '',
        }
      }
    }
    memberIdByGroup.set(detail.name, membersMap)

    const selectedId =
      detail.runtime?.selection?.tcp?.member_id || detail.runtime?.selection?.udp?.member_id || ''
    const now = selectedId ? (memberNameById.get(selectedId) ?? '') : ''

    nextProxyMap[detail.name] = {
      name: detail.name,
      type: mapPolicyType(detail.policy?.kind, detail.policy?.native),
      now,
      all: memberNames,
      selectable: detail.capabilities?.can_select !== false,
      testUrl: detail.config?.check_url || undefined,
      history: [],
      extra: {},
      icon: detail.icon || '',
    }

    if (memberNames.length > 0) {
      nextGroupList.push(detail.name)
    }
  }

  // 把各组 runtime.health（含嵌套子组解析出的 resolved_leaf_node_id）最新延迟回填到叶子节点
  for (const detail of details) {
    const byLeaf = new Map<string, RawHonkHealthSample[]>()
    for (const h of detail.runtime?.health ?? []) {
      const leafId = h.resolved_leaf_node_id || h.member_id
      if (!leafId) continue
      const leafName = honkNameById.get(leafId)
      if (!leafName) continue
      const list = byLeaf.get(leafName) ?? []
      list.push(h)
      byLeaf.set(leafName, list)
    }
    for (const [leafName, samples] of byLeaf) {
      const node = nextProxyMap[leafName]
      if (!node || node.all?.length) continue
      const sample = pickHealthSample(samples)
      if (isNewerSample(sample, latestSampleByName.get(leafName))) {
        latestSampleByName.set(leafName, sample)
        node.history = healthToHistory(sample)
      }
    }
  }

  for (const iconReflect of iconReflectList.value) {
    if (nextProxyMap[iconReflect.name]) {
      nextProxyMap[iconReflect.name].icon = iconReflect.icon
    }
  }

  const providers: ProxyProvider[] = rawProviders
    .filter((p) => p.kind === 'subscription' || (nodesByProviderId.get(p.id)?.length ?? 0) > 0)
    .map((p) => ({
      name: p.name,
      proxies: nodesByProviderId.get(p.id) ?? [],
      testUrl: '',
      updatedAt: p.updated_at || '',
      vehicleType: p.kind === 'subscription' ? 'HTTP' : 'Inline',
      subscriptionInfo: parseProviderTraffic(p.traffic, p.expires_at),
    }))

  proxyMap.value = nextProxyMap
  proxyGroupList.value = nextGroupList
  proxyProviederList.value = providers
}

export const handlerProxySelect = async (proxyGroupName: string, proxyName: string) => {
  const groupId = groupIdByName.get(proxyGroupName)
  const memberId =
    memberIdByGroup.get(proxyGroupName)?.get(proxyName) ?? nodeIdByName.get(proxyName)
  if (!groupId || !memberId) {
    throw new Error(`Unknown honk group or member: ${proxyGroupName} / ${proxyName}`)
  }

  const groupEntry = proxyMap.value[proxyGroupName]
  const previousNow = groupEntry?.now
  if (groupEntry) {
    groupEntry.now = proxyName
  }

  try {
    await selectHonkGroupMember(groupId, memberId)
  } catch (error) {
    if (groupEntry && previousNow !== undefined) {
      groupEntry.now = previousNow
    }
    throw error
  }

  if (automaticDisconnection.value) {
    const limit = pLimit(2)
    const toClose = activeConnections.value.filter((c) =>
      getConnectionChains(c).includes(proxyGroupName),
    )
    void Promise.allSettled(
      toClose.map((c) =>
        limit(async () => {
          await disconnectByIdAPI(c.id)
        }),
      ),
    )
  }
}

const clampedTimeoutMs = (timeout?: number) =>
  Math.min(MAX_HONK_PROBE_TIMEOUT_MS, Math.max(100, timeout ?? speedtestTimeout.value))

export const proxyLatencyTest = async (
  proxyName: string,
  _url?: string,
  timeout = speedtestTimeout.value,
  groupName?: string,
) => {
  const groupId = groupName ? groupIdByName.get(groupName) : undefined
  const memberId = groupName ? memberIdByGroup.get(groupName)?.get(proxyName) : undefined
  const nodeId = nodeIdByName.get(proxyName) ?? memberId

  try {
    let op: RawHonkOperationStatus | undefined
    if (groupId && memberId) {
      op = await runHonkProbe({
        target: { type: 'group', group_id: groupId },
        members: [memberId],
        kind: 'http',
        transport: ['tcp'],
        ip_version: 'any',
        warmth: 'cold',
        timeout_ms: clampedTimeoutMs(timeout),
      })
    } else if (nodeId) {
      op = await runHonkProbe({
        target: { type: 'node', node_id: nodeId },
        kind: 'http',
        transport: ['tcp'],
        ip_version: 'any',
        warmth: 'cold',
        timeout_ms: clampedTimeoutMs(timeout),
      })
    } else if (groupIdByName.has(proxyName)) {
      op = await runHonkProbe({
        target: { type: 'group', group_id: groupIdByName.get(proxyName)! },
        kind: 'http',
        transport: ['tcp'],
        ip_version: 'any',
        warmth: 'cold',
        timeout_ms: clampedTimeoutMs(timeout),
      })
    }
    applyProbeOperationResults(op)
  } catch {
    showNotification({
      content: 'testFailedTip',
      params: { name: proxyName },
      type: 'alert-error',
    })
  } finally {
    await fetchProxies()
  }
}

export const proxyGroupLatencyTest = async (proxyGroupName: string, skipRefresh = false) => {
  const groupId = groupIdByName.get(proxyGroupName)
  if (!groupId) return

  const op = await runHonkProbe({
    target: { type: 'group', group_id: groupId },
    members: 'direct',
    kind: 'http',
    transport: ['tcp'],
    ip_version: 'any',
    warmth: 'cold',
    timeout_ms: clampedTimeoutMs(Math.max(5000, speedtestTimeout.value)),
  })
  applyProbeOperationResults(op)
  if (!skipRefresh) {
    await fetchProxies()
  }
}

export const allProxiesLatencyTest = async () => {
  const limit = pLimit(2)
  await Promise.allSettled(
    proxyGroupList.value.map((groupName) => limit(() => proxyGroupLatencyTest(groupName, true))),
  )
  await fetchProxies()
  showNotification({
    content: 'testFinishedResultTip',
    params: {
      name: i18n.global.t('all'),
      total: String(proxyGroupList.value.length),
      success: String(proxyGroupList.value.length),
      failed: '0',
    },
    type: 'alert-success',
    timeout: 3000,
  })
}

export const updateHonkProxyProvider = async (name: string) => {
  const id = providerIdByName.get(name)
  if (!id || id === 'inline' || providerKindByName.get(name) !== 'subscription') return
  await refreshHonkProvider(id)
}

export const healthCheckHonkProxyProvider = async (name: string) => {
  const provider = proxyProviederList.value.find((p) => p.name === name)
  if (!provider) return
  const limit = pLimit(2)
  await Promise.allSettled(
    provider.proxies.map((proxy) =>
      limit(async () => {
        const nodeId = nodeIdByName.get(proxy.name)
        if (!nodeId) return
        await runHonkProbe({
          target: { type: 'node', node_id: nodeId },
          kind: 'http',
          transport: ['tcp'],
          ip_version: 'any',
          warmth: 'cold',
          timeout_ms: clampedTimeoutMs(speedtestTimeout.value),
        })
      }),
    ),
  )
}
