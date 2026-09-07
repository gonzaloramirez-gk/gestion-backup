import { useState } from "react"
import { ChevronLeftIcon, ChevronRightIcon, SearchIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { MonoRoundedAreaChart } from "@/components/ui/mono-rounded-area"
import { MonoRoundedStackedBarChart } from "@/components/ui/mono-rounded-stacked-bar"
import { AccessDayDialog } from "./detail-dialogs"
import { PmChart, PM_SEMANTIC } from "./mono-charts"
import type { PmDashboardData } from "@/lib/services/pm-dashboard"

const PAGE_SIZE = 8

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

/**
 * Jornada ART de un ISO — la app corta el día a las 12:00 UTC (09:00 ART),
 * misma convención que login-logs/hasEarlierLoginToday: restar 12h al ISO
 * y tomar la fecha.
 */
function artDayOf(iso: string): string {
  return new Date(new Date(iso).getTime() - 12 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/** "2026-08-25" → "lun 25 ago" para el selector de día. */
const dayFormatter = new Intl.DateTimeFormat("es-AR", {
  weekday: "short",
  day: "2-digit",
  month: "short",
  timeZone: "UTC",
})

function formatDay(dateISO: string): string {
  return dayFormatter.format(new Date(`${dateISO}T12:00:00Z`))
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
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <BlockCard
        title="Ingresos por día"
        subtitle="Primeros ingresos: a horario (≤ 09:30 ART) vs tarde. Re-ingresos no cuentan."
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

export function AccessGeoBlock({
  accessByGeo,
  accessByGeoPeople,
}: {
  accessByGeo: PmDashboardData["accessByGeo"]
  accessByGeoPeople: PmDashboardData["accessByGeoPeople"]
}) {
  const [selectedLocation, setSelectedLocation] = useState<string | null>(null)
  const people = accessByGeoPeople.find((g) => g.location === selectedLocation)?.people ?? []

  return (
    <>
      <BlockCard title="Accesos por ubicación" subtitle="Distribución geográfica de los accesos del período — click en una porción para ver quiénes son.">
        {accessByGeo.length === 0 ? (
          <EmptyHint>Sin accesos con ubicación en el período.</EmptyHint>
        ) : (
          <div className="cursor-pointer">
            <PmChart
            spec={{
              kind: "donut",
              data: accessByGeo.map((g) => ({ name: g.location, value: g.count })),
              onSegmentClick: (_segment, index) => {
                const location = accessByGeo[index]
                if (location) setSelectedLocation(location.location)
              },
            }}
            height={220}
          />
          </div>
        )}
      </BlockCard>

      <AlertDialog open={selectedLocation !== null} onOpenChange={(open) => { if (!open) setSelectedLocation(null) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{selectedLocation}</AlertDialogTitle>
            <AlertDialogDescription>
              Personas que accedieron desde esta ubicación en el período.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {people.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">Sin personas con acceso registrado.</p>
          ) : (
            <ul className="max-h-72 divide-y divide-foreground/5 overflow-y-auto pr-1">
              {people.map((person) => (
                <li key={person.personName} className="flex items-center gap-3 py-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                    {person.personName}
                  </span>
                  <CelulaBadge celula={person.celula} />
                </li>
              ))}
            </ul>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cerrar</AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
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
// Logs de acceso: primer acceso de CADA persona POR DÍA (matched=1),
// con navegación de día, buscador y paginado — todo client-side sobre
// accessLogs (el service sigue exponendo AccessLogGroup[]).
// ---------------------------------------------------------------------------

type FirstAccessRow = {
  key: string
  personId: string | null
  person: string
  email: string
  at: string
  artDay: string
  ip: string | null
  location: string | null
}

function buildFirstAccessRows(accessLogs: PmDashboardData["accessLogs"]): {
  rowsByDayDesc: { day: string; rows: FirstAccessRow[] }[]
  totalRows: number
} {
  // Primer acceso por (jornada ART, persona): conservamos el más temprano.
  const firstByKey = new Map<string, FirstAccessRow>()
  for (const group of accessLogs) {
    const person = group.personName ?? group.email
    for (const entry of group.entries) {
      const day = artDayOf(entry.loggedInAt)
      const key = `${day}|${group.personId ?? group.email.toLowerCase()}`
      const existing = firstByKey.get(key)
      if (!existing || entry.loggedInAt < existing.at) {
        firstByKey.set(key, {
          key: `${key}-${entry.id}`,
          personId: group.personId,
          person,
          email: group.email,
          at: entry.loggedInAt,
          artDay: day,
          ip: entry.ip,
          location: entry.location,
        })
      }
    }
  }

  const byDay = new Map<string, FirstAccessRow[]>()
  for (const row of firstByKey.values()) {
    const list = byDay.get(row.artDay)
    if (list) list.push(row)
    else byDay.set(row.artDay, [row])
  }
  const rowsByDayDesc = [...byDay.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([day, list]) => ({
      day,
      // Inverso: primero los que entraron MÁS TARDE (spec 2026-09).
      rows: list.sort((a, b) => b.at.localeCompare(a.at)),
    }))

  return { rowsByDayDesc, totalRows: firstByKey.size }
}

function initialsOf(name: string): string {
  return name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("")
}

/**
 * Logs de acceso operativos: un día a la vez, UNA fila por persona (su
 * PRIMER acceso/jornada), buscador por persona/IP/ubicación y paginado.
 * Click en una fila → respaldo: todos los accesos de esa persona ese día.
 */
export function LogsBlock({ accessLogs }: { accessLogs: PmDashboardData["accessLogs"] }) {
  const { rowsByDayDesc, totalRows } = buildFirstAccessRows(accessLogs)

  const [dayIndex, setDayIndex] = useState(0)
  const [query, setQuery] = useState("")
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<{ personId: string | null; person: string; day: string } | null>(null)

  if (totalRows === 0) {
    return (
      <BlockCard title="Primeros accesos" subtitle="Primer ingreso de cada persona por jornada.">
        <EmptyHint>Sin accesos en el período.</EmptyHint>
      </BlockCard>
    )
  }

  const safeIndex = Math.min(dayIndex, rowsByDayDesc.length - 1)
  const current = rowsByDayDesc[safeIndex]
  const queryLower = query.trim().toLowerCase()
  const filtered = queryLower
    ? current.rows.filter((row) =>
        [row.person, row.email, row.ip ?? "", row.location ?? ""].some((field) =>
          field.toLowerCase().includes(queryLower),
        ),
      )
    : current.rows

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const safePage = Math.min(page, pageCount - 1)
  const visible = filtered.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)

  const selectedEntries = (() => {
    if (!selected) return []
    const group = accessLogs.find(
      (g) => (g.personId ?? `email:${g.email.toLowerCase()}`) === (selected.personId ?? `email:${selected.person.toLowerCase()}`),
    )
    if (!group) return []
    return group.entries
      .filter((entry) => artDayOf(entry.loggedInAt) === selected.day)
      .sort((a, b) => a.loggedInAt.localeCompare(b.loggedInAt))
  })()

  return (
    <>
      <BlockCard
        title="Primeros accesos"
        subtitle="Primer ingreso de cada persona por jornada — click en una fila para ver sus accesos."
      >
        {/* Navegación de día + buscador */}
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8"
            aria-label="Día anterior"
            disabled={safeIndex >= rowsByDayDesc.length - 1}
            onClick={() => {
              setDayIndex(safeIndex + 1)
              setPage(0)
            }}
          >
            <ChevronLeftIcon className="size-4" aria-hidden />
          </Button>
          <span className="inline-flex min-w-28 items-center justify-center gap-1.5 text-sm font-semibold text-foreground">
            {formatDay(current.day)}
            <Badge variant="secondary" className="tabular-nums">
              {filtered.length}
            </Badge>
          </span>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8"
            aria-label="Día siguiente"
            disabled={safeIndex === 0}
            onClick={() => {
              setDayIndex(safeIndex - 1)
              setPage(0)
            }}
          >
            <ChevronRightIcon className="size-4" aria-hidden />
          </Button>
          <div className="relative ml-auto">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              type="search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setPage(0)
              }}
              placeholder="Persona, IP o ubicación…"
              aria-label="Buscar en accesos del día"
              className="h-8 w-56 pl-8 text-sm"
            />
          </div>
        </div>

        {filtered.length === 0 ? (
          <EmptyHint>Nadie coincide con “{query.trim()}” este día.</EmptyHint>
        ) : (
          <ul className="divide-y divide-foreground/5">
            {visible.map((row) => (
              <li key={row.key}>
                <button
                  type="button"
                  onClick={() =>
                    setSelected({ personId: row.personId, person: row.email, day: row.artDay })
                  }
                  className="flex w-full cursor-pointer items-center gap-3 rounded-xl px-1 py-2.5 text-left transition-colors hover:bg-muted/40"
                >
                  <span
                    className="flex size-9 shrink-0 items-center justify-center rounded-full bg-foreground/8 text-[11px] font-semibold text-foreground/80"
                    aria-hidden
                  >
                    {initialsOf(row.person)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-foreground">{row.person}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {row.ip ?? "—"}
                      <span className="mx-1.5 text-foreground/20">·</span>
                      {row.location ?? "—"}
                    </span>
                  </span>
                  <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                    {argTime(row.at)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {/* Paginado */}
        {pageCount > 1 || filtered.length !== totalRows ? (
          <div className="mt-3 flex items-center justify-between border-t border-foreground/5 pt-2.5">
            <p className="text-[11px] tabular-nums text-muted-foreground">
              Página {safePage + 1} de {pageCount} · {filtered.length} persona(s) este día
            </p>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5"
                disabled={safePage === 0}
                onClick={() => setPage(safePage - 1)}
              >
                <ChevronLeftIcon className="size-3.5" aria-hidden />
                Anterior
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5"
                disabled={safePage >= pageCount - 1}
                onClick={() => setPage(safePage + 1)}
              >
                Siguiente
                <ChevronRightIcon className="size-3.5" aria-hidden />
              </Button>
            </div>
          </div>
        ) : null}
      </BlockCard>

      <AccessDayDialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
        title={accessLogs.find((g) => g.personId === selected?.personId)?.personName ?? selected?.person ?? ""}
        subtitle={selected ? `Todos sus accesos del ${selected.day}` : undefined}
        entries={selectedEntries}
      />
    </>
  )
}

// ---------------------------------------------------------------------------
// Iniciativas: tasks con planilla y su done por día
// ---------------------------------------------------------------------------

export function IniciativasBlock({ iniciativas }: { iniciativas: PmDashboardData["iniciativas"] }) {
  return (
    <BlockCard title="Iniciativas" subtitle="Tareas en planilla y en plataforma — tareas realizadas hoy, ordenadas por actividad.">
      {iniciativas.length === 0 ? (
        <EmptyHint>Sin iniciativas con actividad en la fecha.</EmptyHint>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Iniciativa</TableHead>
              <TableHead className="text-right">Tareas hoy</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {iniciativas.map((ini) => (
              <TableRow key={ini.key}>
                <TableCell className="font-medium text-foreground">{ini.title}</TableCell>
                <TableCell className="text-right font-bold tabular-nums text-foreground">{ini.doneToday}</TableCell>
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
