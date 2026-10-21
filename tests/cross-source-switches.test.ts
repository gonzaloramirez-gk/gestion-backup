/**
 * Tracker inteligente cross-fuente — Sheets + Supabase como UNA timeline
 * (lib/domain/seguimiento.ts: buildUnifiedDayTimeline + claves unificadas).
 *
 * Cubre las 4 direcciones (Sheets→Supabase, Supabase→Sheets, Sheets→Sheets
 * otra tarea, Supabase→Supabase otra iniciativa) + retorno A→B→A +
 * exclusión de los huecos cubiertos de los totales + interplay con el
 * almuerzo + hook de cobertura de computeSheetGaps + supresión real de la
 * notificación worker-side por cobertura en planilla.
 *
 * Tiempos: las ventanas de planilla son hora local ART ("YYYY-MM-DD
 * HH:MM:SS") y las entregas Supabase son ISO UTC — los helpers convierten
 * ambas al mismo instante (ART = UTC−3 fijo).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  buildUnifiedDayTimeline,
  intervalsOverlapMs,
  parseSheetTimestampMs,
  sheetInitiativeKey,
} from "@/lib/domain/seguimiento"
import { computeSheetGaps, recomputeTaskSheetDates } from "@/lib/services/task-sheets"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertTask } from "@/lib/db/repos/tasks"
import { detectSupabaseLongGaps } from "@/lib/services/seguimiento"
import { todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-10-09"

/** Hora ART (wall) → ISO UTC ("09:00 ART" = "12:00Z"). */
function artToUtcIso(hour: number, minute = 0): string {
  return new Date(Date.UTC(2026, 9, 9, hour + 3, minute)).toISOString()
}

/** Timestamp de planilla ("YYYY-MM-DD HH:MM:SS", hora local ART). */
function sheetTs(hour: number, minute: number, second = 0): string {
  const pad = (n: number): string => String(n).padStart(2, "0")
  return `${DAY} ${pad(hour)}:${pad(minute)}:${pad(second)}`
}

function supa(
  taskId: string,
  endHour: number,
  endMinute: number,
  schema: string | null,
  name: string | null = null,
  durationSeconds = 60,
) {
  return {
    task_id: taskId,
    submitted_at: artToUtcIso(endHour, endMinute),
    duration_seconds: durationSeconds,
    attempt_number: 1,
    schema_id: schema,
    initiative_name: name,
  }
}

function sheetTask(taskId: string, taskTitle: string, ranges: Array<[number, number, number, number]>) {
  return {
    taskId,
    taskTitle,
    windows: ranges.map(([sh, sm, eh, em]) => ({ start: sheetTs(sh, sm), end: sheetTs(eh, em) })),
  }
}

describe("parseSheetTimestampMs — hora local ART → ms UTC", () => {
  it("09:00 ART wall = 12:00Z", () => {
    assert.equal(parseSheetTimestampMs(`${DAY} 09:00:00`), Date.UTC(2026, 9, 9, 12, 0, 0))
  })

  it("formato inválido, rangos imposibles y vacío → null", () => {
    assert.equal(parseSheetTimestampMs("2026-10-09T12:00:00.000Z"), null)
    assert.equal(parseSheetTimestampMs(`${DAY} 25:00:00`), null)
    assert.equal(parseSheetTimestampMs("2026-13-09 09:00:00"), null)
    assert.equal(parseSheetTimestampMs(""), null)
    assert.equal(parseSheetTimestampMs(null), null)
  })
})

describe("intervalsOverlapMs — borde tocado no cubre", () => {
  it("interior sí, borde exacto no", () => {
    assert.equal(intervalsOverlapMs(0, 10, 5, 15), true)
    assert.equal(intervalsOverlapMs(0, 10, 10, 20), false)
    assert.equal(intervalsOverlapMs(0, 10, 20, 30), false)
  })
})

