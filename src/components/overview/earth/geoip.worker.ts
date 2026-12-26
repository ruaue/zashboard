/// <reference lib="webworker" />

import { Buffer } from 'buffer'
import type { CityResponse, Reader as MMDBReader } from 'mmdb-lib'
import {
  IP2LOCATION_CITY_URLS,
  IP2LOCATION_STORED_BYTES,
  type EarthLocation,
  type GeoDatabaseError,
  type GeoWorkerRequest,
  type GeoWorkerResponse,
} from './types'

declare const self: DedicatedWorkerGlobalScope

if (!(globalThis as { Buffer?: unknown }).Buffer) {
  ;(globalThis as { Buffer?: unknown }).Buffer = Buffer
}

const DATABASE_NAME = 'zashboard-earth-geoip'
const DATABASE_STORE = 'city-database'
const DATABASE_KEY = 'ip2location-lite-db11-v1'
const DATABASE_TTL = 30 * 24 * 60 * 60 * 1000
const STORAGE_HEADROOM = 16 * 1024 * 1024
// A mirror that makes no progress for this long is treated as dead so the
// next mirror gets a chance instead of hanging the download forever.
const MIRROR_STALL_TIMEOUT = 20_000

interface CachedDatabase {
  blob: Blob
  storedAt: number
}

class WorkerError extends Error {
  constructor(readonly code: GeoDatabaseError) {
    super(code)
  }
}

let reader: MMDBReader<CityResponse> | null = null
let downloadController: AbortController | null = null

const post = (message: GeoWorkerResponse) => self.postMessage(message)

const openDatabase = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1)

    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(DATABASE_STORE)) {
        request.result.createObjectStore(DATABASE_STORE)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

const readCachedDatabase = async (): Promise<CachedDatabase | undefined> => {
  const database = await openDatabase()

  return new Promise<CachedDatabase | undefined>((resolve, reject) => {
    // Only the current database key counts. Older builds cached DB-IP under
    // a different key; treating that blob as IP2Location would silently keep
    // the old database forever.
    const request = database
      .transaction(DATABASE_STORE, 'readonly')
      .objectStore(DATABASE_STORE)
      .get(DATABASE_KEY)

    request.onsuccess = () => resolve(request.result as CachedDatabase | undefined)
    request.onerror = () => reject(request.error)
  }).finally(() => database.close())
}

// Older builds cached a different database (DB-IP, ~130MB) under another
// key. Nothing reads it anymore, so drop every non-current key eagerly:
// otherwise users who decline the new download keep the orphan forever and
// the storage estimate counts it against the space check.
const pruneStaleCachedDatabases = async () => {
  const database = await openDatabase()

  return new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(DATABASE_STORE, 'readwrite')
    const store = transaction.objectStore(DATABASE_STORE)
    const request = store.getAllKeys()

    request.onsuccess = () => {
      for (const key of request.result) {
        if (key !== DATABASE_KEY) store.delete(key)
      }
    }
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  }).finally(() => database.close())
}

const writeCachedDatabase = async (value: CachedDatabase) => {
  const database = await openDatabase()

  return new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(DATABASE_STORE, 'readwrite')
    const store = transaction.objectStore(DATABASE_STORE)

    store.clear()
    store.put(value, DATABASE_KEY)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  }).finally(() => database.close())
}

const deleteCachedDatabase = async () => {
  const database = await openDatabase()

  return new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(DATABASE_STORE, 'readwrite')

    transaction.objectStore(DATABASE_STORE).clear()
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
  }).finally(() => database.close())
}

const createReader = async (blob: Blob) => {
  const databaseBuffer = await blob.arrayBuffer()
  const { Reader } = await import('mmdb-lib')
  const nextReader = new Reader<CityResponse>(Buffer.from(databaseBuffer))

  if (!nextReader.metadata.databaseType || nextReader.metadata.nodeCount <= 0) {
    throw new WorkerError('invalid')
  }

  return nextReader
}

const init = async () => {
  post({ type: 'status', status: 'checking' })

  try {
    await pruneStaleCachedDatabases().catch(() => {})
    const cached = await readCachedDatabase()

    if (!cached) {
      post({ type: 'status', status: 'idle' })
      return
    }

    post({ type: 'status', status: 'loading-cache' })

    try {
      reader = await createReader(cached.blob)
      post({ type: 'status', status: 'ready' })

      if (!Number.isFinite(cached.storedAt) || Date.now() - cached.storedAt > DATABASE_TTL) {
        void download(true)
      }
    } catch {
      reader = null
      await deleteCachedDatabase().catch(() => {})
      post({ type: 'status', status: 'idle', recoveredCorruptCache: true })
    }
  } catch {
    post({ type: 'status', status: 'error', error: 'storage' })
  }
}

const ensureStorageSpace = async () => {
  // Free any orphaned old-database blob before measuring usage, or it can
  // make the space check report a false shortage.
  await pruneStaleCachedDatabases().catch(() => {})

  try {
    const estimate = await navigator.storage?.estimate()

    if (estimate?.quota != null && estimate.usage != null) {
      const available = estimate.quota - estimate.usage

      if (available < IP2LOCATION_STORED_BYTES + STORAGE_HEADROOM) {
        throw new WorkerError('space')
      }
    }
  } catch (error) {
    if (error instanceof WorkerError) throw error
    // Some embedded browsers expose StorageManager but reject estimate(). In
    // that case IndexedDB remains the authoritative quota check.
  }
}

