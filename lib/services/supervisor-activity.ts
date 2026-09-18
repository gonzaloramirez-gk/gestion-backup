/**
 * Actividad de supervisores (vista del PM) — a qué hora asignan, cuántas
 * veces asignan por día, qué tarea y a qué usuarios. Server-first: una sola
 * query por rango y agrupado en memoria (diseño de un pase para que la PM
 * haga el seguimiento sin esperas).
 */
import { listByRange } from "@/lib/db/repos/task-assignments-switch"
import { toArgTime } from "@/lib/domain/date"

export type ActivityRecipient = {
  personId: string
  personName: string
}

/**
 * Una asignación realizada: hora (HH:MM ART del created_at), tarea del
 * banco y usuarios que la recibieron en ese momento. Las filas del mismo
 * supervisor/tarea/minuto se agrupan (una acción de "asignar" a N personas
 * es una entrada con N destinatarios).
 */
export type ActivityEntry = {
  time: string
  taskTitle: string
  recipients: ActivityRecipient[]
}

/** Actividad de un supervisor en un día: conteo + primera/última hora. */
export type SupervisorDayActivity = {
  supervisorId: string
  supervisorName: string
  celula: string | null
  /** Cantidad de asignaciones (filas) del día — "cuántas veces asignó". */
  count: number
  firstAt: string
  lastAt: string
  entries: ActivityEntry[]
}

/** Un día con la actividad de sus supervisores, ordenados por conteo desc. */
export type ActivityDay = {
  date: string
  /** Total de asignaciones del día (todas las células). */
  total: number
  supervisors: SupervisorDayActivity[]
}

/**
 * Todo en un render: días desc, supervisores por conteo desc, entradas por
 * hora asc. Las fechas sin asignaciones NO figuran (la UI muestra el empty).
 */
export async function getSupervisorActivity(desde: string, hasta: string): Promise<ActivityDay[]> {
  const rows = await listByRange(desde, hasta)

  type EntryAccum = { taskTitle: string; time: string; recipients: Map<string, string> }
  type SupAccum = {
    supervisorId: string
    name: string
    celula: string | null
    count: number
    firstAt: string
    lastAt: string
    entries: Map<string, EntryAccum>
  }
  const byDay = new Map<string, Map<string, SupAccum>>()

  for (const row of rows) {
    const supervisorId = row.assignedBy ?? "desconocido"
    let bySupervisor = byDay.get(row.assignDate)
    if (!bySupervisor) {
      bySupervisor = new Map()
      byDay.set(row.assignDate, bySupervisor)
    }
    let sup = bySupervisor.get(supervisorId)
    if (!sup) {
      sup = {
        supervisorId,
        name: row.assignedByUsername ?? "Supervisor",
        celula: row.assignedByCelula,
        count: 0,
        firstAt: "",
        lastAt: "",
        entries: new Map(),
      }
      bySupervisor.set(supervisorId, sup)
    }
    const time = toArgTime(new Date(row.createdAt))
    sup.count += 1
    if (sup.firstAt === "" || time < sup.firstAt) sup.firstAt = time
    if (time > sup.lastAt) sup.lastAt = time
    const entryKey = `${row.taskId}|${time}`
    let entry = sup.entries.get(entryKey)
    if (!entry) {
      entry = { taskTitle: row.taskTitle, time, recipients: new Map() }
      sup.entries.set(entryKey, entry)
    }
    entry.recipients.set(row.personId, row.personDisplayName ?? row.personName)
  }

  return [...byDay.entries()]
    .map(([date, bySupervisor]) => {
      const supervisors: SupervisorDayActivity[] = [...bySupervisor.values()].map((sup) => ({
        supervisorId: sup.supervisorId,
        supervisorName: sup.name,
        celula: sup.celula,
        count: sup.count,
        firstAt: sup.firstAt,
        lastAt: sup.lastAt,
        entries: [...sup.entries.values()]
          .map((entry) => ({
            time: entry.time,
            taskTitle: entry.taskTitle,
            recipients: [...entry.recipients.entries()]
              .map(([personId, personName]) => ({ personId, personName }))
              .sort((a, b) => a.personName.localeCompare(b.personName, "es")),
          }))
          .sort((a, b) => a.time.localeCompare(b.time)),
      }))
      supervisors.sort((a, b) => b.count - a.count || a.supervisorName.localeCompare(b.supervisorName, "es"))
      const total = supervisors.reduce((sum, sup) => sum + sup.count, 0)
      return { date, total, supervisors }
    })
    .sort((a, b) => b.date.localeCompare(a.date))
}
