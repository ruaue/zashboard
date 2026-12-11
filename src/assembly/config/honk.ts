// Honk Native API 后端的 config 组装与 DNS / GeoData / Reload 动作适配。
import {
  fetchHonkMode,
  fetchHonkRuntimeSettings,
  flushHonkDnsCache,
  patchHonkRuntimeSettings,
  queryHonkDns,
  reloadHonkConfig,
  setHonkMode,
  updateHonkGeodata,
} from '@/api/honk/client'
import type { Config, DNSQuery } from '@/types'
import { configs, defaultConfig } from './index'

const DNS_TYPE_CODES: Record<string, number> = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  SVCB: 64,
  HTTPS: 65,
  CAA: 257,
}

const toHonkLogLevel = (level: string) => (level === 'warning' ? 'warn' : level)
const fromHonkLogLevel = (level?: string) => (level === 'warn' ? 'warning' : level || '')

export const fetchConfigs = async () => {
  const [modeRes, settingsRes] = await Promise.all([
    fetchHonkMode().catch(() => null),
    fetchHonkRuntimeSettings().catch(() => null),
  ])

  const next: Config = { ...defaultConfig }
  if (modeRes) {
    next.mode = modeRes.mode ?? ''
    next['mode-list'] = modeRes.mode_list ?? []
    next.modes = modeRes.mode_list ?? []
  }
  if (settingsRes?.log?.level) {
    next['log-level'] = fromHonkLogLevel(settingsRes.log.level)
  }
  configs.value = next
}

export const updateConfigs = async (cfg: Record<string, string | boolean | object | number>) => {
  const [modeRes, settingsRes] = await Promise.all([
    typeof cfg.mode === 'string' ? setHonkMode(cfg.mode) : Promise.resolve(null),
    typeof cfg['log-level'] === 'string'
      ? patchHonkRuntimeSettings({ log: { level: toHonkLogLevel(cfg['log-level']) } })
      : Promise.resolve(null),
  ])

  const next: Config = { ...(configs.value ?? defaultConfig) }
  if (modeRes) {
    next.mode = modeRes.mode ?? ''
    if (modeRes.mode_list?.length) {
      next['mode-list'] = modeRes.mode_list
      next.modes = modeRes.mode_list
    }
  }
  if (settingsRes?.log?.level) {
    next['log-level'] = fromHonkLogLevel(settingsRes.log.level)
  }
  configs.value = next
}

export const queryHonkDNS = async (params: {
  name: string
  type: string
}): Promise<{ data: DNSQuery }> => {
  const typeUpper = (params.type || 'A').toUpperCase()
  const raw = await queryHonkDns(params.name, typeUpper)
  const first = raw.results?.[0]
  const qtype = DNS_TYPE_CODES[typeUpper] ?? 1
  const answers = (first?.answers ?? []).map((a) => ({
    TTL: a.ttl ?? 0,
    data: a.data ?? '',
    name: a.name ?? raw.domain,
    type: DNS_TYPE_CODES[(a.type ?? typeUpper).toUpperCase()] ?? qtype,
  }))
  const status = first?.status === 'NOERROR' ? 0 : first?.status === 'NXDOMAIN' ? 3 : 2

  return {
    data: {
      AD: false,
      CD: false,
      RA: true,
      RD: true,
      TC: false,
      status,
      Question: [{ Name: raw.domain, Qtype: qtype, Qclass: 1 }],
      Answer: answers,
    },
  }
}

export const flushHonkDNS = () => flushHonkDnsCache()
export const reloadHonk = () => reloadHonkConfig()
export const updateHonkGeo = () => updateHonkGeodata()