describe("buildUnifiedDayTimeline — Sheets→Supabase es switch y no suma", () => {
  it("gap 09:30→10:29 cubierto: 1 switch cross + el intra-bache de la fila", () => {
    const timeline = buildUnifiedDayTimeline({
      supabaseRows: [supa("t1", 10, 30, "schema-b", "Beta")],
      sheetTasks: [sheetTask("planilla-a", "Planilla A", [[9, 0, 9, 30]])],
    })
    assert.equal(timeline.switches.length, 1)
    assert.equal(timeline.switches[0].fromSchema, sheetInitiativeKey("planilla-a"))
    assert.equal(timeline.switches[0].toSchema, "schema-b")
    assert.equal(timeline.switches[0].fromName, "Planilla A")
    assert.equal(timeline.switches[0].toName, "Beta")
    // 2 gaps: el switch cubierto + el intra-bache de la fila de planilla
    // (30 min netos → work 3 min + bache 27 min, modelo 2026-09-30).
    assert.equal(timeline.gaps.length, 2)
    const switchGap = timeline.gaps.find((gap) => gap.coveredBySwitch)
    assert.ok(switchGap)
    assert.equal(switchGap.coveringSource, "cross")
    assert.equal(switchGap.coverFromName, "Planilla A")
    assert.equal(switchGap.coverToName, "Beta")
    // 59 min cubiertos: fuera de los totales, expuestos aparte + el intra.
    assert.equal(timeline.totals.gapSeconds, 27 * 60)
    assert.equal(timeline.totals.coveredGapSeconds, 59 * 60)
    assert.equal(timeline.totals.workSeconds, 180 + 60)
    assert.equal(timeline.totals.activePct, Math.round(((180 + 60) / (180 + 60 + 27 * 60)) * 100))
    // Intervalos con fuente para el render.
    assert.deepEqual(
      timeline.intervals.map((i) => i.source),
      ["sheets", "supabase"],
    )
  })
})

describe("buildUnifiedDayTimeline — Supabase→Sheets es switch y no suma", () => {
  it("gap cubierto en la dirección inversa", () => {
    const timeline = buildUnifiedDayTimeline({
      supabaseRows: [supa("t1", 9, 30, "schema-a", "Alpha")],
      sheetTasks: [sheetTask("planilla-b", "Planilla B", [[10, 0, 10, 30]])],
    })
    // Supabase [09:29−09:30] → Sheets [10:00−10:30]: 30 min cubiertos.
    assert.equal(timeline.switches.length, 1)
    assert.equal(timeline.switches[0].fromSchema, "schema-a")
    assert.equal(timeline.switches[0].toSchema, sheetInitiativeKey("planilla-b"))
    assert.equal(timeline.gaps.length, 2)
    const switchGap = timeline.gaps.find((gap) => gap.coveredBySwitch)
    assert.ok(switchGap)
    assert.equal(switchGap.coveringSource, "cross")
    assert.equal(timeline.totals.gapSeconds, 27 * 60, "el intra-bache de la fila de planilla")
    assert.equal(timeline.totals.coveredGapSeconds, 30 * 60)
  })
})

describe("buildUnifiedDayTimeline — Sheets→Sheets (otra tarea) es switch", () => {
  it("dos planillas distintas: el hueco entre tareas no es bache", () => {
    const timeline = buildUnifiedDayTimeline({
      sheetTasks: [
        sheetTask("task-a", "Tarea A", [[9, 0, 9, 30]]),
        sheetTask("task-b", "Tarea B", [[10, 0, 10, 30]]),
      ],
    })
    assert.equal(timeline.switches.length, 1)
    assert.equal(timeline.switches[0].fromSchema, sheetInitiativeKey("task-a"))
    assert.equal(timeline.switches[0].toSchema, sheetInitiativeKey("task-b"))
    assert.equal(timeline.gaps.length, 3, "switch + el intra-bache de cada fila")
    const switchGap = timeline.gaps.find((gap) => gap.coveredBySwitch)
    assert.ok(switchGap)
    assert.equal(switchGap.coveringSource, "sheets")
    assert.equal(timeline.totals.gapSeconds, 2 * 27 * 60)
    assert.equal(timeline.totals.coveredGapSeconds, 30 * 60)
  })

  it("misma tarea de planilla seguida: hueco REAL que sí suma", () => {
    const timeline = buildUnifiedDayTimeline({
      sheetTasks: [sheetTask("task-a", "Tarea A", [[9, 0, 9, 30]]), sheetTask("task-a", "Tarea A", [[10, 0, 10, 30]])],
    })
    assert.deepEqual(timeline.switches, [])
    assert.equal(timeline.gaps.length, 3)
    assert.equal(timeline.gaps[0].coveredBySwitch, false)
    assert.equal(timeline.totals.gapSeconds, 30 * 60 + 2 * 27 * 60)
    assert.equal(timeline.totals.coveredGapSeconds, 0)
  })
})

