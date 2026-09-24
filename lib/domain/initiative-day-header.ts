/**
 * Encabezado de iniciativa en /seguimiento — promedio DEL DÍA EN VISTA, no
 * histórico (decisión de usuario 2026-09, reemplaza las KPI cards por célula y
 * la sección histórica `BachesInitiativeMetrics` en /seguimiento).
 *
 * Puro y client-safe (sin BD ni node:fs): plataforma deriva los 4 números de
 * lo YA cargado para el reporte (`headersFromDeliveries` sobre entregas
 * scoped por iniciativa, SIN filtro de célula — 0 agregación histórica, 0
 * queries nuevas); planilla los pliega con la misma capa canónica desde una
 * vista global acotada SIN célula (`getSheetGlobalDayHeaders`, UNA query
 * extra solo para el header) y la vista los pinta con el MISMO componente
 * para planilla y plataforma, supervisor y PM (paridad por construcción).
 *
 * Los 4 números del día (TODOS los usuarios del día en la iniciativa, sin
 * filtro de célula):
 * - Total tareas del día en la iniciativa.
 * - Tareas promedio por usuario = total / usuarios activos del día.
 * - Tiempo promedio de 1 tarea por usuario (media ponderada por tareas).
 * - Bache promedio por usuario (media de baches por usuario).
 *
 * Formato (decisión vigente): tiempos de bache con `formatBacheMinutes`
 * (round canónico) en la vista; tiempos de tarea con `formatDuration`
 * (floor de trabajo) en la vista. Este módulo NO formatea — solo calcula.
 */

import {
  aggregateMemberDeliveries,
  normalizeDeliveryUsername,
  type DeliveryLike,
} from "@/lib/domain/seguimiento"

/** Mínimo que el encabezado necesita de cada usuario activo del día. */
export type InitiativeDayUserStat = Pick<
  { tareas: number; promedio: number | null; baches: number },
  "tareas" | "promedio" | "baches"
>

/** Los 4 números del día para el encabezado de una iniciativa. */
export type InitiativeDayHeader = {
  /** Suma de tareas del día en la iniciativa (todos los usuarios). */
  totalTareas: number
  /** Usuarios con ≥ 1 tarea ese día en la iniciativa. */
  usuarios: number
  /** totalTareas / usuarios (0 sin usuarios, sin dividir por cero). */
  avgTareasPorUsuario: number
  /** Media ponderada por tareas (null sin tareas). */
  avgTareaSeconds: number | null
  /** Media de baches por usuario (0 sin usuarios). */
  avgBacheSeconds: number
}

/**
 * Agrega las stats de los usuarios activos de UN día al encabezado:
 * `totalTareas` = suma, `avgTareasPorUsuario` = total / usuarios,
 * `avgTareaSeconds` = media ponderada por tareas, `avgBacheSeconds` =
 * media por usuario. Vacío → ceros (nunca NaN, nunca throw).
 */
export function computeInitiativeDayHeader(
  users: ReadonlyArray<InitiativeDayUserStat>,
): InitiativeDayHeader {
  const usuarios = users.length
  const totalTareas = users.reduce((sum, user) => sum + Math.max(0, user.tareas), 0)
  if (usuarios === 0 || totalTareas === 0) {
    return {
      totalTareas,
      usuarios,
      avgTareasPorUsuario: 0,
      avgTareaSeconds: null,
      avgBacheSeconds:
        usuarios === 0
          ? 0
          : users.reduce((sum, user) => sum + Math.max(0, user.baches), 0) / usuarios,
    }
  }
  const workSeconds = users.reduce(
    (sum, user) => sum + (user.promedio ?? 0) * Math.max(0, user.tareas),
    0,
  )
  const bacheSeconds = users.reduce((sum, user) => sum + Math.max(0, user.baches), 0)
  return {
    totalTareas,
    usuarios,
    avgTareasPorUsuario: totalTareas / usuarios,
    avgTareaSeconds: workSeconds / totalTareas,
    avgBacheSeconds: bacheSeconds / usuarios,
  }
}

/**
 * Label del promedio por usuario ("5" entero, "4.5" fraccionario con 1
 * decimal — misma regla que `formatInitiativeTaskSummary`).
 */
export function formatAvgTasksPerUser(avg: number): string {
  if (!Number.isFinite(avg)) return "—"
  const clamped = Math.max(0, avg)
  return Number.isInteger(clamped) ? String(clamped) : clamped.toFixed(1)
}

/** Fila mínima de entrega para el fold por día (compatible con `InitiativeDeliveryRow`). */
export type InitiativeDayDelivery = DeliveryLike & {
  art_date: string
  rpc_username: string
}

/**
 * Matches ya cargados para el scope (el caller los reutiliza, 0 queries de
 * más): clave = username normalizado. Solo se lee `status`/`personId` —
 * estructural a propósito (sin importar el repo, client-safe).
 */
export type InitiativeDayMatches = ReadonlyMap<
  string,
  { status: string; personId?: string | null }
>

/**
 * Encabezados por día (YYYY-MM-DD → header) desde las entregas scoped de la
 * iniciativa — TODAS las células, sin filtro (independiente de la célula
 * vista). Agrupa por día y por usuario (persona matcheada cuando hay match,
 * si no el username) y agrega con `aggregateMemberDeliveries` (puro, sin
 * reuniones/cobertura/justificados — ver riesgo documentado en el llamado).
 *
 * Vacío → mapa vacío (el caller pinta ceros/"sin datos", nunca rompe).
 */
export function headersFromDeliveries(
  deliveries: ReadonlyArray<InitiativeDayDelivery>,
  matches?: InitiativeDayMatches,
): Map<string, InitiativeDayHeader> {
  const byDate = new Map<string, InitiativeDayDelivery[]>()
  for (const row of deliveries) {
    const list = byDate.get(row.art_date)
    if (list) list.push(row)
    else byDate.set(row.art_date, [row])
  }
  const out = new Map<string, InitiativeDayHeader>()
  for (const [date, rows] of byDate) {
    const byUser = new Map<string, InitiativeDayDelivery[]>()
    for (const row of rows) {
      const username = normalizeDeliveryUsername(row.rpc_username)
      const match = matches?.get(username)
      const key =
        match && match.status === "matched" && match.personId
          ? `person:${match.personId}`
          : `rpc:${username}`
      const list = byUser.get(key)
      if (list) list.push(row)
      else byUser.set(key, [row])
    }
    const stats = [...byUser.values()].map((userRows) => aggregateMemberDeliveries(userRows))
    out.set(
      date,
      computeInitiativeDayHeader(
        stats.filter((stat) => stat.tareas >= 1),
      ),
    )
  }
  return out
}
