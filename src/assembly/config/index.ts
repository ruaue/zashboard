// 组装层 · config 门面。持有统一的 configs 状态,按后端类型路由到 clash / singbox 实现。
import { Channel, channel } from '@/assembly/backend'
import type { Config } from '@/types'
import { ref } from 'vue'

export const defaultConfig: Config = {
  port: 0,
  'socks-port': 0,
  'redir-port': 0,
  'tproxy-port': 0,
  'mixed-port': 0,
  'allow-lan': false,
  'bind-address': '',
  mode: '',
  'mode-list': [],
  modes: [],
  'log-level': '',
  ipv6: false,
  tun: {
    enable: false,
  },
}

export const configs = ref<Config>({ ...defaultConfig })

// 按需动态加载后端实现,避免 clash 后端下也实例化 sing-box gRPC。
const load = () => {
  if (channel.value === Channel.Singbox) return import('./singbox')
  if (channel.value === Channel.Honk) return import('./honk')
  return import('./clash')
}

export const fetchConfigs = async () => (await load()).fetchConfigs()

export const updateConfigs = async (cfg: Record<string, string | boolean | object | number>) =>
  (await load()).updateConfigs(cfg)

export const flushDNSCacheAPI = async () => {
  if (channel.value === Channel.Honk) {
    return (await import('./honk')).flushHonkDNS()
  }
  const { flushDNSCacheAPI: clashFlush } = await import('@/api/clash')
  return clashFlush()
}

export const queryDNSAPI = async (params: { name: string; type: string }) => {
  if (channel.value === Channel.Honk) {
    return (await import('./honk')).queryHonkDNS(params)
  }
  const { queryDNSAPI: clashQuery } = await import('@/api/clash')
  return clashQuery(params)
}

export const reloadConfigsAPI = async () => {
  if (channel.value === Channel.Honk) {
    return (await import('./honk')).reloadHonk()
  }
  const { reloadConfigsAPI: clashReload } = await import('@/api/clash')
  return clashReload()
}

export const updateGeoDataAPI = async () => {
  if (channel.value === Channel.Honk) {
    return (await import('./honk')).updateHonkGeo()
  }
  const { updateGeoDataAPI: clashUpdateGeo } = await import('@/api/clash')
  return clashUpdateGeo()
}

// 仅 Clash 专属的维护动作,经 config 域门面暴露给 view。
export { flushFakeIPAPI, updateConfigsAPI } from '@/api/clash'
