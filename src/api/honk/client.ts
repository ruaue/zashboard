import type { ProbeResult } from '@/helper/connectivity'
import { showNotification } from '@/helper/notification'
import { activeBackend, activeUuid, openBackendManager } from '@/store/setup'
import type { Backend, HonkConnectionRawMessage } from '@/types'
import { nextTick } from 'vue'

export class HonkApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'HonkApiError'
    this.status = status
    this.code = code
  }
}

export interface HonkSseEvent {
  event: string
  id: string
  data: string
}

export interface RawHonkDiscovery {
  auth?: {
    mode?: string
    setup_required?: boolean
    anonymous_loopback?: boolean
    anonymous?: boolean
  }
}

export interface RawHonkVersion {
  engine?: {
    name?: string
    version?: string
  }
}

export interface RawHonkRuntime {
  observed_at: string
  instance_id: string
  lifecycle?: {
    state?: string
    started_at?: string | null
    uptime_seconds?: string | null
  }
  traffic?: {
    connections?: {
      tcp?: number | null
      udp?: number | null
      total?: number | null
    }
    bytes?: {
      upload?: string | null
      download?: string | null
    }
    rates?: {
      upload_bytes_per_second?: string | null
      download_bytes_per_second?: string | null
    } | null
  }
}

export interface RawHonkRuntimeMemory {
  process?: {
    rss_bytes?: string | null
  } | null
}

export interface RawHonkMode {
  mode: string
  mode_list: string[]
}

export interface RawHonkHealthSample {
  transport?: string
  purpose?: string
  state?: string
  latency_ms?: number | null
  observed_at?: string
}

export interface RawHonkNode {
  id: string
  name: string
  protocol: string
  provider_id?: string | null
  subscription_tag?: string | null
  health?: RawHonkHealthSample[]
}

export interface RawHonkGroupSummary {
  id: string
  name: string
  icon?: string | null
  policy?: { kind?: string; native?: string }
  selection?: { tcp_member_id?: string | null; udp_member_id?: string | null }
}

export interface RawHonkGroupDetail {
  id: string
  name: string
  icon?: string | null
  policy?: { kind?: string; native?: string }
  config?: {
    check_url?: string | null
  }
  members?: Array<{ id: string; name: string; kind: 'node' | 'group' }>
  runtime?: {
    selection?: {
      tcp?: { member_id?: string | null; resolved_leaf_node_id?: string | null } | null
      udp?: { member_id?: string | null; resolved_leaf_node_id?: string | null } | null
    }
    health?: Array<
      RawHonkHealthSample & {
        member_id?: string
        resolved_leaf_node_id?: string | null
      }
    >
  }
  capabilities?: {
    can_select?: boolean
    can_override?: boolean
  }
}

export interface RawHonkProvider {
  id: string
  name: string
  kind: string
  node_count: number
  updated_at?: string | null
  expires_at?: string | null
  traffic?: {
    upload_bytes?: string | null
    download_bytes?: string | null
    total_bytes?: string | null
  } | null
  status?: string
  last_error?: {
    code?: string
    message?: string
  } | null
}

export interface RawHonkConnectionList {
  observed_at: string
  instance_id: string
  visibility: string
  truncated: boolean
  tcp: HonkConnectionRawMessage[]
  udp: HonkConnectionRawMessage[]
  total_tcp: number
  total_udp: number
}

export interface RawHonkRuleList {
  rules: Array<{
    rule_id: string
    index: number
    expression: string
    outbound: string
    must: boolean
    kind: string
  }>
}

export interface RawHonkDnsQueryResponse {
  domain: string
  results: Array<{
    type: string
    status: string
    question?: { qname?: string; rtype?: string }
    answers?: Array<{
      name?: string
      type?: string
      ttl?: number
      data?: string
    }>
  }>
}

export interface RawHonkRuntimeSettings {
  log?: {
    level?: string
  }
}

export interface RawHonkLogRecord {
  ts?: string
  level?: string
  target?: string
  message?: string
  fields?: Record<string, unknown> | null
}

const sessionTokens = new Map<string, string>()
const pendingAuthTokens = new Map<string, Promise<string | null>>()

export const getHonkUrlFromBackend = (
  end: Pick<Backend, 'type' | 'protocol' | 'host' | 'port'>,
) => {
  if (end.type !== 'honk' || !end.host) return ''
  return `${end.protocol}://${end.host}:${end.port}`
}

const backendKey = (backend: Backend, baseUrl: string) =>
  `${backend.uuid}|${baseUrl}|${backend.password}`

