/**
 * Inteligencia de IP — núcleo PURO (cero I/O y cero dependencias de Node, tal
 * como exige el barrel `lib/domain` — REQ-CC-001: seguro de importar desde un
 * componente cliente).
 *
 * Combina lo que aportan dos proveedores de geolocalización (IPinfo e
 * ipwho.is, consultados EN PARALELO) con el veredicto de VPN/proxy de IPLogs
 * y deriva la clasificación final `IpRisk`. Todo lo que se decide acá es
 * determinístico y testeable sin red; el fetch y el cache por IP viven en
 * `lib/services/ip-intel.ts`, y la detección de IPs privadas (que sí necesita
 * `node:net`) en `lib/ip.ts`.
 */

/** Niveles de riesgo, de menor a mayor. Solo `none` NO genera badge. */
export const IP_RISK_LEVELS = ["none", "suspicious", "vpn"] as const
export type IpRisk = (typeof IP_RISK_LEVELS)[number]

/**
 * Lo que aporta un proveedor de geolocalización de IP (IPinfo o ipwho.is):
 * país, ASN, organización/proveedor y `City, Region`. Los dos proveedores se
 * mapean a este mismo shape.
 */
export type IpinfoData = {
  country: string | null
  asn: string | null
  org: string | null
  /** Derivado de (`city, region`) - alimenta `geolocate`. */
  location: string | null
}

/** Lo que aporta IPLogs: veredicto de VPN/proxy más la traza de la consulta. */
export type IpLogsData = {
  isVpn: boolean
  isProxy: boolean
  verdict: string | null
  score: number | null
  confidence: number | null
  /** `type` de las señales que MATCHEARON (las evaluadas sin match no viajan). */
  signals: string[]
  requestId: string | null
}

/**
 * Resultado combinado de un login. `null` en un proveedor = no hubo dato.
 * `ipinfo` e `ipwhois` son los DOS proveedores de geolocalización: se piden
 * siempre en paralelo (no es fallback; cada uno guarda su resultado).
 */
export type IpIntel = {
  ipinfo: IpinfoData | null
  ipwhois: IpinfoData | null
  iplogs: IpLogsData | null
  risk: IpRisk
}

/** Veredictos de IPLogs que ya implican VPN por sí solos. */
const VPN_VERDICTS = new Set(["vpn_likely", "vpn_detected"])

/** Señal de IPLogs que implica salida por Tor. */
const TOR_SIGNAL = "tor_exit"

/**
 * Clasificación final combinada (S4 + S11):
 *   - `vpn`: `is_vpn`, `is_proxy`, veredicto `vpn_likely`/`vpn_detected`, o señal `tor_exit`.
 *   - `suspicious`: veredicto `suspicious` — el usuario pidió incluir este nivel.
 *   - `none`: cualquier otra cosa (incluye `clean` y la ausencia de dato).
 *
 * Nunca escala sin evidencia: `is_proxy` vive DENTRO de `ip_info` en la
 * respuesta de IPLogs y el caller ya lo aplana acá.
 */
export function classifyIpRisk(input: {
  isVpn: boolean
  isProxy: boolean
  verdict: string | null
  signals: readonly string[]
}): IpRisk {
  if (input.isVpn || input.isProxy) return "vpn"
  if (input.verdict !== null && VPN_VERDICTS.has(input.verdict)) return "vpn"
  if (input.signals.includes(TOR_SIGNAL)) return "vpn"
  if (input.verdict === "suspicious") return "suspicious"
  return "none"
}

/** ¿Merece badge/notificación? (S9/S11: `suspicious` y `vpn` sí, `none` no). */
export function shouldAlertRisk(risk: IpRisk): boolean {
  return risk !== "none"
}

/**
 * "AS15169 Google LLC" → `{ asn: "AS15169", org: "Google LLC" }`. IPinfo
 * devuelve ASN y proveedor juntos en `org`; se separan para persistir cada
 * dato por su nombre (S2: país, ASN y proveedor).
 */
export function splitOrg(org: string | null | undefined): { asn: string | null; org: string | null } {
  const value = org?.trim()
  if (!value) return { asn: null, org: null }
  const match = /^(AS\d+)\s+(.*)$/i.exec(value)
  if (!match) return { asn: null, org: value }
  return { asn: match[1].toUpperCase(), org: match[2].trim() || null }
}

/** Etiqueta "City, Region" a partir de las partes de IPinfo, o null. */
export function formatLocation(city: unknown, region: unknown): string | null {
  const parts = [city, region].filter((p): p is string => typeof p === "string" && p.trim() !== "")
  return parts.length > 0 ? parts.join(", ") : null
}
