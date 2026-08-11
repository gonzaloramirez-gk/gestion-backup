/**
 * Seed de analíticas para la tarea M6 (local).
 *
 * Genera una semana hábil completa (lun 03-ago a vie 07-ago 2026) con el
 * MISMO flujo que el sync real: filas individuales con timestamps +
 * recálculo de task_daily_stats (counts, elapsed, gaps con almuerzo,
 * coverage). NO toca las fechas que ya tienen datos (09-ago queda igual).
 *
 * Perfiles por miembro copiados de la data real de M6:
 *   Ana videla        09:13 · hard-heavy · termina ~17:00
 *   Martin Costa      09:02 · hard-heavy · termina ~16:45
 *   Alejandro Larregain 09:30 · más lento · termina ~17:00
 *   Gonzalo Ramirez   08:55 · rápido · termina ~16:30
 *   Eliana Loza       09:20 · soft-heavy · termina ~17:05
 *   Sofia Lopez       09:40 · con colgadas · termina ~17:10
 *
 * Run: npx tsx scripts/seed-analytics.ts
 */
import { getDb } from "../lib/db/connection"
import { insertSheetRows, upsertDayStat } from "../lib/db/repos/task-sheets"
import type { SheetResult } from "../lib/db/schema"

const TASK_ID = "f689da05-c571-43a4-8d6a-ab6d1b506217"

const MEMBERS = [
  { id: "1f7ff162-c5e3-49bf-a27c-49c26a99b1e0", name: "Ana videla", startHour: 9.22, endHour: 17.0, profile: "hard" },
  { id: "23e2220a-9a6e-4129-8cb1-c348f3d2ab52", name: "Martin Costa", startHour: 9.03, endHour: 16.75, profile: "hard" },
  { id: "3e5e6239-ca97-47b5-be11-c60eb2a687f6", name: "Alejandro larregain", startHour: 9.5, endHour: 17.0, profile: "slow" },
  { id: "7a9bf2b7-3583-4a2e-ac3d-febe5a705574", name: "Gonzalo Ramirez", startHour: 8.92, endHour: 16.5, profile: "fast" },
  { id: "bc97e984-4fbb-48c3-9655-511552f746db", name: "Eliana loza", startHour: 9.33, endHour: 17.08, profile: "soft" },
  { id: "df17e6b9-5c0a-4a57-a8be-3fd3209e1f4f", name: "Sofia Lopez", startHour: 9.67, endHour: 17.17, profile: "stuck" },
] as const

// Lunes a viernes de la semana pasada (hoy es lunes 10-ago).
const DAYS = ["2026-08-03", "2026-08-04", "2026-08-05", "2026-08-06", "2026-08-07"]

// Ventana de almuerzo con gracia (mismo valor que lib/services/task-sheets.ts).
const LUNCH_START_SEC = 13 * 3600
const LUNCH_END_SEC = 14 * 3600

type GeneratedRow = {
  memberId: string
  date: string
  result: SheetResult
  timestampStart: string
  timestampEnd: string
  elapsedSeconds: number
  sortOrder: number
}

/** Distribución de resultados y tiempos por perfil (basado en la data real). */
const PROFILES: Record<string, { dist: Array<[SheetResult, number]>; elapsed: (r: SheetResult) => number }> = {
  hard: {
    dist: [
      ["hard_match", 0.45],
      ["not_found", 0.35],
      ["soft_match", 0.15],
      ["other", 0.05],
    ],
    elapsed: (r) => (r === "soft_match" ? rand(90, 380) : r === "not_found" ? rand(15, 180) : rand(15, 120)),
  },
  fast: {
    dist: [
      ["hard_match", 0.5],
      ["not_found", 0.32],
      ["soft_match", 0.13],
      ["other", 0.05],
    ],
    elapsed: (r) => (r === "soft_match" ? rand(80, 300) : r === "not_found" ? rand(12, 140) : rand(12, 90)),
  },
  slow: {
    dist: [
      ["hard_match", 0.4],
      ["not_found", 0.38],
      ["soft_match", 0.17],
      ["other", 0.05],
    ],
    elapsed: (r) => (r === "soft_match" ? rand(120, 420) : r === "not_found" ? rand(25, 220) : rand(20, 150)),
  },
  soft: {
    dist: [
      ["soft_match", 0.4],
      ["hard_match", 0.3],
      ["not_found", 0.25],
      ["other", 0.05],
    ],
    elapsed: (r) => (r === "soft_match" ? rand(100, 400) : r === "not_found" ? rand(18, 190) : rand(16, 110)),
  },
  stuck: {
    dist: [
      ["hard_match", 0.42],
      ["not_found", 0.36],
      ["soft_match", 0.16],
      ["other", 0.06],
    ],
    elapsed: (r) => (r === "soft_match" ? rand(110, 400) : r === "not_found" ? rand(20, 200) : rand(18, 130)),
  },
}

