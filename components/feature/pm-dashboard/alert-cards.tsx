import { AlertTriangleIcon, MapPinIcon, TimerIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import type { PmDashboardData } from "@/lib/services/pm-dashboard"

type RedZoneProps = {
  redZone: PmDashboardData["redZone"]
}

function CelulaBadge({ celula }: { celula: string | null }) {
  return (
    <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
      {celula ?? "Sin célula"}
    </Badge>
  )
}

/**
 * Zona roja del bento — lo malo primero: M1 logins tardíos, M2 cambio de
 * ubicación y M6 baches por iniciativa. Cada card es una lista compacta
 * con su estado vacío ("sin alertas").
 */
export function RedZoneCards({ redZone }: RedZoneProps) {
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
      <Card className="border-destructive/25">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5 text-destructive">
            <AlertTriangleIcon className="size-4" aria-hidden />
            Logins tardíos (M1)
            {redZone.lateLogins.length > 0 ? (
              <Badge variant="destructive" className="ml-auto">
                {redZone.lateLogins.length}
              </Badge>
            ) : null}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {redZone.lateLogins.length === 0 ? (
            <p className="text-sm text-muted-foreground">Sin primeros ingresos tardíos.</p>
          ) : (
            redZone.lateLogins.map((row) => (
              <div key={`${row.personId}-${row.date}`} className="flex items-center justify-between gap-2 text-sm">
                <div className="min-w-0">
                  <p className="truncate font-medium text-foreground">{row.personName ?? row.personId}</p>
                  <p className="text-xs text-muted-foreground">
                    {row.date} · llegó {row.time}
                  </p>
                </div>
                <CelulaBadge celula={row.celula} />
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card className="border-amber-500/25">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5 text-amber-500">
            <MapPinIcon className="size-4" aria-hidden />
            Cambio de ubicación (M2)
            {redZone.locationChanges.length > 0 ? (
              <Badge className="ml-auto bg-amber-500 text-white">{redZone.locationChanges.length}</Badge>
            ) : null}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {redZone.locationChanges.length === 0 ? (
            <p className="text-sm text-muted-foreground">Sin cambios de ubicación.</p>
          ) : (
            redZone.locationChanges.map((row) => (
              <div key={row.personId} className="flex items-center justify-between gap-2 text-sm">
                <div className="min-w-0">
                  <p className="truncate font-medium text-foreground">{row.personName ?? row.personId}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    Ahora en {row.location ?? "—"} · previas: {row.previousLocations.join(", ") || "ninguna"}
                  </p>
                </div>
                <CelulaBadge celula={row.celula} />
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card className="border-destructive/25">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5 text-destructive">
            <TimerIcon className="size-4" aria-hidden />
            Baches por iniciativa (M6)
            {redZone.gaps.length > 0 ? (
              <Badge variant="destructive" className="ml-auto">
                {redZone.gaps.length}
              </Badge>
            ) : null}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {redZone.gaps.length === 0 ? (
            <p className="text-sm text-muted-foreground">Sin baches sobre el umbral.</p>
          ) : (
            redZone.gaps.map((gap) => (
              <div key={gap.taskId} className="flex items-center justify-between gap-2 text-sm">
                <p className="min-w-0 truncate font-medium text-foreground">{gap.title}</p>
                <div className="flex shrink-0 items-center gap-1.5">
                  <CelulaBadge celula={gap.celula} />
                  <span className="font-bold tabular-nums text-destructive">{gap.gapMinutes} min</span>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  )
}