describe("buildUnifiedDayTimeline — Supabase→Supabase por la vía unificada", () => {
  it("otra iniciativa: cubierto y excluido de totales", () => {
    const timeline = buildUnifiedDayTimeline({
      supabaseRows: [supa("t1", 9, 30, "schema-a", "Alpha"), supa("t2", 10, 30, "schema-b", "Beta")],
    })
    assert.equal(timeline.switches.length, 1)
    assert.equal(timeline.gaps[0].coveredBySwitch, true)
    assert.equal(timeline.gaps[0].coveringSource, "supabase")
    assert.equal(timeline.totals.gapSeconds, 0)
    assert.equal(timeline.totals.coveredGapSeconds, 59 * 60)
  })

  it("misma iniciativa: hueco real que sí suma", () => {
    const timeline = buildUnifiedDayTimeline({
      supabaseRows: [supa("t1", 9, 30, "schema-a", "Alpha"), supa("t2", 10, 30, "schema-a", "Alpha")],
    })
    assert.deepEqual(timeline.switches, [])
    assert.equal(timeline.gaps[0].coveredBySwitch, false)
    assert.equal(timeline.totals.gapSeconds, 59 * 60)
  })
})

describe("buildUnifiedDayTimeline — retorno A→B→A cross-fuente", () => {
  it("deja A, trabaja en B, vuelve a A: 2 switches con retorno, 0 bache", () => {
    const timeline = buildUnifiedDayTimeline({
      supabaseRows: [supa("t-b", 10, 30, "schema-b", "Beta")],
      sheetTasks: [
        sheetTask("planilla-a", "Planilla A", [[9, 0, 9, 30]]),
        sheetTask("planilla-a", "Planilla A", [[11, 0, 11, 30]]),
      ],
    })
    assert.equal(timeline.switches.length, 2)
    assert.equal(timeline.switches[0].returnedAtIso, artToUtcIso(11, 0))
    assert.equal(timeline.switches[1].returnedAtIso, null)
    assert.equal(timeline.gaps.length, 4, "2 switches cubiertos + 2 intra-baches de planilla")
    assert.equal(timeline.gaps.filter((gap) => gap.coveredBySwitch).length, 2)
    // Intra: 27 min (09:00–09:30) + 12 min (11:00–11:30: el break 11:00–11:15
    // se resta del net → 900 s netos − 180 = 720 s de intra).
    assert.equal(timeline.totals.gapSeconds, 27 * 60 + 12 * 60)
    // 09:30→10:29 (59 min) + 10:30→11:00 (30 min).
    assert.equal(timeline.totals.coveredGapSeconds, 89 * 60)
  })
})

describe("buildUnifiedDayTimeline — namespaces aislados por fuente", () => {
  it("mismo id crudo en ambas fuentes igual es switch (sheets:task-x ≠ task-x)", () => {
    const timeline = buildUnifiedDayTimeline({
      supabaseRows: [supa("t1", 9, 30, "task-x", "Supa X")],
      sheetTasks: [sheetTask("task-x", "Planilla X", [[10, 0, 10, 30]])],
    })
    // Sin namespace colisionarían y el hueco parecería misma iniciativa.
    assert.equal(timeline.switches.length, 1)
    assert.equal(timeline.gaps[0].coveredBySwitch, true)
  })
})

