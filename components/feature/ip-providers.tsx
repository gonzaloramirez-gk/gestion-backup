import { cn } from "@/lib/utils"

/**
 * Línea compacta con el resultado de los DOS proveedores de geolocalización
 * del login (IPinfo + ipwho.is, consultados en paralelo desde 2026-12-17) para
 * las superficies que muestran la IP del acceso, junto a "location · IP".
 *
 * Pinta una entrada por proveedor —aunque no haya dato ("sin dato")— mientras
 * haya al menos un campo para mostrar. Si ambos proveedores están vacíos (logs
 * viejos sin intel) no renderiza nada.
 */
export type IpProviderLog = {
  /** IPinfo: location (columna `location`), país, ASN y organización. */
  location?: string | null
  ipCountry?: string | null
  ipAsn?: string | null
  ipOrg?: string | null
  /** ipwho.is: location, país, ASN y organización (migración 126). */
  ipwhoLocation?: string | null
  ipwhoCountry?: string | null
  ipwhoAsn?: string | null
  ipwhoOrg?: string | null
}

type ProviderData = {
  location: string | null
  country: string | null
  asn: string | null
  org: string | null
}

function summaryOf(data: ProviderData): string {
  const parts: string[] = []
  if (data.location) parts.push(data.location)
  if (data.country) parts.push(`(${data.country})`)
  const net = [data.org, data.asn]
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .join(" · ")
  if (net) parts.push(net)
  return parts.length > 0 ? parts.join(" ") : "sin dato"
}

function hasData(data: ProviderData): boolean {
  return Boolean(data.location || data.country || data.asn || data.org)
}

export function IpProvidersLine({ log, className }: { log: IpProviderLog; className?: string }) {
  const ipinfo: ProviderData = {
    location: log.location ?? null,
    country: log.ipCountry ?? null,
    asn: log.ipAsn ?? null,
    org: log.ipOrg ?? null,
  }
  const ipwhois: ProviderData = {
    location: log.ipwhoLocation ?? null,
    country: log.ipwhoCountry ?? null,
    asn: log.ipwhoAsn ?? null,
    org: log.ipwhoOrg ?? null,
  }
  if (!hasData(ipinfo) && !hasData(ipwhois)) return null
  return (
    <span
      className={cn(
        "inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-snug text-muted-foreground",
        className,
      )}
    >
      <span>
        <span className="font-medium text-foreground/70">IPinfo:</span> {summaryOf(ipinfo)}
      </span>
      <span aria-hidden className="text-foreground/25">
        ·
      </span>
      <span>
        <span className="font-medium text-foreground/70">ipwho.is:</span> {summaryOf(ipwhois)}
      </span>
    </span>
  )
}
