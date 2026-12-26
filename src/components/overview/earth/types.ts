// IP2Location LITE DB11 is pinned to the version used for the accuracy A/B
// test. Mirrors serve the same npm artifact; the worker tries them in order.
const IP2LOCATION_PACKAGE = 'ip2location-lite-db11@1.0.1/ip2location-lite-db11.mmdb.gz'

export const IP2LOCATION_CITY_URLS = [
  `https://cdn.jsdelivr.net/npm/${IP2LOCATION_PACKAGE}`,
  `https://fastly.jsdelivr.net/npm/${IP2LOCATION_PACKAGE}`,
  `https://gcore.jsdelivr.net/npm/${IP2LOCATION_PACKAGE}`,
  `https://testingcf.jsdelivr.net/npm/${IP2LOCATION_PACKAGE}`,
  `https://unpkg.com/${IP2LOCATION_PACKAGE}`,
] as const
export const IP2LOCATION_COMPRESSED_BYTES = 44_503_128
export const IP2LOCATION_STORED_BYTES = 91_996_012

export type EarthEndpointRole = 'origin' | 'destination'

export interface EarthLocation {
  ip: string
  latitude: number
  longitude: number
  city: string
  country: string
}

export interface EarthManualOrigin {
  name: string
  latitude: number | null
  longitude: number | null
}

export const isValidEarthManualOrigin = (
  origin: EarthManualOrigin | null | undefined,
): origin is EarthManualOrigin & { latitude: number; longitude: number } =>
  origin != null &&
  typeof origin.name === 'string' &&
  origin.latitude !== null &&
  origin.longitude !== null &&
  Number.isFinite(origin.latitude) &&
  Number.isFinite(origin.longitude) &&
  origin.latitude >= -90 &&
  origin.latitude <= 90 &&
  origin.longitude >= -180 &&
  origin.longitude <= 180

export interface EarthHostTraffic {
  host: string
  downloaded: number
}

export interface EarthRoute {
  key: string
  path: Array<EarthLocation & { role: EarthEndpointRole }>
  connections: number
  upload: number
  download: number
  topHosts: EarthHostTraffic[]
}

export interface EarthEndpointInfo {
  city: string
  country: string
  role: EarthEndpointRole
  connections: number
  topHosts: EarthHostTraffic[]
}

export type GeoDatabaseStatus =
  'checking' | 'idle' | 'loading-cache' | 'downloading' | 'ready' | 'error'

export type GeoDatabaseError =
  'space' | 'network' | 'decompress' | 'invalid' | 'storage' | 'unsupported' | 'unknown'

export type GeoWorkerRequest =
  | { type: 'init' }
  | { type: 'download' }
  | { type: 'cancel' }
  | { type: 'lookup'; id: number; ips: string[]; locale: string }

export type GeoWorkerResponse =
  | {
      type: 'status'
      status: GeoDatabaseStatus
      received?: number
      total?: number
      error?: GeoDatabaseError
      recoveredCorruptCache?: boolean
    }
  | { type: 'lookup'; id: number; locations: Record<string, EarthLocation | null> }