describe("buildUnifiedDayTimeline — interplay con el almuerzo", () => {
  it("switch que cruza 12:55–14:05: el almuerzo no suma, las piezas cubiertas tampoco", () => {
    const timeline = buildUnifiedDayTimeline({
      supabaseRows: [supa("t-b", 13, 11, "schema-b", "Beta")],
      sheetTasks: [
        sheetTask("planilla-a", "Planilla A", [[12, 40, 12, 50]]),
        sheetTask("planilla-a", "Planilla A", [[14, 10, 14, 20]]),
      ],
    })
    // Gap1 12:50→13:10: bruto 20 min − almuerzo 15 min = pieza 5 min cubierta.
    // Gap2 13:11→14:10: bruto 59 min − almuerzo 54 min = pieza 5 min cubierta.
    assert.equal(timeline.switches.length, 2)
    assert.equal(timeline.switches[0].returnedAtIso, artToUtcIso(14, 10))
    assert.equal(timeline.gaps.length, 4, "2 switches cubiertos + 2 intra-baches de planilla")
    assert.deepEqual(
      timeline.gaps.filter((gap) => gap.coveredBySwitch).map((g) => g.seconds),
      [5 * 60, 5 * 60],
    )
    assert.equal(timeline.lunchWindows.length, 2)
    assert.deepEqual(
      timeline.lunchWindows.map((w) => w.seconds),
      [15 * 60, 54 * 60],
    )
    // Cada fila de planilla (10 min netos) aporta 3 min de trabajo + 7 min intra.
    assert.equal(timeline.totals.gapSeconds, 2 * 7 * 60)
    assert.equal(timeline.totals.coveredGapSeconds, 10 * 60)
  })
})

describe("computeSheetGaps — hook de cobertura cross-fuente", () => {
  const date = "2026-08-10"
  const rows = (taskId = "task-x") => [
    {
      id: 1,
      taskId,
      memberId: "m1",
      date,
      result: "done" as const,
      timestampStart: `${date} 09:00:00`,
      timestampEnd: `${date} 09:05:00`,
      elapsedSeconds: 300,
      sortOrder: 1,
    },
    {
      id: 2,
      taskId,
      memberId: "m1",
      date,
      result: "done" as const,
      timestampStart: `${date} 09:45:00`,
      timestampEnd: `${date} 09:50:00`,
      elapsedSeconds: 300,
      sortOrder: 2,
    },
  ]

  it("sin cobertura: gap 40 min → señal (compatibilidad)", () => {
    assert.equal(computeSheetGaps(rows()).length, 1)
  })

  it("cobertura que pisa la ventana → sin señal (cambio de iniciativa)", () => {
    const coverage = new Map([["m1|2026-08-10", [{ startSec: 9 * 3600 + 20 * 60, endSec: 9 * 3600 + 30 * 60 }]]])
    assert.deepEqual(computeSheetGaps(rows(), new Map(), coverage), [])
  })

  it("cobertura fuera de la ventana → sigue la señal", () => {
    const coverage = new Map([["m1|2026-08-10", [{ startSec: 11 * 3600, endSec: 11 * 3600 + 30 * 60 }]]])
    assert.equal(computeSheetGaps(rows(), new Map(), coverage).length, 1)
  })

  it("cobertura de OTRO miembro no tapa (key memberId|date)", () => {
    const coverage = new Map([["m2|2026-08-10", [{ startSec: 9 * 3600, endSec: 10 * 3600 }]]])
    assert.equal(computeSheetGaps(rows(), new Map(), coverage).length, 1)
  })
})

