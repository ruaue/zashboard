// Honk Native API 后端的概览统计组装:按当前路由自适应轮询 /api/v1/runtime 与
// /api/v1/runtime/memory(Overview 2s、离页 5s、后台标签页暂停),不再额外占用
// 一条常驻 HTTP/1.1 SSE 槽位,产出与 Clash WS 相同的 { data, close } 流。
import { fetchHonkRuntime, fetchHonkRuntimeMemory } from '@/api/honk/client'
import { ROUTE_NAME } from '@/constant'
import router from '@/router'
import { ref, watch, type Ref } from 'vue'

export interface HonkStream<T> {
  data: Ref<T | undefined>
  close: () => void
}

type MemoryPayload = { inuse: number; goroutines?: number }
type TrafficPayload = { up: number; down: number; upTotal: number; downTotal: number }

const OVERVIEW_POLL_MS = 2000
const BACKGROUND_POLL_MS = 5000

const memoryListeners = new Set<(v: MemoryPayload) => void>()
const trafficListeners = new Set<(v: TrafficPayload) => void>()

let latestMemory: MemoryPayload | null = null
let latestTraffic: TrafficPayload | null = null
let pollTimer: ReturnType<typeof setTimeout> | null = null
let stopRouteWatch: (() => void) | null = null
let sharedActive = false
let inFlight = false

const isOverviewActive = () => router.currentRoute.value.name === ROUTE_NAME.overview

const scheduleNext = () => {
  if (!sharedActive) return
  if (pollTimer) clearTimeout(pollTimer)
  const delay = isOverviewActive() ? OVERVIEW_POLL_MS : BACKGROUND_POLL_MS
  pollTimer = setTimeout(() => {
    void pollOnce()
  }, delay)
}

const pollOnce = async () => {
  if (!sharedActive || inFlight || (memoryListeners.size === 0 && trafficListeners.size === 0)) {
    return
  }
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    scheduleNext()
    return
  }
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
    scheduleNext()
  }
}

const stopShared = () => {
  sharedActive = false
  stopRouteWatch?.()
  stopRouteWatch = null
  if (pollTimer) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
  latestMemory = null
  latestTraffic = null
}

const ensureShared = () => {
  if (sharedActive) return
  sharedActive = true
  void pollOnce()
  stopRouteWatch = watch(
    () => router.currentRoute.value.name,
    (name) => {
      if (name === ROUTE_NAME.overview) {
        if (pollTimer) clearTimeout(pollTimer)
        void pollOnce()
      }
    },
  )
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
