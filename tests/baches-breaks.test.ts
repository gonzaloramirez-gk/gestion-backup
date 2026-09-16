/**
 * Break flexible (regla del usuario 2026-09-16, reemplaza a los breaks fijos
 * de la spec 2026-09-14).
 *
 * - Detección lunch-only: los gaps ya NO restan tramos fijos (solo almuerzo
 *   12:55–14:05 + reuniones). Fuente única: lib/domain/baches.ts
 *   (FLEX_BREAK_WINDOWS_SEC 11:00–13:00 / 16:00–17:00 + FLEX_BREAK_ALLOWANCE_SEC).
 * - El permitido (15 min por ventana/persona/día/tarea) vive por-gap en el
 *   agregado (`aggregateBachesOverview`, ver tests/baches-flex-break.test.ts).
 *
 * Cubre las dos fuentes:
 * - Supabase (dominio): buildDayTimeline emite gaps lunch-only + breakWindows vacío.
 * - Sheets: effectiveGapSeconds (cómputo puro) y getBacheWindowsCore
 *   (recompute real contra task_sheet_rows en la BD temporal).
 * - Plataforma con BD: getPmBachesOverview (buildNetGaps lunch-only + auto-break).
 *
 * Patrón tests/baches-overview.test.ts / pm-dashboard-baches.test.ts
 * (node:test + temp-file libsql).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import {
  BACHE_MIN_SECONDS,
  FLEX_BREAK_ALLOWANCE_SEC,
  FLEX_BREAK_WINDOWS_SEC,
} from "@/lib/domain/baches"
import { buildDayTimeline } from "@/lib/domain/seguimiento"
import { effectiveGapSeconds } from "@/lib/services/task-sheets"
import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { getPmBachesOverview } from "@/lib/services/baches-overview"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-10-09"

/** Hora ART (wall) → ISO UTC. ART = UTC−3 fijo (sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 9, 9, hour + 3, minute, second)).toISOString()
}

/** Entrega Supabase: `endArtHour:endArtMinute` es el fin (submitted_at). */
function delivery(taskId: string, endArtHour: number, endArtMinute: number, durationSeconds: number) {
  return {
    task_id: taskId,
    submitted_at: artIso(endArtHour, endArtMinute),
    duration_seconds: durationSeconds,
    attempt_number: 1,
  }
}

describe("constantes flexibles (fuente única lib/domain/baches.ts)", () => {
  it("dos franjas 11:00–13:00 / 16:00–17:00 ART y permitido de 15 min", () => {
    assert.deepEqual([...FLEX_BREAK_WINDOWS_SEC], [
      { startSec: 11 * 3600, endSec: 13 * 3600 },
      { startSec: 16 * 3600, endSec: 17 * 3600 },
    ])
    assert.equal(FLEX_BREAK_ALLOWANCE_SEC, 15 * 60)
    assert.equal(BACHE_MIN_SECONDS, 10 * 60)
  })
})

describe("buildDayTimeline — detección lunch-only (sin breaks fijos)", () => {
  it("hueco 10:50–11:30 → UN bache de 40 min (la ex-ventana fija ya no resta)", () => {
    const timeline = buildDayTimeline([
      // t1 [10:49–10:50], t2 [11:30–11:31] → gap 10:50→11:30.
      delivery("t1", 10, 50, 60),
      delivery("t2", 11, 31, 60),
    ])
    // Sin cortes fijos: el gap viaja entero (el permitido flexible lo aplica
    // el agregado, no la timeline).
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].seconds, 40 * 60)
    assert.equal(timeline.totals.gapSeconds, 40 * 60)
    assert.deepEqual(timeline.lunchWindows, [])
    assert.deepEqual(timeline.breakWindows, [])
  })

  it("hueco 11:02–11:12 (antes entero dentro del break) → bache de 10 min", () => {
    const timeline = buildDayTimeline([
      delivery("t1", 11, 2, 60),
      delivery("t2", 11, 13, 60),
    ])
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].seconds, 10 * 60)
    assert.equal(timeline.totals.gapSeconds, 10 * 60)
    assert.deepEqual(timeline.breakWindows, [])
  })

  it("hueco de TARDE 15:55–16:20 → 25 min (la ex-ventana fija ya no resta)", () => {
    const timeline = buildDayTimeline([
      delivery("t1", 15, 55, 60),
      delivery("t2", 16, 21, 60),
    ])
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].seconds, 25 * 60)
    assert.equal(timeline.totals.gapSeconds, 25 * 60)
    assert.deepEqual(timeline.breakWindows, [])
  })

  it("gap que no toca ninguna ex-ventana queda intacto (09:00–09:30 → 30 min)", () => {
    const timeline = buildDayTimeline([
      delivery("t1", 9, 0, 60),
      delivery("t2", 9, 30, 0),
    ])
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].seconds, 30 * 60)
    assert.deepEqual(timeline.breakWindows, [])
  })

  it("borde de ex-ventana sin gracia que restar: 10:59–11:01 → 2 min", () => {
    const timeline = buildDayTimeline([
      delivery("t1", 10, 59, 60),
      delivery("t2", 11, 2, 60),
    ])
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].seconds, 2 * 60)
    assert.deepEqual(timeline.breakWindows, [])
  })
})

