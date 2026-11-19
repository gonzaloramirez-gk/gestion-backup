/**
 * Proyección de ausencias hacia `auth_custom.ausencias` (SOLO Supabase).
 *
 * TRES FUENTES, UN SOLO CAMINO
 * - `manual`      → `time_off` aprobado (carga del supervisor).
 * - `vacation`    → `vacation_requests` + bloques, aprobado por supervisor y PM.
 * - `peopleforce` → `peopleforce_leaves` oficiales, sin las dadas de baja.
 *
 * POR QUÉ PROYECTA EN VEZ DE ESCRIBIR DIRECTO
 * Las tablas del tracker siguen siendo la fuente (tienen aprobación, bloques y
 * el espejo de PF). Este servicio las proyecta a la tabla que consume la
 * plataforma externa. Cuando el badge esté probado, `time_off` se depreca.
 *
 * SHADOW POR DEFECTO
 * `AUSENCIAS_MODE=shadow` (default) calcula y reporta, sin escribir.
 * `AUSENCIAS_MODE=live` publica de verdad.
 *
 * RECONCILIACIÓN ACOTADA
 * Una ausencia se cancela solo si estaba publicada, su fuente ya no la trae Y
 * sus fechas tocan la ventana de esta corrida. Lo que está fuera de la ventana
 * no se toca — si no, cada corrida borraría el histórico.
 */
import { randomUUID } from "node:crypto"

import {
  cancelAusencia,
  getPersonIdByMember,
  getPersonIdByTimeOffId,
  isAusenciasSupported,
  listActiveMeta,
  listApprovedTimeOffForPerson,
  listManualForWindow,
  listPeopleForceLeavesForWindow,
  listPublishedExternalIds,
  listVacationBlocksForWindow,
  publishAusencia,
  type AusenciaSource,
} from "@/lib/db/repos/ausencias-drizzle"
import {
  TIPO_LABEL,
  tipoFromPfLeave,
  tipoFromTimeOff,
  type AusenciaTipo,
} from "@/lib/domain/ausencias"
import { isShortLeaveType } from "@/lib/domain/timeoff"
import { addDays, todayISO, toArgDate } from "@/lib/domain/date"

export type ProjectMode = "shadow" | "live"

export function projectionMode(): ProjectMode {
  return (process.env.AUSENCIAS_MODE ?? "shadow").trim().toLowerCase() === "live"
    ? "live"
    : "shadow"
}

export type ProjectSummary = {
  persons: number
  rows: number
  published: number
  failed: number
  cancelled: number
  skipped: number
}

export type WindowReport = {
  mode: ProjectMode
  from: string
  to: string
  manual: ProjectSummary
  vacation: ProjectSummary
  peopleforce: ProjectSummary
}

/**
 * `created_by` de las filas manuales. NO usa el prefijo `system:` a propósito:
 * el rollback masivo (`created_by like 'system:%'`) solo debe borrar lo que
 * generaron el cron y PeopleForce, nunca lo que cargó una persona.
 */
const MANUAL_CREATED_BY = "manual"
const SYSTEM_CREATED_BY: Record<Exclude<AusenciaSource, "manual">, string> = {
  vacation: "system:vacation",
  peopleforce: "system:peopleforce",
}

type PlannedRow = {
  externalId: string
  tipo: AusenciaTipo
  fechaDesde: string
  fechaHasta: string
}

function emptySummary(): ProjectSummary {
  return { persons: 0, rows: 0, published: 0, failed: 0, cancelled: 0, skipped: 0 }
}

function intersects(desde: string, hasta: string, from: string, to: string): boolean {
  return desde <= to && hasta >= from
}

/**
 * Publica las filas planificadas de UNA persona en UNA fuente y reconcilia lo
 * que ya no existe. En `shadow` no escribe: solo cuenta.
 */
