// Honk Native API 后端的连接组装:订阅 /api/v1/connections/stream SSE 快照,
// 消费服务端补齐的 process_path 与单连接实时速率(首拍缺失时按前后帧字节差兜底),
// 产出统一的 ConnectionsSnapshot。
import {
  closeAllHonkConnections,
  closeHonkConnection,
  subscribeHonkSse,
  type RawHonkConnectionList,
} from '@/api/honk/client'
import { resolveHonkName } from '@/assembly/proxies/honkCatalog'
import { activeConnections } from '@/store/connections'
import type { Connection, HonkConnectionRawMessage } from '@/types'
import { shallowRef, type Ref } from 'vue'
import {
  createGetConnectionDisplayValue,
  createGetConnectionVisibleSearchValues,
  type ConnectionAccessor,
  type ConnectionsSnapshot,
} from './accessor'

type HonkConnectionItem = HonkConnectionRawMessage & {
  _network: 'tcp' | 'udp'
}

export const disconnectByIdAPI = async (id: string) => {
  activeConnections.value = activeConnections.value.filter((c) => c.id !== id)
  return closeHonkConnection(id)
}

export const disconnectAllAPI = closeAllHonkConnections

export const fetchConnectionsAPI = (): {
  data: Ref<ConnectionsSnapshot | undefined>
  close: () => void
} => {
  const data = shallowRef<ConnectionsSnapshot>()
  let previousMap = new Map<string, Connection>()
  let lastSnapshotAt = Date.now()

  const sub = subscribeHonkSse('/api/v1/connections/stream?detail=full&interval_ms=1000', (evt) => {
    if (evt.event !== 'connections.snapshot') return
    try {
      const raw = JSON.parse(evt.data) as RawHonkConnectionList
      const now = Date.now()
      const elapsedSec = Math.max(0.2, (now - lastSnapshotAt) / 1000)
      lastSnapshotAt = now

      const currentMap = new Map<string, Connection>()
      const items: HonkConnectionItem[] = [
        ...(raw.tcp ?? []).map((item) => ({ ...item, _network: 'tcp' as const })),
        ...(raw.udp ?? []).map((item) => ({ ...item, _network: 'udp' as const })),
      ]

      const active = items.map((item) => {
        const pre = previousMap.get(item.id)
        const hasServerRate =
          item.download_bytes_per_second != null && item.upload_bytes_per_second != null

        let downloadSpeed = 0
        let uploadSpeed = 0
        if (hasServerRate) {
          downloadSpeed = Number(item.download_bytes_per_second) || 0
          uploadSpeed = Number(item.upload_bytes_per_second) || 0
        } else if (pre) {
          const preHonk = asHonk(pre)
          downloadSpeed = Math.max(
            0,
            Math.round(
              (Number(item.download_bytes ?? 0) - Number(preHonk.download_bytes ?? 0)) / elapsedSec,
            ),
          )
          uploadSpeed = Math.max(
            0,
            Math.round(
              (Number(item.upload_bytes ?? 0) - Number(preHonk.upload_bytes ?? 0)) / elapsedSec,
            ),
          )
        }

        const connection = Object.assign(item, {
          downloadSpeed,
          uploadSpeed,
        }) as Connection

        previousMap.delete(connection.id)
        currentMap.set(connection.id, connection)
        return connection
      })

      const closed = Array.from(previousMap.values())
      previousMap = currentMap

      data.value = { active, closed }
    } catch {
      // skip malformed SSE payload
    }
  })

  return {
    data,
    close: sub.close,
  }
}

const splitHostPort = (value: string): [string, string] => {
  if (!value) return ['', '']
  const idx = value.lastIndexOf(':')
  if (idx === -1) return [value, '']

  let host = value.slice(0, idx)
  const port = value.slice(idx + 1)
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  return [host, port]
}

const asHonk = (connection: Connection) => connection as unknown as HonkConnectionItem

const getNetwork = (c: HonkConnectionItem) => {
  const [, destinationPort] = splitHostPort(c.dst ?? '')
  if ((destinationPort === '443' || c.domain) && c._network === 'udp') {
    return 'quic'
  }
  return c._network
}

const getHostname = (c: HonkConnectionItem) => c.domain || splitHostPort(c.dst ?? '')[0]

export const connectionAccessor: ConnectionAccessor = {
  // honk native chain 为 [topGroupId, ..., leafNodeId],反转成与 clash 一致的 leaf-first 顺序,
  // 供 accessor.ts 按用户选定的 proxyChainDirection 统一翻转展示。
  chains: (connection) => {
    const c = asHonk(connection)
    if (c.chain?.length) {
      return [...c.chain].map(resolveHonkName).reverse()
    }
    return c.outbound ? [c.outbound] : []
  },
  download: (connection) => Number(asHonk(connection).download_bytes ?? 0),
  upload: (connection) => Number(asHonk(connection).upload_bytes ?? 0),
  start: (connection) => asHonk(connection).started_at ?? '',
  rule: (connection) => {
    const c = asHonk(connection)
    return c.rule_expression || c.rule_id || ''
  },
  rulePayload: () => '',
  sourceIP: (connection) => splitHostPort(asHonk(connection).src ?? '')[0],
  sourcePort: (connection) => splitHostPort(asHonk(connection).src ?? '')[1],
  network: (connection) => getNetwork(asHonk(connection)),
  networkType: (connection) => {
    const c = asHonk(connection)
    return `${c.observed_by} | ${getNetwork(c)}`
  },
  hostname: (connection) => getHostname(asHonk(connection)),
  host: (connection) => {
    const c = asHonk(connection)
    const [, destinationPort] = splitHostPort(c.dst ?? '')
    const host = getHostname(c)
    if (!host) return '-'
    if (host.includes(':')) {
      return destinationPort ? `[${host}]:${destinationPort}` : `[${host}]`
    }
    return destinationPort ? `${host}:${destinationPort}` : host
  },
  process: (connection) => {
    const c = asHonk(connection)
    return c.pname || c.process_path?.replace(/^.*[/\\](.*)$/, '$1') || '-'
  },
  destination: (connection) => {
    const c = asHonk(connection)
    return splitHostPort(c.dst ?? '')[0] || c.domain || ''
  },
  inboundUser: (connection) => asHonk(connection).ingress || '-',
  sniffHost: (connection) => asHonk(connection).domain || '',
  remoteAddress: (connection) => asHonk(connection).dst || '',
  protocol: () => '',
  outboundType: () => '',
  fromOutbound: () => '',
  smartBlock: () => undefined,
}

export const getConnectionDisplayValue = createGetConnectionDisplayValue(connectionAccessor)

export const getConnectionVisibleSearchValues =
  createGetConnectionVisibleSearchValues(connectionAccessor)