describe("effectiveGapSeconds — Sheets lunch-only (cómputo puro)", () => {
  const ts = (time: string): string => `2026-08-24 ${time}`

  it("gap 10:50→11:30 → 40 min (sin resta fija)", () => {
    assert.equal(effectiveGapSeconds(ts("10:50:00"), ts("11:30:00")), 40 * 60)
  })

  it("gap en la ex-ventana 11:02→11:12 → 10 min", () => {
    assert.equal(effectiveGapSeconds(ts("11:02:00"), ts("11:12:00")), 10 * 60)
  })

  it("tarde: 15:55→16:20 → 25 min", () => {
    assert.equal(effectiveGapSeconds(ts("15:55:00"), ts("16:20:00")), 25 * 60)
  })

  it("gap que no toca ninguna ex-ventana no cambia (09:00→09:30 → 30 min)", () => {
    assert.equal(effectiveGapSeconds(ts("09:00:00"), ts("09:30:00")), 30 * 60)
  })

  it("borde 10:59→11:01 → 2 min", () => {
    assert.equal(effectiveGapSeconds(ts("10:59:00"), ts("11:01:00")), 2 * 60)
  })

  it("el almuerzo conserva su gracia (12:50→14:10 → 10 min)", () => {
    assert.equal(effectiveGapSeconds(ts("12:50:00"), ts("14:10:00")), 10 * 60)
  })
})

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedMember(userId: string, name: string): Promise<string> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

async function seedPerson(id: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString(), email],
  })
}

