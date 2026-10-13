import { BarChart3Icon } from "lucide-react"
import Link from "next/link"

import { PageHeader } from "@/components/layout/page-header"
import {
  AppleCard,
  AppleCardDescription,
  AppleCardHeader,
  AppleCardTitle,
} from "@/components/feature/card"
import { GroupedPicker } from "@/components/feature/analytics/grouped-picker"
import { InitiativeTimesArea } from "@/components/feature/analytics/times-area"
import { InitiativeTimesHero } from "@/components/feature/analytics/times-hero"
import { InitiativeTimesHourlyChart } from "@/components/feature/analytics/times-hourly-chart"
import { InitiativeTimesRanking } from "@/components/feature/analytics/times-ranking"
import { InitiativeTimesTable } from "@/components/feature/analytics/times-table"
import { UserTimesTable } from "@/components/feature/analytics/user-times-table"
import { Input } from "@/components/ui/input"
import { requireAuth } from "@/lib/auth-guard"
import { getInitiativeTimes, getUserTimes } from "@/lib/services/initiative-times"
import { getUserById } from "@/lib/db/repos/users"
import { listActiveInitiatives } from "@/lib/db/repos/initiatives"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { getAllTasks } from "@/lib/services/tasks"
import { addDays, resolveDateRange, todayISO } from "@/lib/domain/date"
import { cn } from "@/lib/utils"

export const metadata = {
  title: "Analíticas",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  searchParams: Promise<{
    task?: string
    schema?: string
    celula?: string
    desde?: string
    hasta?: string
    fecha?: string
    foco?: string
    usuario?: string
    cmp?: string
  }>
}

/** "YYYY-MM-DD" → "DD/MM" (labels del rango). */
function shortDate(iso: string): string {
  const [, month, day] = iso.split("-")
  return `${day}/${month}`
}

/**
 * Analíticas por fecha (S1–S10): dos focos — POR INICIATIVA (planilla o
 * plataforma, con el registro de usuarios, el desglose horario y el
 * comparativo de una célula/usuario contra el promedio) y POR USUARIO (su
 * división entre iniciativas, para quien trabaja en más de una). Todo acotado
 * al rango desde/hasta (default hoy) y server-first por URL.
 */
