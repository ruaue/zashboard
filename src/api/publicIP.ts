import ipaddr from 'ipaddr.js'

export const PUBLIC_IP_TIMEOUT_MS = 5_000

interface PublicIPProvider {
  name: string
  url: string
  parse: (body: string) => string
}

const parseJSONIP = (body: string) => {
  const parsed = JSON.parse(body) as { ip?: unknown }
  return typeof parsed.ip === 'string' ? parsed.ip.trim() : ''
}

const parseCloudflareTraceIP = (body: string) => body.match(/^ip=(.+)$/m)?.[1]?.trim() ?? ''

// These services only echo the egress IP. They deliberately do not decide the
// origin coordinates: EarthGlobeCard resolves those from the same local MMDB
// used for destinations, so both ends use one database and one version.
// api64 is dual-stack and may return an IPv6 egress even when some proxied
// connections leave over IPv4; the manual origin override covers that case.
export const PUBLIC_IP_PROVIDERS: readonly PublicIPProvider[] = [
  {
    name: 'ipify',
    url: 'https://api64.ipify.org?format=json',
    parse: parseJSONIP,
  },
  {
    name: 'Cloudflare trace',
    url: 'https://www.cloudflare.com/cdn-cgi/trace',
    parse: parseCloudflareTraceIP,
  },
]

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

const fetchProviderIP = async (
  provider: PublicIPProvider,
  fetchFn: FetchLike,
  timeoutMs: number,
) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetchFn(provider.url, {
      cache: 'no-store',
      signal: controller.signal,
    })

    if (!response.ok) {
      throw new Error(`${provider.name} lookup failed: ${response.status}`)
    }

    const ip = provider.parse(await response.text())

    if (!ipaddr.isValid(ip)) {
      throw new Error(`${provider.name} returned an invalid public IP`)
    }

    return ip
  } finally {
    clearTimeout(timer)
  }
}

export const getPublicIP = async (
  fetchFn: FetchLike = fetch,
  timeoutMs = PUBLIC_IP_TIMEOUT_MS,
): Promise<string> => {
  let lastError: unknown

  for (const provider of PUBLIC_IP_PROVIDERS) {
    try {
      return await fetchProviderIP(provider, fetchFn, timeoutMs)
    } catch (error) {
      lastError = error
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Public IP lookup failed')
}
