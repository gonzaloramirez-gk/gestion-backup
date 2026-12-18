import { cn } from "@/lib/utils"

/**
 * Filas compactas con el resultado de los DOS proveedores de geolocalización
 * del login (IPinfo arriba, ipwho.is abajo; consultados en paralelo desde
 * 2026-12-17) para las superficies que muestran la IP del acceso. Cada fila
 * lleva su resumen a la izquierda y el número de IP a la derecha.
 *
 * Pinta una fila por proveedor —aunque no haya dato ("sin dato")— mientras
 * haya al menos un campo para mostrar. Si ambos proveedores están vacíos (logs
 * viejos sin intel) no renderiza nada.
 */
export type IpProviderLog = {
  /** IP del login — la misma que se consultó a ambos proveedores, va a la derecha. */
  ip?: string | null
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

function ProviderRow({ name, data, ip }: { name: string; data: ProviderData; ip: string }) {
  return (
    <span className="flex w-full items-center justify-between gap-2">
      <span className="min-w-0">
        <span className="font-medium text-foreground/70">{name}:</span> {summaryOf(data)}
      </span>
      <span className="shrink-0 tabular-nums">
        <span className="sr-only">IP </span>
        {ip}
      </span>
    </span>
  )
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
  const ip = log.ip?.trim() || "—"
  return (
    <span
      className={cn(
        "flex w-full flex-col gap-0.5 text-[11px] leading-snug text-muted-foreground",
        className,
      )}
    >
      <ProviderRow name="IPinfo" data={ipinfo} ip={ip} />
      <ProviderRow name="ipwho.is" data={ipwhois} ip={ip} />
    </span>
  )
}