export default async function AnalyticsPage({ searchParams }: Props) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const params = await searchParams
  const range = resolveDateRange(params)
  const focoUsuario = params.foco === "usuario"

  const [tasks, initiatives, members] = await Promise.all([
    getAllTasks(),
    listActiveInitiatives(),
    listMembersGlobalWithPerson(),
  ])
  const sheetTasks = tasks.filter((task) => task.sheetUrl)

  // Selección de iniciativa: ?schema= (plataforma) sobre ?task= (planilla);
  // default = primera planilla disponible, si no la primera iniciativa.
  const selectedSchema = initiatives.find((row) => row.schema_id === params.schema) ?? null
  const selectedTask = sheetTasks.find((task) => task.id === params.task) ?? null
  const selection = selectedSchema
    ? { source: "supabase" as const, schemaId: selectedSchema.schema_id, taskId: null }
    : selectedTask
      ? { source: "sheet" as const, taskId: selectedTask.id, schemaId: null }
      : sheetTasks[0]
        ? { source: "sheet" as const, taskId: sheetTasks[0].id, schemaId: null }
        : initiatives[0]
          ? { source: "supabase" as const, schemaId: initiatives[0].schema_id, taskId: null }
          : null

  // Células del roster: el supervisor entra a la suya, la PM ve todas.
  const allCelulas = [...new Set(members.map((m) => m.celula).filter((c): c is string => Boolean(c)))].sort(
    (a, b) => a.localeCompare(b, "es"),
  )
  const defaultCelula = user?.role !== "pm" ? user?.celula ?? null : null
  const activeCelula = params.celula && allCelulas.includes(params.celula) ? params.celula : defaultCelula

  const selectedUsuario = members.find((member) => member.id === params.usuario) ?? null

  const times = !focoUsuario && selection
    ? await getInitiativeTimes({
        source: selection.source,
        taskId: selection.taskId,
        schemaId: selection.schemaId,
        celula: activeCelula,
        range,
        roster: members,
      })
    : null
  const userTimes =
    focoUsuario && selectedUsuario
      ? await getUserTimes({ memberId: selectedUsuario.id, range, roster: members })
      : null

  // Hrefs server-first: preservan foco + selección + célula + rango + comparación.
  const hrefWith = (override: {
    task?: string | null
    schema?: string | null
    celula?: string | null
    desde?: string
    hasta?: string
    foco?: string | null
    usuario?: string | null
    cmp?: string | null
  }) => {
    const sp = new URLSearchParams()
    const merged: Record<string, string | null> = {
      schema: selection?.schemaId ?? null,
      task: selection?.taskId ?? null,
      celula: activeCelula,
      desde: range.desde,
      hasta: range.hasta,
      foco: focoUsuario ? "usuario" : null,
      usuario: focoUsuario ? selectedUsuario?.id ?? null : null,
      cmp: params.cmp ?? null,
      ...override,
    }
    for (const [key, value] of Object.entries(merged)) {
      if (value) sp.set(key, value)
    }
    return `/analytics?${sp.toString()}`
  }

  const pickerOptions = [
    ...sheetTasks.map((task) => ({
      key: `task:${task.id}`,
      name: task.title,
      group: "Planillas" as const,
      href: hrefWith({ task: task.id, schema: null }),
    })),
    ...initiatives.map((initiative) => ({
      key: `schema:${initiative.schema_id}`,
      name: initiative.name,
      group: "Plataforma" as const,
      href: hrefWith({ schema: initiative.schema_id, task: null }),
    })),
  ]
  const selectedKey = selection
    ? selection.source === "sheet"
      ? `task:${selection.taskId}`
      : `schema:${selection.schemaId}`
    : null

  const userPickerOptions = members.map((member) => ({
    key: `member:${member.id}`,
    name: member.displayName ?? member.name,
    group: member.celula ?? "Sin célula",
    href: hrefWith({ foco: "usuario", usuario: member.id, cmp: null }),
  }))

  // Comparación del desglose horario: `c:<célula>` o `u:<userKey>`.
  let cmpSelection: { key: string; label: string; seconds: number[] } | null = null
  if (times && params.cmp) {
    const raw = params.cmp
    if (raw.startsWith("c:")) {
      const celula = raw.slice(2)
      const seconds = times.hourly.byCelula[celula]
      if (seconds) cmpSelection = { key: raw, label: celula, seconds }
    } else if (raw.startsWith("u:")) {
      const userKey = raw.slice(2)
      const seconds = times.hourly.byUser[userKey]
      if (seconds) {
        const row = times.users.find((entry) => entry.userKey === userKey)
        cmpSelection = { key: raw, label: row?.displayName ?? userKey, seconds }
      }
    }
  }
  const compareOptions = times
    ? [
        ...Object.keys(times.hourly.byCelula)
          .sort((a, b) => a.localeCompare(b, "es"))
          .map((celula) => ({
            key: `c:${celula}`,
            name: celula,
            group: "Células",
            href: hrefWith({ cmp: `c:${celula}` }),
          })),
        ...times.users
          .filter((row) => times.hourly.byUser[row.userKey])
          .map((row) => ({
            key: `u:${row.userKey}`,
            name: row.displayName,
            group: "Usuarios",
            href: hrefWith({ cmp: `u:${row.userKey}` }),
          })),
      ]
    : []
  const hasHourly = Boolean(times && times.hourly.total.some((seconds) => seconds > 0))

  const rangeLabel =
    range.desde === range.hasta ? shortDate(range.desde) : `${shortDate(range.desde)} → ${shortDate(range.hasta)}`
  const today = todayISO()
  const presets = [
    { label: "Hoy", desde: today, hasta: today },
    { label: "7 días", desde: addDays(today, -6), hasta: today },
    { label: "30 días", desde: addDays(today, -29), hasta: today },
  ]

  const pillClass = (active: boolean) =>
    cn(
      "rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
      active
        ? "bg-foreground text-background"
        : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
    )

  const presetClass = (active: boolean) =>
    cn(
      "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
      active
        ? "bg-foreground text-background"
        : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
    )

  const rankingRows = (times?.users ?? []).map((row) => ({
    name: row.displayName,
    netoSeconds: row.netoSeconds,
  }))
  const hasData = (times?.users.length ?? 0) > 0

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Analíticas"
        title="Tiempos por fecha"
        description="Por iniciativa o por usuario, sobre el rango elegido — planillas y plataforma: bruto, bache, justificado y neto, con horario típico, serie diaria y % de trabajo por hora."
      />

      {/* Foco: iniciativa o usuario, y su selector con buscador. */}
      <div className="flex flex-wrap items-center gap-2">
        <Link href={hrefWith({ foco: null, usuario: null, cmp: null })} className={pillClass(!focoUsuario)}>
          Por iniciativa
        </Link>
        <Link href={hrefWith({ foco: "usuario" })} className={pillClass(focoUsuario)}>
          Por usuario
        </Link>
        <span className="ml-2 text-sm font-medium text-muted-foreground">
          {focoUsuario ? "Usuario:" : "Iniciativa:"}
        </span>
        {focoUsuario ? (
          <GroupedPicker
            options={userPickerOptions}
            selectedKey={selectedUsuario ? `member:${selectedUsuario.id}` : null}
            placeholder="Elegir usuario…"
            ariaLabel="Elegir usuario"
          />
        ) : selection ? (
          <GroupedPicker
            options={pickerOptions}
            selectedKey={selectedKey}
            placeholder="Elegir iniciativa…"
            ariaLabel="Elegir iniciativa"
          />
        ) : null}
      </div>

      {/* Rango desde/hasta + presets (compartido por ambos focos). */}
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex items-center gap-1.5">
          {presets.map((preset) => (
            <Link
              key={preset.label}
              href={hrefWith({ desde: preset.desde, hasta: preset.hasta })}
              className={presetClass(range.desde === preset.desde && range.hasta === preset.hasta)}
            >
              {preset.label}
            </Link>
          ))}
        </div>
        <form method="get" action="/analytics" className="flex items-end gap-2">
          {selection?.schemaId && !focoUsuario ? <input type="hidden" name="schema" value={selection.schemaId} /> : null}
          {selection?.taskId && !focoUsuario ? <input type="hidden" name="task" value={selection.taskId} /> : null}
          {activeCelula && !focoUsuario ? <input type="hidden" name="celula" value={activeCelula} /> : null}
          {focoUsuario ? <input type="hidden" name="foco" value="usuario" /> : null}
          {focoUsuario && selectedUsuario ? <input type="hidden" name="usuario" value={selectedUsuario.id} /> : null}
          {!focoUsuario && params.cmp ? <input type="hidden" name="cmp" value={params.cmp} /> : null}
          <label className="flex flex-col gap-0.5 text-[11px] font-medium text-muted-foreground">
            Desde
            <Input type="date" name="desde" defaultValue={range.desde} className="h-8 w-[142px]" />
          </label>
          <label className="flex flex-col gap-0.5 text-[11px] font-medium text-muted-foreground">
            Hasta
            <Input type="date" name="hasta" defaultValue={range.hasta} className="h-8 w-[142px]" />
          </label>
          <button
            type="submit"
            className="h-8 rounded-full bg-foreground px-3.5 text-sm font-medium text-background transition-colors hover:bg-foreground/90"
          >
            Ver
          </button>
        </form>
      </div>

      {focoUsuario ? (
        userTimes ? (
          <>
            <InitiativeTimesHero
              totals={userTimes.totals}
              scopeLabel={`Usuario${userTimes.celula ? ` · ${userTimes.celula}` : ""}`}
              rangeLabel={rangeLabel}
            />
            <AppleCard>
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Por día</AppleCardTitle>
                  <AppleCardDescription>
                    Neto, bache y justificado de cada día del rango ({rangeLabel}), en minutos.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              <InitiativeTimesArea series={userTimes.series} />
            </AppleCard>
            <AppleCard>
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Registro por iniciativa</AppleCardTitle>
                  <AppleCardDescription>
                    {userTimes.displayName}: iniciativas del rango, ordenadas por tiempo neto.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              <div className="max-h-[460px] overflow-y-auto">
                <InitiativeTimesRanking
                  rows={userTimes.rows.map((row) => ({ name: row.name, netoSeconds: row.netoSeconds }))}
                />
              </div>
              <UserTimesTable rows={userTimes.rows} totals={userTimes.totals} />
            </AppleCard>
          </>
        ) : (
          <AppleCard>
            <AppleCardHeader>
              <AppleCardTitle>Elegí un usuario</AppleCardTitle>
              <AppleCardDescription>
                Buscá un usuario en el selector para ver su división de tiempos entre iniciativas en {rangeLabel}.
              </AppleCardDescription>
            </AppleCardHeader>
          </AppleCard>
        )
      ) : !selection ? (
        <div className="rounded-2xl border border-foreground/10 bg-background/70 p-10 text-center">
          <BarChart3Icon className="mx-auto size-10 text-muted-foreground" aria-hidden />
          <p className="mt-4 text-sm text-muted-foreground">
            No hay iniciativas todavía — creá una planilla o registrá una iniciativa de plataforma para ver sus tiempos.
          </p>
        </div>
      ) : (
        <>
          {/* Filtro por célula (default: la del supervisor; la PM ve todas). */}
          {allCelulas.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-medium text-muted-foreground">Célula:</span>
              {user?.role === "pm" ? (
                <Link href={hrefWith({ celula: null })} className={pillClass(!activeCelula)}>
                  Todas
                </Link>
              ) : null}
              {allCelulas.map((celula) => (
                <Link key={celula} href={hrefWith({ celula })} className={pillClass(activeCelula === celula)}>
                  {celula}
                </Link>
              ))}
            </div>
          ) : null}

          {times && hasData ? (
            <>
              <InitiativeTimesHero
                totals={times.totals}
                scopeLabel={times.source === "sheet" ? "Planilla" : "Plataforma"}
                rangeLabel={rangeLabel}
              />

              <AppleCard>
                <AppleCardHeader>
                  <div>
                    <AppleCardTitle>Por día</AppleCardTitle>
                    <AppleCardDescription>
                      Neto, bache y justificado de cada día del rango ({rangeLabel}), en minutos.
                    </AppleCardDescription>
                  </div>
                </AppleCardHeader>
                <InitiativeTimesArea series={times.series} />
              </AppleCard>

              {hasHourly ? (
                <AppleCard>
                  <AppleCardHeader>
                    <div>
                      <AppleCardTitle>Trabajo por hora</AppleCardTitle>
                      <AppleCardDescription>
                        % del tiempo bruto del rango según la hora de inicio — compará una célula o usuario
                        contra la iniciativa.
                      </AppleCardDescription>
                    </div>
                    <GroupedPicker
                      options={compareOptions}
                      selectedKey={cmpSelection?.key ?? null}
                      placeholder="Comparar…"
                      ariaLabel="Elegir célula o usuario para comparar"
                      maxWidthClass="max-w-[260px]"
                    />
                  </AppleCardHeader>
                  <InitiativeTimesHourlyChart
                    totalSeconds={times.hourly.total}
                    selectionSeconds={cmpSelection?.seconds ?? null}
                    selectionLabel={cmpSelection?.label ?? null}
                  />
                </AppleCard>
              ) : null}

              <AppleCard>
                <AppleCardHeader>
                  <div>
                    <AppleCardTitle>Registro por usuario</AppleCardTitle>
                    <AppleCardDescription>
                      Todos los usuarios con actividad en el rango, ordenados por tiempo neto.
                    </AppleCardDescription>
                  </div>
                </AppleCardHeader>
                <div className="max-h-[460px] overflow-y-auto">
                  <InitiativeTimesRanking rows={rankingRows} />
                </div>
                <InitiativeTimesTable rows={times.users} totals={times.totals} />
              </AppleCard>
            </>
          ) : (
            <AppleCard>
              <AppleCardHeader>
                <AppleCardTitle>Sin datos</AppleCardTitle>
                <AppleCardDescription>
                  No hay tiempos registrados para esta iniciativa (y célula) entre {rangeLabel} — probá otro rango o
                  esperá al próximo sync.
                </AppleCardDescription>
              </AppleCardHeader>
            </AppleCard>
          )}
        </>
      )}
    </div>
  )
}