async function applyPerson(
  source: AusenciaSource,
  personId: string,
  rows: PlannedRow[],
  window: { from: string; to: string },
  mode: ProjectMode,
  batchId: string,
): Promise<{ published: number; failed: number; cancelled: number; skipped: number }> {
  const out = { published: 0, failed: 0, cancelled: 0, skipped: 0 }
  const vigentes = new Set<string>()

  for (const row of rows) {
    vigentes.add(row.externalId)
    if (mode === "shadow") {
      out.published += 1
      continue
    }
    const result = await publishAusencia({
      source,
      externalId: row.externalId,
      personId,
      tipo: row.tipo,
      razon: TIPO_LABEL[row.tipo],
      fechaDesde: row.fechaDesde,
      fechaHasta: row.fechaHasta,
      createdBy: source === "manual" ? MANUAL_CREATED_BY : SYSTEM_CREATED_BY[source],
      batchId,
    })
    if (result.error) out.failed += 1
    else out.published += 1
  }

  if (mode === "shadow") {
    out.cancelled = 0
    return out
  }

  for (const meta of await listActiveMeta(personId, source)) {
    if (vigentes.has(meta.externalId)) continue
    // Fuera de la ventana: no es una baja, es histórico. No se toca.
    if (!intersects(meta.desde, meta.hasta, window.from, window.to)) continue
    await cancelAusencia(meta.metaId, "ya no existe en la fuente")
    out.cancelled += 1
  }

  return out
}

function groupByPerson<T extends { personId: string }>(rows: T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>()
  for (const row of rows) {
    const list = grouped.get(row.personId) ?? []
    list.push(row)
    grouped.set(row.personId, list)
  }
  return grouped
}

const ALL_TIME = { from: "0001-01-01", to: "9999-12-31" }

/** Proyecta TODAS las ausencias manuales aprobadas de una persona. */
export async function projectManualPerson(
  personId: string,
  batchId: string = randomUUID(),
): Promise<ProjectSummary> {
  if (!isAusenciasSupported()) {
    throw new Error("La proyección de ausencias requiere DB_DRIVER=supabase.")
  }
  const mode = projectionMode()
  const summary = emptySummary()
  summary.persons = 1

  const rows: PlannedRow[] = []
  for (const row of await listApprovedTimeOffForPerson(personId)) {
    const tipo = tipoFromTimeOff(row.type)
    if (!tipo) {
      summary.skipped += 1
      continue
    }
    rows.push({
      externalId: row.id,
      tipo,
      fechaDesde: row.fechaDesde,
      fechaHasta: row.fechaHasta,
    })
  }
  summary.rows = rows.length

  const result = await applyPerson("manual", personId, rows, ALL_TIME, mode, batchId)
  return { ...summary, ...result }
}

/**
 * Proyección por ventana: es la que corre el cron. `days` es la anticipación
 * (7 por defecto): entra lo que empieza dentro de esa ventana o está en curso.
 */export async function projectWindow(options: {
  days?: number
  now?: Date
  batchId?: string
} = {}): Promise<WindowReport> {
  if (!isAusenciasSupported()) {
    throw new Error("La proyección de ausencias requiere DB_DRIVER=supabase.")
  }
  const mode = projectionMode()
  const days = options.days ?? 7
  const from = toArgDate((options.now ?? new Date()).toISOString())
  const to = addDays(from, days)
  const batchId = options.batchId ?? randomUUID()
  const window = { from, to }

  const report: WindowReport = {
    mode,
    from,
    to,
    manual: emptySummary(),
    vacation: emptySummary(),
    peopleforce: emptySummary(),
  }

  const sources: Array<{
    key: "manual" | "vacation" | "peopleforce"
    rows: Array<PlannedRow & { personId: string }>
  }> = []

  const vacationRows = (await listVacationBlocksForWindow(from, to)).map((row) => ({
    personId: row.personId,
    externalId: `${row.requestId}:${row.fechaDesde}`,
    tipo: "vacaciones" as AusenciaTipo,
    fechaDesde: row.fechaDesde,
    fechaHasta: row.fechaHasta,
  }))

  // Turnos médicos / trámites rápidos NO son ausencia de todo el día: la
  // persona trabaja y solo se ausenta un rato. No se publican en la tabla
  // externa (regla 2026-11-19); siguen en el espejo de PF para el calendario
  // interno. Si alguna se publicó antes, el reconcile la cancela.
  const pfRows = (await listPeopleForceLeavesForWindow(from, to))
    .filter((row) => !isShortLeaveType(row.leaveType))
    .map((row) => ({
      personId: row.personId,
      externalId: row.pfId,
      tipo: tipoFromPfLeave(row.leaveType),
      fechaDesde: row.fechaDesde,
      fechaHasta: row.fechaHasta,
    }))

  const manualRows: Array<PlannedRow & { personId: string }> = []
  for (const row of await listManualForWindow(from, to)) {
    const tipo = tipoFromTimeOff(row.type)
    if (!tipo) continue
    manualRows.push({
      personId: row.personId,
      externalId: row.timeOffId,
      tipo,
      fechaDesde: row.fechaDesde,
      fechaHasta: row.fechaHasta,
    })
  }

  sources.push({ key: "vacation", rows: vacationRows })
  sources.push({ key: "peopleforce", rows: pfRows })
  sources.push({ key: "manual", rows: manualRows })

  for (const source of sources) {
    const grouped = groupByPerson(source.rows)
    const summary = report[source.key]
    summary.persons = grouped.size
    summary.rows = source.rows.length
    for (const [personId, rows] of grouped) {
      const result = await applyPerson(source.key, personId, rows, window, mode, batchId)
      summary.published += result.published
      summary.failed += result.failed
      summary.cancelled += result.cancelled
      summary.skipped += result.skipped
    }
  }

  return report
}

