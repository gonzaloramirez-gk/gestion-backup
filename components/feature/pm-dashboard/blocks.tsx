import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { DashboardChart, type ChartSpec } from "./chart-kit"
import type { PmDashboardData } from "@/lib/services/pm-dashboard"

/** Hora ART (HH:MM) de un ISO — misma TZ que el server (sin DST). */
const argTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Argentina/Buenos_Aires",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})

function argTime(iso: string): string {
  return argTimeFormatter.format(new Date(iso))
}

function CelulaBadge({ celula }: { celula: string | null }) {
  return (
    <Badge variant="outline" className="font-normal text-muted-foreground">
      {celula ?? "Sin célula"}
    </Badge>
  )
}

function BlockCard({
  title,
  subtitle,
  children,
  className,
}: {
  title: string
  subtitle?: string
  children: React.ReactNode
  className?: string
}) {
  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {subtitle ? <p className="text-xs text-muted-foreground">{subtitle}</p> : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Ingresos: on-time vs tarde por día (stacked-bar) + tasa por célula (ranking)
// ---------------------------------------------------------------------------

export function IngresosBlock({ ingresos }: { ingresos: PmDashboardData["ingresos"] }) {
  const dailySpec: ChartSpec = {
    kind: "stacked-bar",
    data: ingresos.daily.map((d) => ({ date: d.date, onTime: d.onTime, late: d.late })),
    xKey: "date",
    series: [
      { key: "onTime", label: "A horario", color: "#22c55e" },
      { key: "late", label: "Tarde", color: "#ef4444" },
    ],
  }
  const tasaSpec: ChartSpec = {
    kind: "bar-ranking",
    data: ingresos.byCelula.map((c) => ({ label: c.celula ?? "Sin célula", value: c.latePct })),
    color: "#f59e0b",
  }

  return (
    <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
      <BlockCard title="Ingresos por día" subtitle="Primeros ingresos: a horario (≤ 09:25 ART) vs tarde. Re-ingresos no cuentan.">
        <DashboardChart spec={dailySpec} />
      </BlockCard>
      <BlockCard title="Tasa de tardes por célula" subtitle="Porcentaje de primeros ingresos tardíos en el período.">
        {ingresos.byCelula.length === 0 ? (
          <p className="text-sm text-muted-foreground">Sin ingresos en el período.</p>
        ) : (
          <DashboardChart spec={tasaSpec} />
        )}
      </BlockCard>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tareas diarias: asignadas / abiertas / sin abrir (area)
// ---------------------------------------------------------------------------

export function TareasDiariasBlock({ tasksDaily }: { tasksDaily: PmDashboardData["tasksDaily"] }) {
  const spec: ChartSpec = {
    kind: "area",
    data: tasksDaily.map((d) => ({ date: d.date, assigned: d.assigned, opened: d.opened, unopened: d.unopened })),
    xKey: "date",
    series: [
      { key: "assigned", label: "Asignadas", color: "#3b82f6" },
      { key: "opened", label: "Abiertas", color: "#22c55e" },
      { key: "unopened", label: "Sin abrir", color: "#f59e0b" },
    ],
  }
  return (
    <BlockCard title="Tareas diarias" subtitle="Asignadas por día, abiertas al menos una vez y sin abrir.">
      <DashboardChart spec={spec} />
    </BlockCard>
  )
}

// ---------------------------------------------------------------------------
// Logs de acceso: persona, hora, IP, ubicación y re-ingresos (solo matched=1)
// ---------------------------------------------------------------------------

export function LogsBlock({ accessLogs }: { accessLogs: PmDashboardData["accessLogs"] }) {
  return (
    <BlockCard title="Logs de acceso" subtitle="Solo accesos emparejados (matched=1); sin emparejar no sirve en esta vista.">
      {accessLogs.length === 0 ? (
        <p className="text-sm text-muted-foreground">Sin accesos en el período.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Persona</TableHead>
              <TableHead>Hora</TableHead>
              <TableHead>IP</TableHead>
              <TableHead>Ubicación</TableHead>
              <TableHead className="text-right">Re-ingresos</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {accessLogs.map((group) => (
              <TableRow key={group.personId ?? group.email}>
                <TableCell className="font-medium text-foreground">
                  {group.personName ?? group.email}
                  {group.personId === null ? <span className="ml-1 text-xs text-muted-foreground">(sin emparejar)</span> : null}
                </TableCell>
                <TableCell className="tabular-nums">{argTime(group.first.loggedInAt)}</TableCell>
                <TableCell className="font-mono text-xs">{group.first.ip ?? "—"}</TableCell>
                <TableCell className="max-w-40 truncate text-muted-foreground">{group.first.location ?? "—"}</TableCell>
                <TableCell className="text-right">
                  {group.total > 1 ? <Badge variant="secondary">{group.total - 1}</Badge> : <span className="text-xs text-muted-foreground">—</span>}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </BlockCard>
  )
}

// ---------------------------------------------------------------------------
// Iniciativas: tasks con planilla y su done por día
// ---------------------------------------------------------------------------

export function IniciativasBlock({ iniciativas }: { iniciativas: PmDashboardData["iniciativas"] }) {
  return (
    <BlockCard title="Iniciativas" subtitle="Tareas con planilla vinculada y cantidad de 'done' por día.">
      {iniciativas.length === 0 ? (
        <p className="text-sm text-muted-foreground">Sin iniciativas con actividad en el período.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Iniciativa</TableHead>
              <TableHead>Célula</TableHead>
              <TableHead className="text-right">Done (período)</TableHead>
              <TableHead className="text-right">Último día</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {iniciativas.map((ini) => {
              const total = ini.doneByDay.reduce((sum, d) => sum + d.done, 0)
              const last = ini.doneByDay[ini.doneByDay.length - 1]
              return (
                <TableRow key={ini.taskId}>
                  <TableCell className="font-medium text-foreground">{ini.title}</TableCell>
                  <TableCell>
                    <CelulaBadge celula={ini.celula} />
                  </TableCell>
                  <TableCell className="text-right font-bold tabular-nums text-foreground">{total}</TableCell>
                  <TableCell className="text-right text-muted-foreground">
                    {last ? `${last.done} (${last.date})` : "—"}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}
    </BlockCard>
  )
}

// ---------------------------------------------------------------------------
// Baches agrupados por (día, tarea, célula)
// ---------------------------------------------------------------------------

export function BachesBlock({ baches }: { baches: PmDashboardData["baches"] }) {
  return (
    <BlockCard title="Baches agrupados" subtitle="Minutos sobre el umbral por día, tarea y célula.">
      {baches.length === 0 ? (
        <p className="text-sm text-muted-foreground">Sin baches en el período.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Fecha</TableHead>
              <TableHead>Tarea</TableHead>
              <TableHead>Célula</TableHead>
              <TableHead className="text-right">Minutos</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {baches.map((b, i) => (
              <TableRow key={`${b.date}-${b.taskId}-${i}`}>
                <TableCell className="tabular-nums text-muted-foreground">{b.date}</TableCell>
                <TableCell className="font-medium text-foreground">{b.title}</TableCell>
                <TableCell>
                  <CelulaBadge celula={b.celula} />
                </TableCell>
                <TableCell className="text-right font-bold tabular-nums text-destructive">
                  {Math.round(b.gapSeconds / 60)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </BlockCard>
  )
}