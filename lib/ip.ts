/**
 * IP canonicalization for login/tracking logs.
 *
 * The same client address can arrive in many textual forms — expanded vs
 * compressed IPv6, mixed-case hex, surrounding brackets, or an IPv4-mapped
 * `::ffff:x.x.x.x` — which would silently defeat exact string equality in
 * the IP-change detector and in the PM dashboard's IP search. Every captured
 * IP is normalized to one canonical form before it is persisted so that
 * "the same address" always matches itself.
 */
import { isIP } from "node:net"

/** Canonical form of an IP string, or null when it is not a valid IP. */
export function normalizeIp(ip: string | null | undefined): string | null {
  if (!ip) return null
  let value = ip.trim()
  // Proxies sometimes forward a bracketed IPv6: "[2001:db8::1]".
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1)
  // Strip a zone id ("fe80::1%eth0"); link-local is excluded from
  // geolocation anyway, but the id would make the address unstable.
  const zone = value.indexOf("%")
  if (zone !== -1) value = value.slice(0, zone)

  const version = isIP(value)
  if (version === 4) return value
  if (version === 6) return canonicalIpv6(value)
  return null
}

/**
 * RFC 1918 / loopback / link-local: direcciones sin utilidad para geolocalizar
 * o para consultar a un proveedor de inteligencia de IP.
 *
 * Vive acá y NO en `lib/domain/` a propósito: `lib/domain/*` es cero-deps y
 * client-safe por contrato (REQ-CC-001), y esto necesita `node:net`.
 */
export function isPrivateIp(ip: string): boolean {
  if (ip === "::1" || ip === "127.0.0.1") return true
  const version = isIP(ip)
  if (version === 4) {
    const [a, b] = ip.split(".").map(Number)
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    return false
  }
  if (version === 6) {
    // fc00::/7 (ULA) and fe80::/10 (link-local).
    return /^f[cd]/i.test(ip) || /^fe[89ab]/i.test(ip)
  }
  return true
}

/**
 * One canonical IPv6 string: lowercase hex, no leading zeros per group, the
 * longest zero run (leftmost on a tie) recompressed with "::". IPv4-mapped
 * forms ("::ffff:1.2.3.4") collapse to plain IPv4 so an IPv4 connection and
 * a NAT64-mapped one share the same identity.
 */
function canonicalIpv6(input: string): string {
  let value = expandEmbeddedIpv4(input)

  const at = value.indexOf("::")
  const left = at === -1 ? value : value.slice(0, at)
  const right = at === -1 ? "" : value.slice(at + 2)

  const leftGroups = parseHextets(left)
  const rightGroups = parseHextets(right)
  if (leftGroups === null || rightGroups === null) return input
  const zeros = 8 - leftGroups.length - rightGroups.length
  if (zeros < 0) return input

  const groups = [...leftGroups, ...new Array<number>(zeros).fill(0), ...rightGroups]

  // RFC 4291 IPv4-mapped: ::ffff:a.b.c.d → the dotted-quad form.
  if (groups[5] === 0xffff && groups.slice(0, 5).every((g) => g === 0)) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".")
  }

  const hex = groups.map((g) => g.toString(16))

  const run = longestZeroRun(hex)
  if (run.length >= 2) {
    const head = hex.slice(0, run.start).join(":")
    const tail = hex.slice(run.start + run.length).join(":")
    return `${head}::${tail}`
  }
  return hex.join(":")
}

/** Expand a dotted-quad tail into two hextets: "::ffff:1.2.3.4" → "::ffff:102:304". */
function expandEmbeddedIpv4(value: string): string {
  const dot = value.indexOf(".")
  if (dot === -1) return value
  const lastColon = value.lastIndexOf(":")
  const quad = value.slice(lastColon + 1).split(".").map(Number)
  if (quad.length !== 4 || quad.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return value
  const hextets = [quad[0] * 256 + quad[1], quad[2] * 256 + quad[3]].map((n) => n.toString(16))
  return `${value.slice(0, lastColon + 1)}${hextets.join(":")}`
}

function parseHextets(side: string): number[] | null {
  if (side === "") return []
  const groups = side.split(":")
  const out: number[] = []
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null
    out.push(parseInt(g, 16))
  }
  return out
}

/** Index and length of the longest run of zero groups (length >= 2, leftmost on a tie). */
function longestZeroRun(groups: string[]): { start: number; length: number } {
  let bestStart = -1
  let bestLength = 0
  let runStart = -1
  for (let i = 0; i <= groups.length; i++) {
    if (i < groups.length && groups[i] === "0") {
      if (runStart === -1) runStart = i
    } else if (runStart !== -1) {
      const length = i - runStart
      if (length > bestLength) {
        bestLength = length
        bestStart = runStart
      }
      runStart = -1
    }
  }
  return { start: bestStart, length: bestLength }
}