export type BadgeEntry = {
  id: string
  source?: string
  startDate: string
  endDate: string
  status?: string
}

/**
 * Ids de las ausencias visibles que YA deberían estar publicadas y no están.
 *
 * Es UNA sola regla para todas las pantallas (calendario del supervisor,
 * del PM y el unificado). Si cada calendario la reimplementara, se
 * desincronizarían y el mismo dato aparecería distinto según quién mira.
 *
 * No marca lo que todavía no le toca: las ausencias terminadas no cuentan, y
 * las de PeopleForce solo se exigen cuando arrancan dentro de la ventana.
 */
export async function listUnpublishedIds(entries: readonly BadgeEntry[]): Promise<string[]> {
  if (!isAusenciasSupported()) return []
  const today = todayISO()
  const windowEnd = addDays(today, 7)
  const published = new Set(await listPublishedExternalIds(today, windowEnd))
  const out: string[] = []
  for (const entry of entries) {
    if (entry.status === "pending") continue
    if (entry.endDate < today) continue
    const isPf = entry.source === "peopleforce"
    if (isPf && entry.startDate > windowEnd) continue
    const externalId = isPf ? entry.id.replace(/^pf-/, "") : entry.id
    if (!published.has(externalId)) out.push(entry.id)
  }
  return out
}

// ---------------------------------------------------------------------------
// Enganches para las acciones del tracker
// ---------------------------------------------------------------------------

/**
 * Proyección best-effort después de una acción de carga manual. Nunca lanza:
 * un fallo de publicación no debe romper el alta que pidió el supervisor (la
 * ausencia queda guardada y el badge la muestra como no publicada).
 */
export async function tryProjectManualPerson(personId: string | null): Promise<void> {
  if (!personId || !isAusenciasSupported()) return
  try {
    await projectManualPerson(personId)
  } catch (error) {
    console.error("[ausencias] proyección manual falló:", error)
  }
}

export async function tryProjectManualByMember(memberId: string): Promise<void> {
  if (!isAusenciasSupported()) return
  try {
    await tryProjectManualPerson(await getPersonIdByMember(memberId))
  } catch (error) {
    console.error("[ausencias] proyección manual falló:", error)
  }
}

/**
 * Para la baja: hay que resolver la persona ANTES de borrar la fila, y
 * proyectar DESPUÉS (la reconciliación es la que cancela en la tabla externa).
 */
export async function resolveManualPerson(timeOffId: string): Promise<string | null> {
  if (!isAusenciasSupported()) return null
  try {
    return await getPersonIdByTimeOffId(timeOffId)
  } catch (error) {
    console.error("[ausencias] no se pudo resolver la persona:", error)
    return null
  }
}