const resolveAuthToken = async (backend: Backend, baseUrl: string): Promise<string | null> => {
  if (!backend.password) return null

  const key = backendKey(backend, baseUrl)
  const cached = sessionTokens.get(key)
  if (cached) return cached

  const sep = backend.password.indexOf(':')
  if (sep > 0 && !backend.password.startsWith('hnk1_')) {
    const inflight = pendingAuthTokens.get(key)
    if (inflight) return inflight

    const loginTask = (async (): Promise<string | null> => {
      const discoveryRes = await fetch(`${baseUrl}/api`)
      if (!discoveryRes.ok) {
        return backend.password
      }
      const discovery = (await discoveryRes.json()) as RawHonkDiscovery
      if (discovery.auth?.mode !== 'password') {
        return backend.password
      }
      const username = backend.password.slice(0, sep)
      const password = backend.password.slice(sep + 1)
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      })
      if (loginRes.ok) {
        const body = (await loginRes.json()) as { token?: string }
        if (body.token) {
          sessionTokens.set(key, body.token)
          return body.token
        }
      }
      throw await parseHonkError(loginRes)
    })().finally(() => {
      pendingAuthTokens.delete(key)
    })

    pendingAuthTokens.set(key, loginTask)
    return loginTask
  }

  return backend.password
}

const parseHonkError = async (response: Response): Promise<HonkApiError> => {
  let code = 'http_error'
  let message = `HTTP ${response.status}`
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } }
    if (body.error?.code) code = body.error.code
    if (body.error?.message) message = body.error.message
  } catch {
    // ignore non-JSON error body
  }
  return new HonkApiError(response.status, code, message)
}

const notifyUnauthorized = (backend: Backend, baseUrl: string) => {
  sessionTokens.delete(backendKey(backend, baseUrl))
  if (activeUuid.value && activeUuid.value === backend.uuid) {
    openBackendManager({ mode: 'edit', uuid: activeUuid.value })
    nextTick(() => {
      showNotification({ content: 'unauthorizedTip' })
    })
  }
}

export const honkRequest = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
  const backend = activeBackend.value
  const baseUrl = backend ? getHonkUrlFromBackend(backend) : ''
  if (!backend || !baseUrl) {
    throw new HonkApiError(0, 'no_backend', 'Honk backend is not configured')
  }

  const token = await resolveAuthToken(backend, baseUrl)
  const headers = new Headers(init.headers)
  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }

  const response = await fetch(`${baseUrl}${path}`, {
    cache: 'no-store',
    ...init,
    headers,
  })

  if (!response.ok) {
    if (response.status === 401) {
      notifyUnauthorized(backend, baseUrl)
    }
    throw await parseHonkError(response)
  }

  if (response.status === 204) {
    return undefined as T
  }

  return (await response.json()) as T
}

export const subscribeHonkSse = (
  path: string,
  onEvent: (event: HonkSseEvent) => void,
  onError?: (err: unknown) => void,
): { close: () => void } => {
  const controller = new AbortController()
  const backend = activeBackend.value
  const baseUrl = backend ? getHonkUrlFromBackend(backend) : ''

  if (!backend || !baseUrl) {
    return { close: () => controller.abort() }
  }

  const key = backendKey(backend, baseUrl)

  const run = async () => {
    let lastId = ''
    while (!controller.signal.aborted) {
      let retryDelayMs = 1000
      try {
        const token = await resolveAuthToken(backend, baseUrl)
        const headers = new Headers({ Accept: 'text/event-stream' })
        if (token) {
          headers.set('Authorization', `Bearer ${token}`)
        }
        if (lastId) {
          headers.set('Last-Event-ID', lastId)
        }

        const response = await fetch(`${baseUrl}${path}`, {
          headers,
          signal: controller.signal,
        })

        if (!response.ok) {
          if ((response.status === 409 || response.status === 410) && lastId) {
            lastId = ''
            continue
          }
          if (response.status === 401) {
            notifyUnauthorized(backend, baseUrl)
          }
          throw await parseHonkError(response)
        }
        if (!response.body) {
          throw new Error('SSE stream missing response body')
        }

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let eventName = 'message'
        let eventId = ''
        let dataLines: string[] = []

        const flush = () => {
          if (dataLines.length > 0) {
            if (eventId) lastId = eventId
            onEvent({
              event: eventName,
              id: eventId,
              data: dataLines.join('\n'),
            })
          }
          eventName = 'message'
          eventId = ''
          dataLines = []
        }

        while (!controller.signal.aborted) {
          const { done, value } = await reader.read()
          if (done) break

          buffer += decoder.decode(value, { stream: true })
          let nl = buffer.indexOf('\n')
          while (nl >= 0) {
            const line = buffer.slice(0, nl).replace(/\r$/, '')
            buffer = buffer.slice(nl + 1)
            if (line === '') {
              flush()
            } else if (line.startsWith(':')) {
              // keepalive comment
            } else if (line.startsWith('event:')) {
              eventName = line.slice(6).trim()
            } else if (line.startsWith('id:')) {
              eventId = line.slice(3).trim()
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart())
            }
            nl = buffer.indexOf('\n')
          }
        }
      } catch (e) {
        if (controller.signal.aborted) return
        if (e instanceof HonkApiError) {
          if (e.status === 401) {
            sessionTokens.delete(key)
          } else if (e.status === 403 || e.status === 404) {
            retryDelayMs = 15000
          }
        }
        onError?.(e)
      }

      if (!controller.signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
      }
    }
  }

  void run()

  return {
    close: () => controller.abort(),
  }
}

