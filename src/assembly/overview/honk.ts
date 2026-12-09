// Honk Native API 后端的概览统计组装:通过 /api/v1/events 触发与兜底 1s 轮询
// 拉取 /api/v1/runtime 与 /api/v1/runtime/memory,产出与 Clash WS 相同的 { data, close } 流。
import { fetchHonkRuntime, fetchHonkRuntimeMemory, subscribeHonkSse } from '@/api/honk/client'
import { ref, type Ref } from 'vue'

export interface HonkStream<T> {
  data: Ref<T | undefined>
  close: () => void
}

type MemoryPayload = { inuse: number; goroutines?: number }
type TrafficPayload = { up: number; down: number; upTotal: number; downTotal: number }

const memoryListeners = new Set<(v: MemoryPayload) => void>()
const trafficListeners = new Set<(v: TrafficPayload) => void>()

let latestMemory: MemoryPayload | null = null
let latestTraffic: TrafficPayload | null = null
let sseHandle: { close: () => void } | null = null
let fallbackTimer: ReturnType<typeof setInterval> | null = null
let inFlight = false

const pollOnce = async () => {
  if (inFlight || (memoryListeners.size === 0 && trafficListeners.size === 0)) return
  inFlight = true
  try {
    const [runtime, memory] = await Promise.all([
      trafficListeners.size > 0 ? fetchHonkRuntime() : Promise.resolve(null),
      memoryListeners.size > 0 ? fetchHonkRuntimeMemory().catch(() => null) : Promise.resolve(null),
    ])

    if (runtime) {
      const nextTraffic: TrafficPayload = {
        up: Number(runtime.traffic?.rates?.upload_bytes_per_second ?? 0) || 0,
        down: Number(runtime.traffic?.rates?.download_bytes_per_second ?? 0) || 0,
        upTotal: Number(runtime.traffic?.bytes?.upload ?? 0) || 0,
        downTotal: Number(runtime.traffic?.bytes?.download ?? 0) || 0,
      }
      latestTraffic = nextTraffic
      trafficListeners.forEach((fn) => fn(nextTraffic))
    }

    if (memory) {
      const nextMemory: MemoryPayload = {
        inuse: Number(memory.process?.rss_bytes ?? 0) || 0,
        goroutines: 0,
      }
      latestMemory = nextMemory
      memoryListeners.forEach((fn) => fn(nextMemory))
    }
  } catch {
    // 后台轮询失败保持静默,由下一次 tick 恢复
  } finally {
    inFlight = false
  }
}

const stopShared = () => {
  sseHandle?.close()
  sseHandle = null
  if (fallbackTimer) {
    clearInterval(fallbackTimer)
    fallbackTimer = null
  }
  latestMemory = null
  latestTraffic = null
}

const ensureShared = () => {
  if (sseHandle) return
  void pollOnce()
  sseHandle = subscribeHonkSse('/api/v1/events?kinds=stream.ready,runtime.updated', (evt) => {
    if (evt.event === 'runtime.updated') {
      void pollOnce()
    }
  })
  fallbackTimer = setInterval(() => {
    void pollOnce()
  }, 1500)
}

export const fetchMemoryAPI = <T>(): HonkStream<T> => {
  const data = ref<T>()
  const listener = (v: MemoryPayload) => {
    data.value = v as unknown as T
  }
  memoryListeners.add(listener)
  ensureShared()
  if (latestMemory) listener(latestMemory)

  return {
    data,
    close: () => {
      memoryListeners.delete(listener)
      if (memoryListeners.size === 0 && trafficListeners.size === 0) stopShared()
    },
  }
}

export const fetchTrafficAPI = <T>(): HonkStream<T> => {
  const data = ref<T>()
  const listener = (v: TrafficPayload) => {
    data.value = v as unknown as T
  }
  trafficListeners.add(listener)
  ensureShared()
  if (latestTraffic) listener(latestTraffic)

  return {
    data,
    close: () => {
      trafficListeners.delete(listener)
      if (memoryListeners.size === 0 && trafficListeners.size === 0) stopShared()
    },
  }
}
