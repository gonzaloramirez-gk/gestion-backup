/**
 * Inteligencia de IP para el login (S1–S8) — capa de I/O.
 *
 * Junta tres proveedores y los combina:
 *   * IPinfo (`ipinfo.io`) → país, ASN, organización y la location que ya
 *     consumía `geolocate`. No-op sin `IPINFO_TOKEN` (mismo contrato previo).
 *   * ipwho.is (`ipwho.is/<ip>`) → SEGUNDO proveedor de geolocalización
 *     (2026-12-17): endpoint público sin key, se mapea al mismo shape
 *     `IpinfoData`. Se consulta SIEMPRE EN PARALELO con IPinfo (no es
 *     fallback): si uno cae, el otro igual dio su dato.
 *   * IPLogs (`https://iplogs.com/v1/check`) → veredicto de VPN/proxy. Es un
 *     endpoint público: NO lleva credenciales ni API key, así que no hay nada
 *     que exponer (S7).
 *
 * Reglas de la casa, heredadas de `geolocate.ts`:
 *   - nunca lanza (todo `try/catch`, devuelve `null`),
 *   - cache por IP (S6) para no repetir consultas,
 *   - IPs privadas/loopback salteadas (no son consultables y solo meten ruido),
 *   - timeout corto y siempre dentro del `after()` del callback → el login
 *     nunca se bloquea esperando a un tercero (S1/S8).
 *
 * Diferencia deliberada con el `geolocate` original: el cache NEGATIVO dura 5
 * minutos en vez de 24h. Un fallo transitorio del proveedor no debe dejar el
 * login sin señal por un día entero; el cache positivo sí sigue siendo 24h.
 */
import {
  classifyIpRisk,
  formatLocation,
  splitOrg,
  type IpIntel,
  type IpLogsData,
  type IpinfoData,
} from "@/lib/domain/ip-intel"
import { isPrivateIp } from "@/lib/ip"

/** TTL del cache positivo por IP: 24h. */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
/** TTL del cache negativo: corto, para no martillar un proveedor caído. */
const ERROR_TTL_MS = 5 * 60 * 1000
/** Techo de entradas por cache — el proceso puede vivir días; evita crecer sin límite. */
const MAX_CACHE_ENTRIES = 5000

/**
 * IPLogs corre SONDEOS ACTIVOS (HTTP CONNECT, OpenVPN stealth, DTLS…) y su doc
 * reconoce un tope de 8s del prober; en la práctica una IP de datacenter tarda
 * ~11s — medido 2026-10-16 contra 140.174.187.15: 11s. Con un timeout corto la
 * llamada se aborta SIEMPRE y el login queda clasificado `none`: ese fue el bug
 * reportado (sin badge y sin notificación). El valor cubre el peor caso real
 * con margen, y la latencia no la paga nadie porque todo corre en el `after()`
 * del callback y el cache por IP la amortiza a un solo login por IP cada 24h.
 */
const IPLOGS_TIMEOUT_MS = 15000
/** IPinfo responde en milisegundos; 5s es margen de sobra y corre en paralelo. */
const IPINFO_TIMEOUT_MS = 5000
/** ipwho.is (segundo proveedor, en paralelo con IPinfo): mismo margen. */
const IPWHOIS_TIMEOUT_MS = 5000

type CacheEntry<T> = { value: T | null; at: number }

const ipinfoCache = new Map<string, CacheEntry<IpinfoData>>()
const ipwhoisCache = new Map<string, CacheEntry<IpinfoData>>()
const iplogsCache = new Map<string, CacheEntry<IpLogsData>>()

type CacheLookup<T> = { hit: true; value: T | null } | { hit: false }

function cacheGet<T>(cache: Map<string, CacheEntry<T>>, key: string): CacheLookup<T> {
  const entry = cache.get(key)
  if (!entry) return { hit: false }
  const ttl = entry.value === null ? ERROR_TTL_MS : CACHE_TTL_MS
  if (Date.now() - entry.at >= ttl) {
    cache.delete(key)
    return { hit: false }
  }
  return { hit: true, value: entry.value }
}