export const probeHonkChannel = async (
  backend: Backend,
  timeout = 10000,
  signal?: AbortSignal,
): Promise<ProbeResult> => {
  const baseUrl = getHonkUrlFromBackend(backend)
  if (!baseUrl) {
    return { ok: false, latency: 0, kind: 'http', message: 'Invalid Honk API address' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })

  const startAt = Date.now()
  const latency = () => Date.now() - startAt

  try {
    const token = await resolveAuthToken(backend, baseUrl)
    const headers = new Headers()
    if (token) {
      headers.set('Authorization', `Bearer ${token}`)
    }
    const res = await fetch(`${baseUrl}/api/v1/version`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })

    if (res.ok) return { ok: true, latency: latency() }

    return {
      ok: false,
      latency: latency(),
      kind: res.status === 401 || res.status === 403 ? 'unauthorized' : 'http',
      message: `HTTP ${res.status}`,
    }
  } catch (e) {
    if (e instanceof HonkApiError && (e.status === 401 || e.status === 403)) {
      return {
        ok: false,
        latency: latency(),
        kind: 'unauthorized',
        message: e.message,
      }
    }
    return {
      ok: false,
      latency: latency(),
      kind: controller.signal.aborted ? 'timeout' : 'network',
      message: e instanceof Error ? e.message : String(e),
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export const fetchHonkVersion = () => honkRequest<RawHonkVersion>('/api/v1/version')

export const fetchHonkRuntime = () => honkRequest<RawHonkRuntime>('/api/v1/runtime')

export const fetchHonkRuntimeMemory = () =>
  honkRequest<RawHonkRuntimeMemory>('/api/v1/runtime/memory')

export const fetchHonkMode = () => honkRequest<RawHonkMode>('/api/v1/x-honk/runtime/mode')

export const setHonkMode = (mode: string) =>
  honkRequest<RawHonkMode>('/api/v1/x-honk/runtime/mode', {
    method: 'PUT',
    body: JSON.stringify({ mode }),
  })

export const fetchHonkGroups = () => honkRequest<RawHonkGroupSummary[]>('/api/v1/groups')

export const fetchHonkGroupsFull = () =>
  honkRequest<RawHonkGroupDetail[]>('/api/v1/groups?detail=full')

export const fetchHonkGroupDetail = (groupId: string) =>
  honkRequest<RawHonkGroupDetail>(`/api/v1/groups/${encodeURIComponent(groupId)}`)

export const selectHonkGroupMember = (groupId: string, memberId: string) =>
  honkRequest<unknown>(`/api/v1/groups/${encodeURIComponent(groupId)}/selection`, {
    method: 'PUT',
    body: JSON.stringify({ member_id: memberId, network: 'both' }),
  })

export const clearHonkGroupOverride = (groupId: string) =>
  honkRequest<unknown>(`/api/v1/groups/${encodeURIComponent(groupId)}/selection?network=both`, {
    method: 'DELETE',
  })

export const fetchHonkAllNodes = async (): Promise<RawHonkNode[]> => {
  const all: RawHonkNode[] = []
  let cursor: string | null = null
  for (let page = 0; page < 20; page++) {
    const qs: string = cursor
      ? `/api/v1/nodes?limit=200&cursor=${encodeURIComponent(cursor)}`
      : '/api/v1/nodes?limit=200'
    const res: { nodes?: RawHonkNode[]; next_cursor?: string | null } = await honkRequest(qs)
    all.push(...(res.nodes ?? []))
    if (!res.next_cursor) break
    cursor = res.next_cursor
  }
  return all
}

export const fetchHonkAllProviders = async (): Promise<RawHonkProvider[]> => {
  const all: RawHonkProvider[] = []
  let cursor: string | null = null
  for (let page = 0; page < 10; page++) {
    const qs: string = cursor
      ? `/api/v1/providers?limit=200&cursor=${encodeURIComponent(cursor)}`
      : '/api/v1/providers?limit=200'
    const res: { providers?: RawHonkProvider[]; next_cursor?: string | null } =
      await honkRequest(qs)
    all.push(...(res.providers ?? []))
    if (!res.next_cursor) break
    cursor = res.next_cursor
  }
  return all
}

interface RawHonkOperation {
  operation_id?: string
  href?: string
  status?: string
  error?: {
    code?: string
    message?: string
  } | null
}

const PROVIDER_REFRESH_POLL_MS = 400
const PROVIDER_REFRESH_TIMEOUT_MS = 45_000

export const refreshHonkProvider = async (providerId: string): Promise<RawHonkOperation> => {
  const accepted = await honkRequest<RawHonkOperation>(
    `/api/v1/providers/${encodeURIComponent(providerId)}/refresh`,
    {
      method: 'POST',
    },
  )
  const pollPath =
    accepted.href ||
    (accepted.operation_id
      ? `/api/v1/operations/${encodeURIComponent(accepted.operation_id)}`
      : null)
  let current = accepted
  const deadline = Date.now() + PROVIDER_REFRESH_TIMEOUT_MS
  while (
    pollPath &&
    (current.status === 'accepted' || current.status === 'running') &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, PROVIDER_REFRESH_POLL_MS))
    current = await honkRequest<RawHonkOperation>(pollPath)
  }
  if (current.status === 'failed') {
    throw new HonkApiError(
      502,
      current.error?.code || 'provider_refresh_failed',
      current.error?.message || current.error?.code || 'Provider refresh failed',
    )
  }
  return current
}

