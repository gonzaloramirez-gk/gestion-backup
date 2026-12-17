import { ShieldAlertIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import type { IpRisk } from "@/lib/domain/ip-intel"

/**
 * Badge de la inteligencia de IP (migración 108): marca los accesos cuyo login
 * entró por VPN/proxy. `none` o sin dato no renderizan nada, así que se puede
 * colocar directo en una fila de log sin condicionales en el caller.
 *
 * `vpn` (detección explícita, proxy o Tor) va en ámbar — el mismo tono que usa
 * la señal "sin emparejar" de los logs de acceso; `suspicious` va en celeste.
 * Etiquetas en español, consistentes con el resto de los logs.
 */
export function IpRiskBadge({
  risk,
  isProxy,
  className,
}: {
  risk: IpRisk | null
  isProxy?: boolean | null
  className?: string
}) {
  if (risk !== "vpn" && risk !== "suspicious") return null
  const label = risk === "vpn" ? (isProxy ? "proxy" : "VPN") : "conexión sospechosa"
  return (
    <Badge
      variant="outline"
      className={cn(
        "gap-1",
        risk === "vpn"
          ? "border-amber-500/40 text-amber-600 dark:text-amber-400"
          : "border-sky-500/40 text-sky-600 dark:text-sky-400",
        className,
      )}
      title="Verificación de IP del login (IPinfo + ipwho.is + IPLogs)"
    >
      <ShieldAlertIcon className="size-3" aria-hidden />
      {label}
    </Badge>
  )
}
