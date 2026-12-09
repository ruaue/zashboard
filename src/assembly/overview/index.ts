// 组装层 · overview 门面。memory / traffic 统计流按后端类型路由,统一返回 { data, close } 流。
import { Channel, channel } from '@/assembly/backend'
import * as clash from './clash'
import * as honk from './honk'
import * as singbox from './singbox'

const backend = () => {
  if (channel.value === Channel.Singbox) return singbox
  if (channel.value === Channel.Honk) return honk
  return clash
}

export const fetchMemoryAPI = <T>() => backend().fetchMemoryAPI<T>()

export const fetchTrafficAPI = <T>() => backend().fetchTrafficAPI<T>()