function cacheSet<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T | null): void {
  if (!cache.has(key) && cache.size >= MAX_CACHE_ENTRIES) {
    // Evicción FIFO: `Map` preserva el orden de inserción.
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { value, at: Date.now() })
}

/** GET a IPinfo. `null` sin token, sin `ok` o ante cualquier fallo. */
async function fetchIpinfo(ip: string): Promise<IpinfoData | null> {
  const token = process.env.IPINFO_TOKEN
  if (!token) return null
  try {
    const response = await fetch(`https://ipinfo.io/${encodeURIComponent(ip)}?token=${token}`, {
      signal: AbortSignal.timeout(IPINFO_TIMEOUT_MS),
      headers: { accept: "application/json" },
    })
    if (!response.ok) return null
    const data = (await response.json()) as { city?: unknown; region?: unknown; country?: unknown; org?: unknown }
    const { asn, org } = splitOrg(typeof data.org === "string" ? data.org : null)
    return {
      country: typeof data.country === "string" && data.country !== "" ? data.country : null,
      asn,
      org,
      location: formatLocation(data.city, data.region),
    }
  } catch {
    return null
  }
}

/**
 * Aplana la respuesta de ipwho.is al shape `IpinfoData` (segundo proveedor
 * de geolocalización, en paralelo con IPinfo).
 * Defensivo: payload de tercero. `country` usa `country_code` (2 letras, igual
 * que IPinfo) con fallback al nombre; `asn` se normaliza a "AS<n>"; `org` sale
 * de `connection.org` (o `isp`); `location` de city/region. Sin ningún campo
 * útil (o `success: false`) → null, para no cachear una respuesta vacía 24h.
 */
export function toIpwhoisData(raw: unknown): IpinfoData | null {
  if (typeof raw !== "object" || raw === null) return null
  const body = raw as Record<string, unknown>
  if (body.success === false) return null
  const country =
    typeof body.country_code === "string" && body.country_code.trim() !== ""
      ? body.country_code.trim().toUpperCase()
      : typeof body.country === "string" && body.country.trim() !== ""
        ? body.country.trim()
        : null
  const city = typeof body.city === "string" && body.city.trim() !== "" ? body.city.trim() : undefined
  const region = typeof body.region === "string" && body.region.trim() !== "" ? body.region.trim() : undefined
  const location = formatLocation(city, region)
  const connection =
    typeof body.connection === "object" && body.connection !== null
      ? (body.connection as Record<string, unknown>)
      : {}
  const asnRaw = connection.asn
  let asn: string | null = null
  if (typeof asnRaw === "number" && Number.isFinite(asnRaw)) asn = `AS${Math.trunc(asnRaw)}`
  else if (typeof asnRaw === "string") {
    const value = asnRaw.trim()
    if (/^\d+$/.test(value)) asn = `AS${value}`
    else if (/^AS\d+$/i.test(value)) asn = value.toUpperCase()
  }
  const org =
    typeof connection.org === "string" && connection.org.trim() !== ""
      ? connection.org.trim()
      : typeof connection.isp === "string" && connection.isp.trim() !== ""
        ? connection.isp.trim()
        : null
  if (country === null && location === null && asn === null && org === null) return null
  return { country, asn, org, location }
}

/** GET a ipwho.is (público, sin credenciales). `null` ante cualquier fallo. */
async function fetchIpwhois(ip: string): Promise<IpinfoData | null> {
  try {
    const response = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
      signal: AbortSignal.timeout(IPWHOIS_TIMEOUT_MS),
      headers: { accept: "application/json" },
    })
    if (!response.ok) return null
    return toIpwhoisData(await response.json())
  } catch {
    return null
  }
}

/**
 * Aplana la respuesta de IPLogs al shape del dominio. Defensivo a propósito:
 * el payload es de un tercero y `is_proxy` viene DENTRO de `ip_info`.
 */
