/**
 * Best-effort IP geolocation (design D7).
 *
 * Desde la migración 108 esto es una vista DELGADA sobre
 * `lib/services/ip-intel.ts`: la consulta a IPinfo (con su cache por IP) vive
 * ahí, así que un mismo login no paga dos veces al proveedor cuando además se
 * pide el veredicto de VPN/proxy.
 *
 * Contrato INTACTO con la versión previa: devuelve "City, Region" o null,
 * es no-op sin `IPINFO_TOKEN`, nunca lanza y saltea IPs privadas/loopback. El
 * callback lo agenda con `after()` para que el login nunca se bloquee.
 *
 * Única diferencia de comportamiento (interna, no del valor devuelto): el
 * cache negativo bajó de 24h a 5 minutos, así un fallo transitorio de IPinfo
 * ya no deja la location vacía durante un día completo.
 */
import { ipinfoFor } from "@/lib/services/ip-intel"

/** "City, Region" label for an IP, or null when unavailable. Never throws. */
export async function geolocate(ip: string | null): Promise<string | null> {
  const info = await ipinfoFor(ip)
  return info?.location ?? null
}
