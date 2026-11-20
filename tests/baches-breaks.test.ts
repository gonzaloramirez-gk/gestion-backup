/**
 * Breaks oficiales de la jornada (spec del usuario 2026-09-14) — mañana
 * 11:00–11:15 y tarde 16:00–16:15 ART. Se tratan IGUAL que el almuerzo (el
 * tramo del gap que cae dentro no es bache) pero SIN gracia: se resta el
 * tramo exacto. Fuente única: lib/domain/baches.ts (BREAK_WINDOWS_SEC).
 *
 * Cubre las dos fuentes:
 * - Supabase (dominio): buildDayTimeline emite breakWindows + totales netos.
 * - Sheets: effectiveGapSeconds (cómputo puro) y getBacheWindowsCore
 *   (recompute real contra task_sheet_rows en la BD temporal).
 * - Plataforma con BD: getPmBachesOverview (buildDayTimeline + buildSupabaseBaches).
 *
 * Patrón tests/baches-overview.test.ts / pm-dashboard-baches.test.ts
 * (node:test + temp-file libsql).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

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

describe("buildDayTimeline — breaks oficiales (timeline Supabase)", () => {
  it("break tomado 10:50–11:30 → 10 min + 15 min de bache (25 min) y ventana de break 11:00–11:15", () => {
    const timeline = buildDayTimeline([
      // t1 [10:49–10:50], t2 [11:30–11:31] → gap 10:50→11:30.
      delivery("t1", 10, 50, 60),
      delivery("t2", 11, 31, 60),
    ])
    // El tramo 11:00–11:15 no es bache: quedan los DOS bordes amarillos.
    assert.equal(timeline.gaps.length, 2)
    assert.deepEqual(
      timeline.gaps.map((gap) => gap.seconds),
      [10 * 60, 15 * 60],
    )
    assert.equal(timeline.totals.gapSeconds, 25 * 60)
    assert.deepEqual(timeline.lunchWindows, [])
    assert.equal(timeline.breakWindows.length, 1)
    assert.deepEqual(timeline.breakWindows[0], {
      fromIso: artIso(11, 0),
      toIso: artIso(11, 15),
      seconds: 15 * 60,
      reason: "break-morning",
    })
  })

  it("bache ENTERO dentro del break (11:02–11:12) → 0 bache y break expuesto", () => {
    const timeline = buildDayTimeline([
      delivery("t1", 11, 2, 60),
      delivery("t2", 11, 13, 60),
    ])
    assert.deepEqual(timeline.gaps, [])
    assert.equal(timeline.totals.gapSeconds, 0)
    assert.equal(timeline.breakWindows.length, 1)
    assert.deepEqual(timeline.breakWindows[0], {
      fromIso: artIso(11, 2),
      toIso: artIso(11, 12),
      seconds: 10 * 60,
      reason: "break-morning",
    })
  })

  it("break de la TARDE (16:00–16:15): gap 15:55–16:20 → 10 min efectivos", () => {
    const timeline = buildDayTimeline([
      delivery("t1", 15, 55, 60),
      delivery("t2", 16, 21, 60),
    ])
    assert.deepEqual(
      timeline.gaps.map((gap) => gap.seconds),
      [5 * 60, 5 * 60],
    )
    assert.equal(timeline.totals.gapSeconds, 10 * 60)
    assert.deepEqual(timeline.breakWindows, [
      { fromIso: artIso(16, 0), toIso: artIso(16, 15), seconds: 15 * 60, reason: "break-afternoon" },
    ])
  })

  it("gap que NO toca el break queda intacto (09:00–09:30 → 30 min)", () => {
    const timeline = buildDayTimeline([
      delivery("t1", 9, 0, 60),
      delivery("t2", 9, 30, 0),
    ])
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].seconds, 30 * 60)
    assert.deepEqual(timeline.breakWindows, [])
  })

  it("SIN gracia: gap 10:59–11:01 resta solo 1 min (no los 5 del almuerzo)", () => {
    const timeline = buildDayTimeline([
      delivery("t1", 10, 59, 60),
      delivery("t2", 11, 2, 60),
    ])
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].seconds, 60)
    assert.deepEqual(timeline.breakWindows, [
      { fromIso: artIso(11, 0), toIso: artIso(11, 1), seconds: 60, reason: "break-morning" },
    ])
  })
})

describe("effectiveGapSeconds — breaks en Sheets (cómputo puro)", () => {
  const ts = (time: string): string => `2026-08-24 ${time}`

  it("gap 10:50→11:30 → 25 min (resta exacta del break)", () => {
    assert.equal(effectiveGapSeconds(ts("10:50:00"), ts("11:30:00")), 25 * 60)
  })

  it("gap entero dentro del break → 0", () => {
    assert.equal(effectiveGapSeconds(ts("11:02:00"), ts("11:12:00")), 0)
  })

  it("break de la tarde: 15:55→16:20 → 10 min", () => {
    assert.equal(effectiveGapSeconds(ts("15:55:00"), ts("16:20:00")), 10 * 60)
  })

  it("gap que no toca ningún break no cambia (09:00→09:30 → 30 min)", () => {
    assert.equal(effectiveGapSeconds(ts("09:00:00"), ts("09:30:00")), 30 * 60)
  })

  it("sin gracia: 10:59→11:01 → 1 min", () => {
    assert.equal(effectiveGapSeconds(ts("10:59:00"), ts("11:01:00")), 60)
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

describe("getBacheWindowsCore — Sheets con break (BD temporal)", () => {
  it("gap 10:50→11:30 → UNA ventana de 25 min (break descontado)", async () => {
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
      { from: "10:50", to: "11:30", minutes: 25 },
    )
    assert.equal(result.data.totalMinutes, 25)
  })
})

describe("getPmBachesOverview — plataforma con break (BD temporal)", () => {
  it("bache Supabase 10:50→11:30 → 25 min en DOS tramos (break descontado)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedMember("u-alfa", "Juan Muñoz")
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    // t1 fin 10:50 ART, t2 inicio 11:30 ART → gap de 40 min con break adentro.
    // Tareas cortas (<10 min net, sin self) para aislar el split del break.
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
    // Bache del hueco (25 min) + remanente intra de las dos tareas de 5 min
    // (300 − 120 = 180 s cada una) = 1860 s (modelo intra 2026-11-13).
    assert.equal(person.totalSeconds, 25 * 60 + 2 * 180)
    const supa = person.tasks.find((entry) => entry.taskId === "supabase:s1")
    assert.ok(supa)
    assert.deepEqual(supa.baches, [
      { date: "2026-08-25", from: "10:50", to: "11:00", seconds: 10 * 60, justified: false, justificationMotive: null, kind: "gap" },
      { date: "2026-08-25", from: "11:15", to: "11:30", seconds: 15 * 60, justified: false, justificationMotive: null, kind: "gap" },
    ])
  })
})