export interface RawHonkProbeResultRow extends RawHonkHealthSample {
  member_id?: string
  resolved_leaf_node_id?: string | null
  health_updated?: boolean
}

export interface RawHonkOperationStatus {
  operation_id?: string
  href?: string
  status?: string
  result?: {
    results?: RawHonkProbeResultRow[]
  } | null
  data?: {
    operation_id?: string
    href?: string
    status?: string
    result?: {
      results?: RawHonkProbeResultRow[]
    } | null
  }
}

const waitHonkOperation = async (
  accepted: RawHonkOperationStatus,
  maxWaitMs = 35_000,
): Promise<RawHonkOperationStatus> => {
  const op = accepted?.data ?? accepted
  const href =
    op?.href ||
    (op?.operation_id ? `/api/v1/operations/${encodeURIComponent(op.operation_id)}` : '')
  if (!href) return accepted

  const deadline = Date.now() + maxWaitMs
  let current: RawHonkOperationStatus = accepted
  while (Date.now() < deadline) {
    const body = await honkRequest<RawHonkOperationStatus>(href)
    current = body
    const status = (body?.data ?? body)?.status
    if (status && status !== 'accepted' && status !== 'queued' && status !== 'running') {
      return current
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return current
}

export const runHonkProbe = async (body: {
  target: { type: 'node'; node_id: string } | { type: 'group'; group_id: string }
  kind: 'http' | 'tcp_connect' | 'dns'
  transport: ('tcp' | 'udp')[]
  ip_version: 'ipv4' | 'ipv6' | 'any'
  warmth: 'cold' | 'warm'
  members?: 'direct' | 'leaves' | string[]
  timeout_ms?: number
}) => {
  const accepted = await honkRequest<RawHonkOperationStatus>('/api/v1/probes', {
    method: 'POST',
    body: JSON.stringify(body),
  })
  const maxWaitMs = Math.min(45_000, Math.max(5_000, (body.timeout_ms ?? 5_000) + 5_000))
  return waitHonkOperation(accepted, maxWaitMs)
}

export const closeHonkConnection = (id: string) =>
  honkRequest<void>(`/api/v1/connections/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })

export const closeAllHonkConnections = () =>
  honkRequest<unknown>('/api/v1/connections?all=true', {
    method: 'DELETE',
  })

export const fetchHonkRules = () => honkRequest<RawHonkRuleList>('/api/v1/rules')

export const updateHonkGeodata = () =>
  honkRequest<unknown>('/api/v1/geodata/update', {
    method: 'POST',
  })

export const reloadHonkConfig = () =>
  honkRequest<unknown>('/api/v1/operations/reload', {
    method: 'POST',
  })

export const queryHonkDns = (domain: string, type: string) =>
  honkRequest<RawHonkDnsQueryResponse>('/api/v1/dns/query?detail=full', {
    method: 'POST',
    body: JSON.stringify({ domain, type: [type] }),
  })

export const flushHonkDnsCache = () =>
  honkRequest<unknown>('/api/v1/dns/cache/flush', {
    method: 'POST',
  })

export const fetchHonkRuntimeSettings = () =>
  honkRequest<RawHonkRuntimeSettings>('/api/v1/runtime/settings')

export const patchHonkRuntimeSettings = (patch: { log?: { level?: string } }) =>
  honkRequest<RawHonkRuntimeSettings>('/api/v1/runtime/settings', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