describe("getBacheWindowsCore — Sheets lunch-only + break flexible (BD temporal)", () => {
  it("gap 10:50→11:30 → UNA ventana de 40 min crudos con 15 automáticos (total neto 25)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const member = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    const date = "2026-08-25"
    await insertSheetRows(task.id, [
      { memberId: member, date, result: "done", timestampStart: `${date} 10:49:00`, timestampEnd: `${date} 10:50:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId: member, date, result: "done", timestampStart: `${date} 11:30:00`, timestampEnd: `${date} 11:31:00`, elapsedSeconds: 60, sortOrder: 2 },
    ])

    const result = await getBacheWindowsCore(task.id, member, date, date)

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.windows.length, 1)
    assert.deepEqual(
      { from: result.data.windows[0].from, to: result.data.windows[0].to, minutes: result.data.windows[0].minutes },
      { from: "10:50", to: "11:30", minutes: 40 },
    )
    // La ventana sigue cruda (40′) pero consume el permitido de la franja.
    assert.equal(result.data.windows[0].autoBreak, true)
    assert.equal(result.data.windows[0].autoBreakSeconds, 15 * 60)
    assert.equal(result.data.totalMinutes, 25)
  })
})

describe("getPmBachesOverview — plataforma lunch-only + break flexible (BD temporal)", () => {
  it("bache Supabase 10:50→11:30 → UN gap de 40 min con 15 de break automático (neto 25)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedMember("u-alfa", "Juan Muñoz")
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    // t1 fin 10:50 ART, t2 inicio 11:30 ART → gap de 40 min lunch-only.
    // Tareas cortas (<10 min net, sin self) para aislar el gap inter.
    await upsertDelivery({
      eventId: 1,
      schemaId: "s1",
      taskId: "t1",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: "2026-08-25T13:50:00.000Z", // 10:50 ART
      durationSeconds: 300,
    })
    await upsertDelivery({
      eventId: 2,
      schemaId: "s1",
      taskId: "t2",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: "2026-08-25T14:35:00.000Z", // 11:35 ART → inicio 11:30 ART
      durationSeconds: 300,
    })

    const groups = await getPmBachesOverview("2026-08-25", "2026-08-25")

    assert.equal(groups.length, 1)
    const [person] = groups[0].persons
    assert.equal(person.displayName, "Juan Muñoz")
    assert.equal(person.totalSeconds, 40 * 60)
    // El primer bache ≥10 min de la franja consume 15 min automáticos.
    assert.equal(person.autoBreakSeconds, 15 * 60)
    assert.equal(person.autoBreakCount, 1)
    assert.equal(person.netSeconds, 25 * 60)
    // Parcial (15 break + 25 bache): sigue contando como bache pendiente.
    assert.equal(person.netCount, 1)
    const supa = person.tasks.find((entry) => entry.taskId === "supabase:s1")
    assert.ok(supa)
    assert.deepEqual(supa.baches, [
      { date: "2026-08-25", from: "10:50", to: "11:30", seconds: 40 * 60, justified: false, justificationMotive: null, autoBreak: true, autoBreakSeconds: 15 * 60, kind: "gap" },
    ])
  })
})

/**
 * Consistencia overview ↔ diálogo PM (decisión 2026-09-16): para los MISMOS
 * gaps, `getBacheWindowsCore` (diálogo, fuente única `applyFlexBreaks`)
 * descuenta el mismo permitido que `aggregateBachesOverview` (vía
 * `getPmBachesOverview`): mismas ventanas, mismo piso, mismo alcance por
 * (persona, tarea, fecha, ventana).
 */
describe("consistencia overview ↔ diálogo PM — mismo permitido flexible", () => {
  async function seedSheetsGap(
    rows: Array<{ start: string; end: string }>,
  ): Promise<{ taskId: string; memberId: string; date: string }> {
    await seedUser("u-alfa", "alfa", "Alfa")
    const memberId = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    const date = "2026-08-25"
    await insertSheetRows(
      task.id,
      rows.map((row, index) => ({
        memberId,
        date,
        result: "done",
        timestampStart: `${date} ${row.start}`,
        timestampEnd: `${date} ${row.end}`,
        elapsedSeconds: 60,
        sortOrder: index + 1,
      })),
    )
    return { taskId: task.id, memberId, date }
  }

  async function overviewTask(taskId: string) {
    const groups = await getPmBachesOverview("2026-08-25", "2026-08-25")
    assert.equal(groups.length, 1)
    const [person] = groups[0].persons
    const task = person.tasks.find((entry) => entry.taskId === taskId)
    assert.ok(task)
    return { person, task }
  }

  it("Sheets 11:30→12:00 (30 min): diálogo y overview netean 15 (parcial, cuenta 1)", async () => {
    const { taskId, memberId, date } = await seedSheetsGap([
      { start: "11:25:00", end: "11:30:00" },
      { start: "12:00:00", end: "12:05:00" },
    ])

    const dialog = await getBacheWindowsCore(taskId, memberId, date, date)
    assert.equal(dialog.ok, true)
    if (!dialog.ok) return
    assert.equal(dialog.data.windows.length, 1)
    assert.equal(dialog.data.windows[0].autoBreak, true)
    assert.equal(dialog.data.windows[0].autoBreakSeconds, 15 * 60)
    assert.equal(dialog.data.totalMinutes, 15)

    const { task } = await overviewTask(taskId)
    assert.equal(task.baches.length, 1)
    assert.equal(task.baches[0].autoBreak, true)
    assert.equal(task.baches[0].autoBreakSeconds, 15 * 60)
    assert.equal(task.netSeconds, 15 * 60)
    assert.equal(task.netCount, 1)
    // Mismo neto por los dos paths.
    assert.equal(dialog.data.totalMinutes * 60, task.netSeconds)
  })

  it("Sheets 11:05→11:18 (13 min, 10–15 total): entero a break en ambos (neto 0)", async () => {
    const { taskId, memberId, date } = await seedSheetsGap([
      { start: "11:00:00", end: "11:05:00" },
      { start: "11:18:00", end: "11:23:00" },
    ])

    const dialog = await getBacheWindowsCore(taskId, memberId, date, date)
    assert.equal(dialog.ok, true)
    if (!dialog.ok) return
    assert.equal(dialog.data.windows[0].autoBreak, true)
    assert.equal(dialog.data.windows[0].autoBreakSeconds, 13 * 60)
    assert.equal(dialog.data.totalMinutes, 0)

    const { task } = await overviewTask(taskId)
    assert.equal(task.netSeconds, 0)
    assert.equal(task.netCount, 0)
    assert.equal(dialog.data.totalMinutes * 60, task.netSeconds)
  })

  it("Sheets segundo bache en la ventana: solo el primero descuenta en ambos", async () => {
    const { taskId, memberId, date } = await seedSheetsGap([
      { start: "11:00:00", end: "11:05:00" },
      { start: "11:18:00", end: "11:23:00" },
      { start: "11:43:00", end: "11:48:00" },
    ])

    const dialog = await getBacheWindowsCore(taskId, memberId, date, date)
    assert.equal(dialog.ok, true)
    if (!dialog.ok) return
    assert.equal(dialog.data.windows.length, 2)
    const byFrom = new Map(dialog.data.windows.map((w) => [w.from, w]))
    assert.equal(byFrom.get("11:05")?.autoBreak, true)
    assert.equal(byFrom.get("11:05")?.autoBreakSeconds, 13 * 60)
    assert.equal(byFrom.get("11:23")?.autoBreak, false)
    // Neto: 0 (entero a break) + 20 min del segundo.
    assert.equal(dialog.data.totalMinutes, 20)

    const { task } = await overviewTask(taskId)
    assert.equal(task.netSeconds, 20 * 60)
    assert.equal(task.netCount, 1)
    assert.equal(dialog.data.totalMinutes * 60, task.netSeconds)
  })

  it("Supabase 10:50→11:30 (40 min): diálogo y overview netean 25", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedMember("u-alfa", "Juan Muñoz")
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    await upsertDelivery({
      eventId: 1,
      schemaId: "s1",
      taskId: "t1",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: "2026-08-25T13:50:00.000Z", // 10:50 ART
      durationSeconds: 300,
    })
    await upsertDelivery({
      eventId: 2,
      schemaId: "s1",
      taskId: "t2",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: "2026-08-25T14:35:00.000Z", // 11:35 ART → inicio 11:30 ART
      durationSeconds: 300,
    })

    const dialog = await getBacheWindowsCore("supabase:s1", "", "2026-08-25", "2026-08-25", null, "juan.munoz")
    assert.equal(dialog.ok, true)
    if (!dialog.ok) return
    assert.equal(dialog.data.windows.length, 1)
    assert.deepEqual(
      { from: dialog.data.windows[0].from, to: dialog.data.windows[0].to, minutes: dialog.data.windows[0].minutes },
      { from: "10:50", to: "11:30", minutes: 40 },
    )
    assert.equal(dialog.data.windows[0].autoBreak, true)
    assert.equal(dialog.data.windows[0].autoBreakSeconds, 15 * 60)
    assert.equal(dialog.data.totalMinutes, 25)

    const groups = await getPmBachesOverview("2026-08-25", "2026-08-25")
    const [person] = groups[0].persons
    const supa = person.tasks.find((entry) => entry.taskId === "supabase:s1")
    assert.ok(supa)
    assert.equal(supa.netSeconds, 25 * 60)
    assert.equal(supa.baches[0].autoBreakSeconds, 15 * 60)
    // Mismo neto por los dos paths.
    assert.equal(dialog.data.totalMinutes * 60, supa.netSeconds)
  })
})