describe("detectSupabaseLongGaps — cobertura en planilla suprime el aviso", () => {
  let db: Client
  const TODAY = todayISO()
  /** 12:00Z = 09:00 ART (fuera de la gracia de almuerzo). */
  const at = (hourUtc: number, minuteUtc = 0): string =>
    `${TODAY}T${String(hourUtc).padStart(2, "0")}:${String(minuteUtc).padStart(2, "0")}:00.000Z`

  beforeEach(async () => {
    await resetDb()
    db = await testDb()
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
      args: ["sup-a", "sup.a@grupokelsoft.com", "hash", "Celula A", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: ["juan.munoz", "juan.munoz", "Juan Muñoz", new Date().toISOString(), "juan.munoz@grupokelsoft.com"],
    })
    const now = new Date().toISOString()
    await db.execute({
      sql: `INSERT INTO members
            (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
            VALUES (?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?, ?)`,
      args: ["m-juan", "sup-a", "Juan Muñoz", now, now, "juan.munoz"],
    })
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
  })

  let nextEventId = 1
  async function deliver(submittedAt: string): Promise<void> {
    await upsertDelivery({
      eventId: nextEventId++,
      schemaId: "s1",
      taskId: `t-${nextEventId}`,
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt,
      durationSeconds: 60,
    })
  }

  async function insertSheetRow(startWall: string, endWall: string): Promise<void> {
    await db.execute({
      sql: `INSERT INTO task_sheet_rows
            (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order)
            VALUES (?, ?, ?, 'done', ?, ?, 1800, 1)`,
      args: ["task-x", "m-juan", TODAY, `${TODAY} ${startWall}`, `${TODAY} ${endWall}`],
    })
  }

  it("hueco Supabase 12:00→12:59Z con trabajo en planilla 09:10–09:40 ART → no notifica", async () => {
    await deliver(at(12))
    await deliver(at(13))
    await insertSheetRow("09:10:00", "09:40:00")

    assert.equal(await detectSupabaseLongGaps(TODAY), 0)
    const count = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })
    assert.equal(Number((count.rows[0] as unknown as { n: number }).n), 0)
  })

  it("control: planilla fuera del hueco (15:00 ART) → sí notifica", async () => {
    await deliver(at(12))
    await deliver(at(13))
    await insertSheetRow("15:00:00", "15:10:00")

    assert.equal(await detectSupabaseLongGaps(TODAY), 1)
  })
})

/**
 * Paridad Slack ↔ UI (fix 2026-09-22): los detectores worker-side suprimían
 * menos que el overview — un hueco cubierto por otra iniciativa igual creaba
 * la notificación in-app (y con token, el DM de Slack >25min, que se manda
 * solo cuando la señal es nueva). Misma cobertura que la UI en ambas
 * direcciones + el idle-span nunca cubre ("inactividad probada no cubre").
 */
