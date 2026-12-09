// Honk Native API 后端的日志订阅:连接 /api/v1/logs SSE 流并映射结构化字段为 Log。
import {
  patchHonkRuntimeSettings,
  subscribeHonkSse,
  type RawHonkLogRecord,
} from '@/api/honk/client'
import { configs } from '@/assembly/config'
import { LOG_LEVEL } from '@/constant'
import type { Log } from '@/types'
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

export const subscribeLogs = (
  params: Record<string, string>,
  onBatch: (batch: Log[]) => void,
): LogsSubscription => {
  const level = toHonkLevelParam(params.level)
  const serverLevel = toHonkLevelParam(configs.value?.['log-level'])
  if ((LEVEL_RANK[level] ?? 3) > (LEVEL_RANK[serverLevel] ?? 3)) {
    void patchHonkRuntimeSettings({ log: { level } })
      .then((settings) => {
        if (settings.log?.level && configs.value) {
          configs.value['log-level'] =
            settings.log.level === 'warn' ? LOG_LEVEL.Warning : settings.log.level
        }
      })
      .catch(() => {})
  }
  return subscribeHonkSse(`/api/v1/logs?level=${encodeURIComponent(level)}`, (evt) => {
    if (evt.event !== 'log') return
    try {
      const record = JSON.parse(evt.data) as RawHonkLogRecord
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