function rand(min: number, max: number): number {
  return Math.floor(min + Math.random() * (max - min))
}

/** Elige un resultado según la distribución acumulada del perfil. */
function pickResult(dist: Array<[SheetResult, number]>): SheetResult {
  const roll = Math.random()
  let acc = 0
  for (const [result, weight] of dist) {
    acc += weight
    if (roll <= acc) return result
  }
  return dist[dist.length - 1][0]
}

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

/** Segundos → "YYYY-MM-DD HH:MM:SS" */
function stamp(date: string, seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  return `${date} ${pad2(h)}:${pad2(m)}:${pad2(s)}`
}

/** Genera la jornada de un miembro en un día, con desconexiones realistas. */
function generateDay(member: (typeof MEMBERS)[number], date: string): GeneratedRow[] {
  const profile = PROFILES[member.profile]
  const rows: GeneratedRow[] = []
  let t = member.startHour * 3600
  const end = member.endHour * 3600
  let sortOrder = 1
  let stuckInjected = false
  let disconnections = 0
  const targetDisconnections = rand(2, 4)

  while (t < end) {
    // Salto de almuerzo: no se generan tareas 13:00–14:00.
    if (t >= LUNCH_START_SEC && t < LUNCH_END_SEC) {
      t = LUNCH_END_SEC + rand(0, 120)
      continue
    }

    const result = pickResult(profile.dist)

    // Colgada para el perfil "stuck" (1-2 por día): duración 6-20 min.
    let elapsed = profile.elapsed(result)
    if (member.profile === "stuck" && !stuckInjected && Math.random() < 0.35) {
      elapsed = rand(360, 1200)
      stuckInjected = true
    }

    const endT = t + elapsed
    rows.push({
      memberId: member.id,
      date,
      result,
      timestampStart: stamp(date, t),
      timestampEnd: stamp(date, endT),
      elapsedSeconds: elapsed,
      sortOrder: sortOrder++,
    })

    // Gap hasta la siguiente tarea: corto (5-25s), ocasional medio (1-4 min),
    // y 2-4 desconexiones reales por día (8-25 min).
    if (disconnections < targetDisconnections && Math.random() < 0.06) {
      t = endT + rand(480, 1500)
      disconnections += 1
    } else if (Math.random() < 0.12) {
      t = endT + rand(60, 240)
    } else {
      t = endT + rand(5, 25)
    }
  }
  return rows
}

