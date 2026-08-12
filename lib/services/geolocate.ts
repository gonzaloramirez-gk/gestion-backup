/**
 * Best-effort IP geolocation via ipinfo.io (design D7).
 *
 * Rules: no-op without IPINFO_TOKEN; never throws; per-IP cache (24h);
 * private/loopback IPs are skipped (they are not geolocatable and would
 * only add noise in dev/tests). The callback route schedules this with
 * `after()` so login is never blocked by a third-party lookup.
 */
import { isIP } from "node:net"

const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const cache = new Map<string, { location: string | null; at: number }>()

/** RFC 1918/loopback/link-local families — nothing useful to geolocate. */
function isPrivateIp(ip: string): boolean {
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

/** "City, Region" label for an IP, or null when unavailable. Never throws. */
export async function geolocate(ip: string | null): Promise<string | null> {
  const token = process.env.IPINFO_TOKEN
  if (!ip || !token || isPrivateIp(ip)) return null

  const cached = cache.get(ip)
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.location

  try {
    const response = await fetch(`https://ipinfo.io/${encodeURIComponent(ip)}?token=${token}`, {
      signal: AbortSignal.timeout(3000),
      headers: { accept: "application/json" },
    })
    if (!response.ok) {
      cache.set(ip, { location: null, at: Date.now() })
      return null
    }
    const data = (await response.json()) as { city?: string; region?: string }
    const location = [data.city, data.region].filter(Boolean).join(", ") || null
    cache.set(ip, { location, at: Date.now() })
    return location
  } catch {
    cache.set(ip, { location: null, at: Date.now() })
    return null
  }
}
