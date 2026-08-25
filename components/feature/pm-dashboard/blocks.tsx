import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { MonoRoundedAreaChart } from "@/components/ui/mono-rounded-area"
import { MonoRoundedStackedBarChart } from "@/components/ui/mono-rounded-stacked-bar"
import { PmChart, PM_SEMANTIC } from "./mono-charts"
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

/** Etiqueta corta de fecha para ejes ("2026-08-12" → "08/12"). */
function dayLabel(dateISO: string): string {
  return dateISO.slice(5).replace("-", "/")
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
        {subtitle ? <p className="text-xs font-normal text-muted-foreground">{subtitle}</p> : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  )
}

function EmptyHint({ children }: { children: React.ReactNode }) {
  return <p className="py-8 text-center text-sm text-muted-foreground">{children}</p>
}

// ---------------------------------------------------------------------------
// Ingresos: on-time vs tarde por día (stacked-bar) + tasa por célula (bar)
// ---------------------------------------------------------------------------

export function IngresosBlock({ ingresos }: { ingresos: PmDashboardData["ingresos"] }) {
  return (
    <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
      <BlockCard
        title="Ingresos por día"
        subtitle="Primeros ingresos: a horario (≤ 09:25 ART) vs tarde. Re-ingresos no cuentan."
      >
        <MonoRoundedStackedBarChart
          data={ingresos.daily.map((d) => ({ date: dayLabel(d.date), onTime: d.onTime, late: d.late }))}
          xKey="date"
          series={[
            { key: "onTime", label: "A horario" },
            { key: "late", label: "Tarde" },
          ]}
          colors={[PM_SEMANTIC.onTime, PM_SEMANTIC.late]}
          height={240}
        />
      </BlockCard>
      <BlockCard title="Tardes por célula" subtitle="Porcentaje de primeros ingresos tardíos en el período.">
        {ingresos.byCelula.length === 0 ? (
          <EmptyHint>Sin ingresos en el período.</EmptyHint>
        ) : (
          <PmChart
            spec={{
              kind: "bar",
              data: ingresos.byCelula.map((c) => ({ label: c.celula ?? "Sin célula", value: c.latePct })),
            }}
            height={240}
          />
        )}
      </BlockCard>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Analítica de accesos: histograma horario (bar) + ubicaciones (donut)
// ---------------------------------------------------------------------------

export function AccessHourBlock({
  accessByHour,
  className,
}: {
  accessByHour: PmDashboardData["accessByHour"]
  className?: string
}) {
  return (
    <BlockCard
      title="Accesos por hora"
      subtitle="Volumen de accesos por hora ART del período (los re-ingresos cuentan)."
      className={className}
    >
      <PmChart
        spec={{
          kind: "bar",
          data: accessByHour.map((b) => ({ label: String(b.hour).padStart(2, "0"), value: b.count })),
        }}
        height={220}
      />
    </BlockCard>
  )
}

export function AccessGeoBlock({ accessByGeo }: { accessByGeo: PmDashboardData["accessByGeo"] }) {
  return (
    <BlockCard title="Accesos por ubicación" subtitle="Distribución geográfica de los accesos del período.">
      {accessByGeo.length === 0 ? (
        <EmptyHint>Sin accesos con ubicación en el período.</EmptyHint>
      ) : (
        <PmChart
          spec={{
            kind: "donut",
            data: accessByGeo.map((g) => ({ name: g.location, value: g.count })),
          }}
          height={220}
        />
      )}
    </BlockCard>
  )
}

// ---------------------------------------------------------------------------
// Tendencia de puntualidad: % de primeros ingresos a horario por día (línea)
// ---------------------------------------------------------------------------

export function PuntualidadTrendBlock({ ingresos }: { ingresos: PmDashboardData["ingresos"] }) {
  const points = ingresos.daily
    .filter((d) => d.onTime + d.late > 0)
    .map((d) => ({ label: dayLabel(d.date), value: Math.round((d.onTime / (d.onTime + d.late)) * 100) }))

  return (
    <BlockCard title="Tendencia de puntualidad" subtitle="Porcentaje de primeros ingresos a horario por día.">
      {points.length === 0 ? (
        <EmptyHint>Sin primeros ingresos en el período.</EmptyHint>
      ) : (
        <PmChart spec={{ kind: "line", data: points, colors: [PM_SEMANTIC.onTime] }} height={240} />
      )}
    </BlockCard>
  )
}

// ---------------------------------------------------------------------------
// Tareas diarias: asignadas / abiertas / sin abrir (áreas superpuestas)
// ---------------------------------------------------------------------------

export function TareasDiariasBlock({ tasksDaily }: { tasksDaily: PmDashboardData["tasksDaily"] }) {
  return (
    <BlockCard title="Tareas diarias" subtitle="Asignadas por día, abiertas al menos una vez y sin abrir.">
      <MonoRoundedAreaChart
        data={tasksDaily.map((d) => ({
          date: dayLabel(d.date),
          asignadas: d.assigned,
          abiertas: d.opened,
          "sin abrir": d.unopened,
        }))}
        xKey="date"
        series={[
          { key: "asignadas", label: "Asignadas" },
          { key: "abiertas", label: "Abiertas" },
          { key: "sin abrir", label: "Sin abrir" },
        ]}
        height={240}
      />
    </BlockCard>
  )
}

// ---------------------------------------------------------------------------
// Logs de acceso: lista plana cronológica de TODOS los entries (solo matched=1)
// ---------------------------------------------------------------------------

type FlatLogRow = {
  key: string
  person: string
  unmatched: boolean
  at: string
  ip: string | null
  location: string | null
}

/**
 * Lista plana de accesos: se aplana AccessLogGroup[] acá en la UI (design
 * pm-ui-revamp — el service sigue exponendo grupos); cada fila es UN entry
 * con hora/IP/ubicación. SIN badge ni contador de re-ingreso (métrica
 * descartada). Orden: más recientes primero (vista operativa).
 */
export function LogsBlock({ accessLogs }: { accessLogs: PmDashboardData["accessLogs"] }) {
  const rows: FlatLogRow[] = accessLogs
    .flatMap((group) =>
      group.entries.map((entry, i) => ({
        key: `${group.personId ?? group.email}-${entry.id}-${i}`,
        person: group.personName ?? group.email,
        unmatched: group.personId === null,
        at: entry.loggedInAt,
        ip: entry.ip,
        location: entry.location,
      })),
    )
    .sort((a, b) => b.at.localeCompare(a.at))

  return (
    <BlockCard
      title="Logs de acceso"
      subtitle="Todos los accesos emparejados del período, del más reciente al más viejo."
    >
      {rows.length === 0 ? (
        <EmptyHint>Sin accesos en el período.</EmptyHint>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Persona</TableHead>
              <TableHead>Hora</TableHead>
              <TableHead>IP</TableHead>
              <TableHead>Ubicación</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.key}>
                <TableCell className="font-medium text-foreground">
                  {row.person}
                  {row.unmatched ? <span className="ml-1 text-xs text-muted-foreground">(sin emparejar)</span> : null}
                </TableCell>
                <TableCell className="tabular-nums">{argTime(row.at)}</TableCell>
                <TableCell className="font-mono text-xs">{row.ip ?? "—"}</TableCell>
                <TableCell className="max-w-40 truncate text-muted-foreground">{row.location ?? "—"}</TableCell>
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
        <EmptyHint>Sin iniciativas con actividad en el período.</EmptyHint>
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
        <EmptyHint>Sin baches en el período.</EmptyHint>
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