describe("slack-coverage parity — hueco >25min cubierto no notifica (ambas direcciones)", () => {
  let db: Client
  const TODAY = todayISO()
  /** Hora UTC → ISO del día de hoy. */
  const at = (hourUtc: number, minuteUtc = 0): string =>
    `${TODAY}T${String(hourUtc).padStart(2, "0")}:${String(minuteUtc).padStart(2, "0")}:00.000Z`

  async function seedRoster(memberIds: string[] = ["m-juan"]): Promise<void> {
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
      args: ["sup-a", "sup.a@grupokelsoft.com", "hash", "Celula A", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
      args: ["sup-b", "sup.b@grupokelsoft.com", "hash", "Celula A", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: ["juan.munoz", "juan.munoz", "Juan Muñoz", new Date().toISOString(), "juan.munoz@grupokelsoft.com"],
    })
    const now = new Date().toISOString()
    let n = 0
    for (const memberId of memberIds) {
      n += 1
      // Un member por user (UNIQUE person_id+user_id): el segundo member de la
      // misma persona cuelga de otro user de la misma célula.
      const userId = n === 1 ? "sup-a" : "sup-b"
      await db.execute({
        sql: `INSERT INTO members
              (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
              VALUES (?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?, ?)`,
        args: [`${memberId}`, userId, `Juan Muñoz ${n}`, now, now, "juan.munoz"],
      })
    }
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
  }

  beforeEach(async () => {
    await resetDb()
    db = await testDb()
  })

  async function countNotifications(): Promise<number> {
    const count = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })
    return Number((count.rows[0] as unknown as { n: number }).n)
  }

  /** Entrega Supabase que cubre [fromArt, toArt] (horas ART "HH:MM"). */
  async function deliverCover(fromArt: string, toArt: string, eventId: number): Promise<void> {
    const [fh, fm] = fromArt.split(":").map(Number)
    const [th, tm] = toArt.split(":").map(Number)
    const endUtcH = th + 3
    await upsertDelivery({
      eventId,
      schemaId: "s1",
      taskId: `t-cover-${eventId}`,
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: `${TODAY}T${String(endUtcH).padStart(2, "0")}:${String(tm).padStart(2, "0")}:00.000Z`,
      durationSeconds: (th * 60 + tm - (fh * 60 + fm)) * 60,
    })
  }

  async function insertSheetRowFor(taskId: string, memberId: string, startWall: string, endWall: string, sortOrder: number): Promise<void> {
    await db.execute({
      sql: `INSERT INTO task_sheet_rows
            (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order)
            VALUES (?, ?, ?, 'done', ?, ?, 1800, ?)`,
      args: [taskId, memberId, TODAY, `${TODAY} ${startWall}`, `${TODAY} ${endWall}`, sortOrder],
    })
  }

  it("Sheets→Supabase: bache 40min de planilla cubierto por plataforma → recompute no notifica", async () => {
    await seedRoster()
    const task = await insertTask("sup-a", {
      title: "Planilla A",
      sheetUrl: "https://docs.google.com/spreadsheets/d/parity-a/edit?gid=0",
    })
    // Gap 09:05→09:45 (40min ≥ 15min bell y ≥ 25min Slack).
    await insertSheetRowFor(task.id, "m-juan", "09:00:00", "09:05:00", 1)
    await insertSheetRowFor(task.id, "m-juan", "09:45:00", "09:50:00", 2)
    // Trabajo en plataforma 09:10–09:40: cambio de iniciativa, no bache.
    await deliverCover("09:10", "09:40", 1)

    await recomputeTaskSheetDates(task, [TODAY], { syncStamp: new Date().toISOString() })

    assert.equal(await countNotifications(), 0)
  })

  it("idle guard: span fantasma ≥60min sobre el almuerzo NO tapa el bache de planilla → sí notifica", async () => {
    await seedRoster()
    const task = await insertTask("sup-a", {
      title: "Planilla A",
      sheetUrl: "https://docs.google.com/spreadsheets/d/parity-a/edit?gid=0",
    })
    // Gap 10:05→10:50 (45min).
    await insertSheetRowFor(task.id, "m-juan", "10:00:00", "10:05:00", 1)
    await insertSheetRowFor(task.id, "m-juan", "10:50:00", "10:55:00", 2)
    // Span 10:20→15:00 ART (4h40, cubre 12:55–14:05 sin heartbeat): idle —
    // inactividad probada, no trabajo, no cubre aunque pise la ventana.
    await deliverCover("10:20", "15:00", 1)

    await recomputeTaskSheetDates(task, [TODAY], { syncStamp: new Date().toISOString() })

    assert.ok((await countNotifications()) > 0)
  })

  it("Supabase→Sheets: bache 59min de plataforma cubierto por planilla → 0 y sin filas", async () => {
    await seedRoster()
    await upsertDelivery({
      eventId: 1,
      schemaId: "s1",
      taskId: "t-1",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: at(12),
      durationSeconds: 60,
    })
    await upsertDelivery({
      eventId: 2,
      schemaId: "s1",
      taskId: "t-2",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: at(13),
      durationSeconds: 60,
    })
    await insertSheetRowFor("task-x", "m-juan", "09:10:00", "09:40:00", 1)

    assert.equal(await detectSupabaseLongGaps(TODAY), 0)
    assert.equal(await countNotifications(), 0)
  })

  it("Supabase→Sheets cross-member: la cobertura es por persona (otro memberId, misma persona) → 0", async () => {
    await seedRoster(["m-juan", "m-juan-2"])
    await upsertDelivery({
      eventId: 1,
      schemaId: "s1",
      taskId: "t-1",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: at(12),
      durationSeconds: 60,
    })
    await upsertDelivery({
      eventId: 2,
      schemaId: "s1",
      taskId: "t-2",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: at(13),
      durationSeconds: 60,
    })
    // La fila de planilla vive en OTRO memberId de la misma persona: la UI
    // (mapa persona|fecha) la ve, el detector por memberId la perdía.
    await insertSheetRowFor("task-x", "m-juan", "09:10:00", "09:40:00", 1)

    assert.equal(await detectSupabaseLongGaps(TODAY), 0)
    assert.equal(await countNotifications(), 0)
  })
})
