// Honk Native API 后端的日志订阅:连接 /api/v1/logs SSE 流并映射结构化字段为 Log。
import {
  fetchHonkRuntimeSettings,
  patchHonkRuntimeSettings,
  subscribeHonkSse,
  type RawHonkLogRecord,
} from '@/api/honk/client'
import { configs } from '@/assembly/config'
import { currentRouteName } from '@/assembly/route'
import { LOG_LEVEL, ROUTE_NAME } from '@/constant'
import type { Log } from '@/types'
import { watch } from 'vue'
import type { LogsSubscription } from './types'

const LEVEL_RANK: Record<string, number> = {
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
}

const toHonkLevelParam = (level?: string): string => {
  switch (level?.toLowerCase()) {
    case 'trace':
      return 'trace'
    case 'debug':
      return 'debug'
    case 'warning':
    case 'warn':
      return 'warn'
    case 'error':
      return 'error'
    default:
      return 'info'
  }
}

const fromHonkLogLevel = (level?: string): LOG_LEVEL => {
  switch (level?.toLowerCase()) {
    case 'trace':
      return LOG_LEVEL.Trace
    case 'debug':
      return LOG_LEVEL.Debug
    case 'warn':
    case 'warning':
      return LOG_LEVEL.Warning
    case 'error':
      return LOG_LEVEL.Error
    default:
      return LOG_LEVEL.Info
  }
}

const formatPayload = (record: RawHonkLogRecord): string => {
  const target = record.target ? `[${record.target}] ` : ''
  const fields =
    record.fields && Object.keys(record.fields).length > 0
      ? ' ' +
        Object.entries(record.fields)
          .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join(' ')
      : ''
  return `${target}${record.message ?? ''}${fields}`
}

const WITHHELD_PREFIX = '[message withheld:'

const syncServerLogLevel = async (level: string) => {
  let current = configs.value?.['log-level']
  if (!current) {
    const settings = await fetchHonkRuntimeSettings().catch(() => null)
    current = settings?.log?.level ?? ''
  }
  const serverLevel = current ? toHonkLevelParam(current) : ''
  if (!serverLevel || (LEVEL_RANK[level] ?? 3) > (LEVEL_RANK[serverLevel] ?? 0)) {
    const updated = await patchHonkRuntimeSettings({ log: { level } }).catch(() => null)
    if (updated?.log?.level && configs.value) {
      configs.value['log-level'] =
        updated.log.level === 'warn' ? LOG_LEVEL.Warning : updated.log.level
    }
  }
}

export const subscribeLogs = (
  params: Record<string, string>,
  onBatch: (batch: Log[]) => void,
): LogsSubscription => {
  const level = toHonkLevelParam(params.level)
  let sse: { close: () => void } | null = null
  let disposed = false
  let syncedLevel = false

  const closeSse = () => {
    sse?.close()
    sse = null
  }

  const openSse = () => {
    if (disposed || sse) return
    if (!syncedLevel) {
      syncedLevel = true
      void syncServerLogLevel(level)
    }
    sse = subscribeHonkSse(`/api/v1/logs?level=${encodeURIComponent(level)}`, (evt) => {
      if (evt.event !== 'log') return
      try {
        const record = JSON.parse(evt.data) as RawHonkLogRecord
        if (record.message?.startsWith(WITHHELD_PREFIX)) return
        onBatch([
          {
            type: fromHonkLogLevel(record.level),
            payload: formatPayload(record),
          },
        ])
      } catch {
        // skip malformed log event
      }
    })
  }

  // HTTP/1.1 浏览器同源仅 6 槽位:仅在日志页可见时保持 /api/v1/logs SSE,切走立即释放连接。
  const stopWatch = watch(
    () => currentRouteName.value === ROUTE_NAME.logs,
    (onLogsPage) => {
      if (onLogsPage) openSse()
      else closeSse()
    },
    { immediate: true },
  )

  return {
    close: () => {
      disposed = true
      stopWatch()
      closeSse()
    },
  }
}