export function toIpLogsData(raw: unknown): IpLogsData | null {
  if (typeof raw !== "object" || raw === null) return null
  const body = raw as Record<string, unknown>
  const info =
    typeof body.ip_info === "object" && body.ip_info !== null ? (body.ip_info as Record<string, unknown>) : {}
  const signals = Array.isArray(body.signals)
    ? body.signals
        .map((s) => (typeof s === "object" && s !== null ? (s as Record<string, unknown>) : null))
        .filter((s): s is Record<string, unknown> => s !== null && s.matched === true && typeof s.type === "string")
        .map((s) => s.type as string)
    : []
  return {
    isVpn: body.is_vpn === true || info.is_vpn === true,
    isProxy: info.is_proxy === true,
    verdict: typeof body.verdict === "string" ? body.verdict : null,
    score: typeof body.score === "number" ? body.score : null,
    confidence: typeof body.confidence === "number" ? body.confidence : null,
    signals,
    requestId: typeof body.request_id === "string" ? body.request_id : null,
  }
}

/** POST a IPLogs (público, sin credenciales). `null` ante cualquier fallo. */
async function fetchIpLogs(ip: string, userAgent: string | null): Promise<IpLogsData | null> {
  try {
    const response = await fetch("https://iplogs.com/v1/check", {
      method: "POST",
      signal: AbortSignal.timeout(IPLOGS_TIMEOUT_MS),
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(userAgent ? { ip, user_agent: userAgent } : { ip }),
    })
    if (!response.ok) return null
    return toIpLogsData(await response.json())
  } catch {
    return null
  }
}

/**
 * Datos de IPinfo cacheados por IP. Lo usa `geolocate()` para no duplicar la
 * llamada al proveedor cuando el mismo login ya pidió la intel completa.
 */
export async function ipinfoFor(ip: string | null): Promise<IpinfoData | null> {
  if (!ip || !process.env.IPINFO_TOKEN || isPrivateIp(ip)) return null
  const cached = cacheGet(ipinfoCache, ip)
  if (cached.hit) return cached.value
  const value = await fetchIpinfo(ip)
  cacheSet(ipinfoCache, ip, value)
  return value
}

/**
 * Datos de ipwho.is cacheados por IP (segundo proveedor de geolocalización,
 * 2026-12-17). Se consulta en paralelo con IPinfo, no como fallback. Endpoint
 * público sin credenciales: no depende de `IPINFO_TOKEN`.
 */
async function ipwhoisFor(ip: string | null): Promise<IpinfoData | null> {
  if (!ip || isPrivateIp(ip)) return null
  const cached = cacheGet(ipwhoisCache, ip)
  if (cached.hit) return cached.value
  const value = await fetchIpwhois(ip)
  cacheSet(ipwhoisCache, ip, value)
  return value
}

/** Veredicto de IPLogs cacheado por IP (el `user_agent` no participa del cache). */
export async function iplogsFor(ip: string | null, userAgent: string | null): Promise<IpLogsData | null> {
  if (!ip || isPrivateIp(ip)) return null
  const cached = cacheGet(iplogsCache, ip)
  if (cached.hit) return cached.value
  const value = await fetchIpLogs(ip, userAgent)
  cacheSet(iplogsCache, ip, value)
  return value
}

/**
 * Intel combinada de un login. `null` cuando no hay nada que registrar (IP
 * ausente, privada, o los tres proveedores sin dato). Consulta IPinfo,
 * ipwho.is e IPLogs EN PARALELO; cada uno tiene su propio cache y su propio
 * fallo. Si uno cae, los otros igual entregan su dato.
 */
export async function lookupIpIntel(ip: string | null, userAgent: string | null): Promise<IpIntel | null> {
  if (!ip || isPrivateIp(ip)) return null
  const [ipinfo, ipwhois, iplogs] = await Promise.all([
    ipinfoFor(ip),
    ipwhoisFor(ip),
    iplogsFor(ip, userAgent),
  ])
  if (!ipinfo && !ipwhois && !iplogs) return null
  const risk = iplogs
    ? classifyIpRisk({
        isVpn: iplogs.isVpn,
        isProxy: iplogs.isProxy,
        verdict: iplogs.verdict,
        signals: iplogs.signals,
      })
    : "none"
  return { ipinfo, ipwhois, iplogs, risk }
}

/** Solo tests: limpia los caches en memoria. */
export function resetIpIntelCache(): void {
  ipinfoCache.clear()
  ipwhoisCache.clear()
  iplogsCache.clear()
}