async function main() {
  const db = await getDb()
  const allRows: GeneratedRow[] = []
  for (const day of DAYS) {
    for (const member of MEMBERS) {
      allRows.push(...generateDay(member, day))
    }
  }

  // 1. Insertar filas (borra solo las fechas del batch — 09-ago queda intacto).
  await insertSheetRows(TASK_ID, allRows)
  console.log(`Filas insertadas: ${allRows.length} (${DAYS.length} días × ${MEMBERS.length} miembros)`)

  // 2. Recalcular stats replicando el sync real (elapsed por resultado,
  //    gaps lunch-aware, coverage) — misma lógica que syncAllTaskSheets.
  const counts = new Map<string, number>()
  const elapsedByKey = new Map<string, { sum: number; min: number; max: number; count: number }>()
  const gapsByMemberDate = new Map<string, { total: number; max: number; count: number; start: string; end: string }>()
  const dateTotals = new Map<string, number>()

  for (const row of allRows) {
    const countKey = `${row.memberId}|${row.date}|${row.result}`
    counts.set(countKey, (counts.get(countKey) ?? 0) + 1)
    dateTotals.set(`${row.memberId}|${row.date}`, (dateTotals.get(`${row.memberId}|${row.date}`) ?? 0) + 1)

    const elapsedKey = countKey
    const acc = elapsedByKey.get(elapsedKey) ?? { sum: 0, min: Infinity, max: 0, count: 0 }
    acc.sum += row.elapsedSeconds
    acc.min = Math.min(acc.min, row.elapsedSeconds)
    acc.max = Math.max(acc.max, row.elapsedSeconds)
    acc.count += 1
    elapsedByKey.set(elapsedKey, acc)

    const doneKey = `${row.memberId}|${row.date}|done`
    const doneAcc = elapsedByKey.get(doneKey) ?? { sum: 0, min: Infinity, max: 0, count: 0 }
    doneAcc.sum += row.elapsedSeconds
    doneAcc.min = Math.min(doneAcc.min, row.elapsedSeconds)
    doneAcc.max = Math.max(doneAcc.max, row.elapsedSeconds)
    doneAcc.count += 1
    elapsedByKey.set(doneKey, doneAcc)
  }

  // Gaps por (miembro, fecha): filas con timestamp, sort por start.
  const byMemberDate = new Map<string, GeneratedRow[]>()
  for (const row of allRows) {
    const key = `${row.memberId}|${row.date}`
    const arr = byMemberDate.get(key) ?? []
    arr.push(row)
    byMemberDate.set(key, arr)
  }
  for (const [key, group] of byMemberDate) {
    group.sort((a, b) => (a.timestampStart < b.timestampStart ? -1 : 1))
    let total = 0
    let max = 0
    let count = 0
    const start = group[0].timestampStart
    let end = group[0].timestampEnd
    for (let i = 1; i < group.length; i++) {
      const prev = group[i - 1]
      const curr = group[i]
      const gap = effectiveGapSeconds(prev.timestampEnd, curr.timestampStart)
      if (gap > 0) {
        total += gap
        max = Math.max(max, gap)
        count += 1
      }
      if (curr.timestampEnd > end) end = curr.timestampEnd
    }
    gapsByMemberDate.set(key, { total, max, count, start, end })
  }

  // 3. Upsert por (miembro, fecha, resultado) + agregado "done".
  for (const [key, count] of counts) {
    const [memberId, date, result] = key.split("|")
    const acc = elapsedByKey.get(key)
    await upsertDayStat(
      TASK_ID,
      memberId,
      date,
      result as SheetResult,
      count,
      acc
        ? {
            avgElapsedSeconds: Math.round(acc.sum / acc.count),
            minElapsedSeconds: acc.min,
            maxElapsedSeconds: acc.max,
            rowsWithElapsed: acc.count,
          }
        : undefined,
    )
  }
  for (const [dateKey, total] of dateTotals) {
    const [memberId, date] = dateKey.split("|")
    const doneKey = `${memberId}|${date}|done`
    const acc = elapsedByKey.get(doneKey)
    const gap = gapsByMemberDate.get(dateKey)
    await upsertDayStat(
      TASK_ID,
      memberId,
      date,
      "done",
      total,
      acc
        ? {
            avgElapsedSeconds: Math.round(acc.sum / acc.count),
            minElapsedSeconds: acc.min,
            maxElapsedSeconds: acc.max,
            rowsWithElapsed: acc.count,
          }
        : undefined,
      gap
        ? {
            totalGapSeconds: gap.total,
            maxGapSeconds: gap.max,
            gapCount: gap.count,
            coverageStart: gap.start,
            coverageEnd: gap.end,
          }
        : undefined,
    )
  }

  console.log("Stats recalculados (counts, elapsed, gaps, coverage).")
  console.log("Listo — revisá /analytics?task=" + TASK_ID)
  await db.close()
}

/** Gap efectivo sin almuerzo (12:55–14:05) — copia de lib/services/task-sheets.ts. */
function effectiveGapSeconds(fromISO: string, toISO: string): number {
  const fromSec = secondsOfDay(fromISO)
  const toSec = secondsOfDay(toISO)
  if (Number.isNaN(fromSec) || Number.isNaN(toSec)) return NaN
  const rawGap = toSec - fromSec
  if (rawGap <= 0) return 0
  const lunchOverlap = Math.max(0, Math.min(toSec, (14 * 60 + 5) * 60) - Math.max(fromSec, (12 * 60 + 55) * 60))
  return Math.max(0, rawGap - lunchOverlap)
}

function secondsOfDay(timestamp: string): number {
  const match = timestamp.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/)
  if (!match) return NaN
  return Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4])
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