const download = async (background = false) => {
  if (downloadController) return

  if (typeof DecompressionStream === 'undefined') {
    if (!background) post({ type: 'status', status: 'error', error: 'unsupported' })
    return
  }

  try {
    await ensureStorageSpace()
  } catch (error) {
    if (!background) {
      post({
        type: 'status',
        status: 'error',
        error: error instanceof WorkerError ? error.code : 'space',
      })
    }
    return
  }

  const controller = new AbortController()
  downloadController = controller

  if (!background) {
    reader = null
    post({ type: 'status', status: 'downloading', received: 0 })
  }

  try {
    let lastError: unknown

    for (const url of IP2LOCATION_CITY_URLS) {
      // Per-mirror attempt: abort if the connection hangs or the stream
      // stalls, while still honoring the user's cancel signal.
      const attemptController = new AbortController()
      const abortAttempt = () => attemptController.abort()
      let stallTimer: ReturnType<typeof setTimeout> | undefined
      const armStallTimer = () => {
        clearTimeout(stallTimer)
        stallTimer = setTimeout(abortAttempt, MIRROR_STALL_TIMEOUT)
      }

      if (controller.signal.aborted) {
        attemptController.abort()
      } else {
        controller.signal.addEventListener('abort', abortAttempt, { once: true })
      }
      armStallTimer()

      try {
        const response = await fetch(url, { signal: attemptController.signal })

        if (!response.ok || !response.body) {
          throw new WorkerError('network')
        }

        const total = Number(response.headers.get('content-length')) || undefined
        let received = 0

        if (!background) post({ type: 'status', status: 'downloading', received, total })

        const progressStream = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, streamController) {
            armStallTimer()
            received += chunk.byteLength
            if (!background) post({ type: 'status', status: 'downloading', received, total })
            streamController.enqueue(chunk)
          },
        })
        let decompressed: ReadableStream<Uint8Array>

        try {
          const decompressionStream = new DecompressionStream(
            'gzip',
          ) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>
          decompressed = response.body.pipeThrough(progressStream).pipeThrough(decompressionStream)
        } catch {
          throw new WorkerError('decompress')
        }

        let blob: Blob

        try {
          blob = await new Response(decompressed).blob()
        } catch (error) {
          if (controller.signal.aborted) throw error
          // Attempt aborted without a user cancel means the stall timer
          // fired; report it as a mirror failure so the next one is tried.
          if (attemptController.signal.aborted) throw new WorkerError('network')
          throw new WorkerError('decompress')
        }

        if (controller.signal.aborted) return

        const nextReader = await createReader(blob)

        try {
          await writeCachedDatabase({
            blob,
            storedAt: Date.now(),
          })
        } catch {
          throw new WorkerError('storage')
        }

        reader = nextReader
        post({ type: 'status', status: 'ready' })
        return
      } catch (error) {
        if (controller.signal.aborted) throw error
        lastError =
          attemptController.signal.aborted && !(error instanceof WorkerError)
            ? new WorkerError('network')
            : error
        // Try the next mirror. Storage failures are local, not mirror-specific,
        // so there is no point retrying them against every CDN.
        if (error instanceof WorkerError && error.code === 'storage') break
      } finally {
        clearTimeout(stallTimer)
        controller.signal.removeEventListener('abort', abortAttempt)
      }
    }

    throw lastError instanceof Error ? lastError : new WorkerError('network')
  } catch (error) {
    if (!background) {
      if (controller.signal.aborted) {
        post({ type: 'status', status: 'idle' })
      } else {
        post({
          type: 'status',
          status: 'error',
          error: error instanceof WorkerError ? error.code : 'network',
        })
      }
    }
  } finally {
    if (downloadController === controller) {
      downloadController = null
    }
  }
}

const localizedName = (names: unknown, locale: string) => {
  if (!names || typeof names !== 'object') return ''

  const values = names as Record<string, string | undefined>
  const language = locale.toLowerCase()

  if (language.startsWith('zh')) return values['zh-CN'] ?? values.zh ?? values.en ?? ''
  if (language.startsWith('ru')) return values.ru ?? values.en ?? ''
  return values[locale] ?? values[language.split('-')[0]] ?? values.en ?? ''
}

const cityDisplayName = (name: string) =>
  name.replace(/\s*(?:(?:\([^()]*\)|（[^（）]*）)\s*)+$/u, '').trim()

const lookup = (id: number, ips: string[], locale: string) => {
  const locations: Record<string, EarthLocation | null> = {}

  for (const ip of ips) {
    try {
      const match = reader?.get(ip)
      const latitude = match?.location?.latitude
      const longitude = match?.location?.longitude

      locations[ip] =
        latitude == null || longitude == null
          ? null
          : {
              ip,
              latitude,
              longitude,
              city: cityDisplayName(localizedName(match?.city?.names, locale)),
              country: localizedName(match?.country?.names, locale),
            }
    } catch {
      locations[ip] = null
    }
  }

  post({ type: 'lookup', id, locations })
}

self.onmessage = ({ data }: MessageEvent<GeoWorkerRequest>) => {
  switch (data.type) {
    case 'init':
      void init()
      break
    case 'download':
      void download()
      break
    case 'cancel':
      downloadController?.abort()
      break
    case 'lookup':
      lookup(data.id, data.ips, data.locale)
      break
  }
}
