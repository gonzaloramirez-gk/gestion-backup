/**
 * Regresión crítica: los baches NUNCA cruzan de un día al otro (jornada
 * 9:00–18:00). Bug original: el action calculaba gaps entre filas
 * consecutivas SIN agrupar por día → "16:49 → 09:08" (día 1 → día 2) como
 * bache gigante. También fija: ventana fin→inicio (no start→start), piso
 * de 10 min y gracia de almuerzo.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { computeBacheWindows, getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"
import { todayISO } from "@/lib/domain/date"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const MEMBER = "member-1"
const THRESHOLD = 10 * 60

describe("getBacheWindowsCore — recompute con merge del lote (spec 2026-09)", () => {
  it("lote 1688 (mismo Timestamp_Init, fins 10:20/10:23) → DOS intra-baches (un remanente por fila)", async () => {
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
      args: ["user-m6", "m6", "hash", new Date().toISOString()],
    })
    const member = await insertMember("user-m6", { name: "Ivan Gomez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "1688" })
    const date = todayISO()
    await insertSheetRows(task.id, [
      { memberId: member.id, date, result: "done", timestampStart: `${date} 10:01:00`, timestampEnd: `${date} 10:20:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId: member.id, date, result: "done", timestampStart: `${date} 10:01:00`, timestampEnd: `${date} 10:23:00`, elapsedSeconds: 60, sortOrder: 2 },
    ])

    const result = await getBacheWindowsCore(task.id, member.id, date, date)

    assert.equal(result.ok, true)
    if (!result.ok) return
    // Re-anclado 2026-09-30 (baches-overtime-in-tarea): el modelo supersede la
    // decisión 2026-09-25 ("el span de UNA fila es trabajo"). Cada fila aporta
    // `min(net, M)` de trabajo y su remanente `net − M` ES el intra:
    // - 10:01→10:20 = 1140 s netos, M = 120 (default de insertTask) → 1020 s (17′)
    // - 10:01→10:23 = 1320 s netos → 1200 s (20′)
    // Ojo: el hueco del lote (finish→finish 10:20→10:23 = 180 s) cae DENTRO de
    // la ventana intra de la fila larga → gate R4: no aporta exceso (el header
    // tampoco lo cuenta). Σ ventanas = 2220 s = el término bache del header.
    assert.equal(result.data.windows.length, 2, "una ventana intra por fila (remanente)")
    assert.deepEqual(
      result.data.windows
        .map((w) => ({ from: w.from, to: w.to, minutes: w.minutes, kind: w.kind }))
        .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
      [
        { from: "10:01", to: "10:20", minutes: 17, kind: "self" },
        { from: "10:01", to: "10:23", minutes: 20, kind: "self" },
      ],
    )
    assert.equal(result.data.totalMinutes, 37)
    assert.deepEqual(result.data.excess, [], "el hueco del lote está R4-gateado por la ventana intra")
    assert.deepEqual(result.data.orphanJustifications, [])
  })

  it("memberId vacío (supabase) → Parámetros inválidos (el dialog no lo abre)", async () => {
    const result = await getBacheWindowsCore("supabase:sch-x", "", todayISO(), todayISO())
    assert.equal(result.ok, false)
  })
})

describe("computeBacheWindows — baches por día", () => {
  it("NO genera bache entre la última tarea de un día y la primera del siguiente", () => {
    const rows = [
      // Día 1: jornada normal con un bache real de 25 min.
      { start: "2026-08-24 09:05:00", end: "2026-08-24 09:10:00" },
      { start: "2026-08-24 09:40:00", end: "2026-08-24 09:50:00" },
      // Última tarea del día 1: termina 16:49.
      { start: "2026-08-24 16:30:00", end: "2026-08-24 16:49:00" },
      // Primera tarea del día 2: arranca 09:08. ESTO NO ES UN BACHE.
      { start: "2026-08-25 09:08:00", end: "2026-08-25 09:15:00" },
    ]

    const windows = computeBacheWindows(rows, MEMBER, THRESHOLD)

    // Los baches reales del día 1 sí cuentan (30 min entre las dos primeras),
    // pero NINGUNA ventana puede cruzar al día siguiente.
    assert.ok(windows.length >= 1)
    for (const window of windows) {
      assert.equal(window.date, "2026-08-24", `ventana fuera del día: ${window.date}`)
      assert.ok(window.to > window.from, `ventana invertida: ${window.from} → ${window.to}`)
    }
    assert.ok(
      !windows.some((window) => window.from === "16:49" && window.to === "09:08"),
      "el gap de un día al otro se filtró como bache",
    )
  })

  it("la ventana va del FIN de la tarea anterior al INICIO de la siguiente (no start→start)", () => {
    const rows = [
      { start: "2026-08-24 10:00:00", end: "2026-08-24 10:14:00" },
      { start: "2026-08-24 10:30:00", end: "2026-08-24 10:40:00" },
    ]

    const windows = computeBacheWindows(rows, MEMBER, THRESHOLD)

    assert.equal(windows.length, 1)
    // start→start serían 30 min; fin→inicio son 16 min reales.
    // `computeBacheWindows` es detección cruda (sin permitido flexible: lo
    // finaliza `getBacheWindowsCore`).
  })

  it("los gaps menores al piso de 10 min no son baches", () => {
    const rows = [
      { start: "2026-08-24 10:00:00", end: "2026-08-24 10:03:00" },
      { start: "2026-08-24 10:12:00", end: "2026-08-24 10:15:00" },
    ]

    const windows = computeBacheWindows(rows, MEMBER, THRESHOLD)

    assert.equal(windows.length, 0)
  })

  it("la gracia de almuerzo (12:55–14:05) no genera bache", () => {
    const rows = [
      { start: "2026-08-24 12:50:00", end: "2026-08-24 12:55:00" },
      { start: "2026-08-24 14:05:00", end: "2026-08-24 14:10:00" },
    ]

    const windows = computeBacheWindows(rows, MEMBER, THRESHOLD)

    assert.equal(windows.length, 0)
  })

  it("caso lote (mismo start): el gap va del finish anterior al finish actual", () => {
    const rows = [
      { start: "2026-08-24 10:00:00", end: "2026-08-24 10:05:00" },
      { start: "2026-08-24 10:00:00", end: "2026-08-24 10:25:00" },
    ]

    const windows = computeBacheWindows(rows, MEMBER, THRESHOLD)

    assert.equal(windows.length, 1)
    assert.equal(windows[0]!.from, "10:05")
    assert.equal(windows[0]!.to, "10:25")
  })
})

describe("getBacheWindowsCore — exceso por período (rework-baches T4.3)", () => {
  const DATE = "2026-08-25"

  /** Usuario + member + tarea de planilla con tolerancia configurable. */
  async function seedDialogTask(input: {
    maxGapToleranceSeconds: number
    gapThresholdSeconds?: number
  }): Promise<{ memberId: string; taskId: string }> {
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
      args: ["user-excess", "excess", "hash", new Date().toISOString()],
    })
    const member = await insertMember("user-excess", {
      name: "Ana Exceso",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-excess", {
      title: "Planilla Exceso",
      maxGapToleranceSeconds: input.maxGapToleranceSeconds,
      ...(input.gapThresholdSeconds !== undefined ? { gapThresholdSeconds: input.gapThresholdSeconds } : null),
    })
    return { memberId: member.id, taskId: task.id }
  }

  async function seedRows(taskId: string, memberId: string, rows: Array<{ start: string; end: string }>): Promise<void> {
    await insertSheetRows(
      taskId,
      rows.map((row, index) => ({
        memberId,
        date: DATE,
        result: "done",
        timestampStart: `${DATE} ${row.start}`,
        timestampEnd: `${DATE} ${row.end}`,
        elapsedSeconds: 60,
        sortOrder: index + 1,
      })),
    )
  }

  it("un hueco de 9 min viaja como exceso de la mañana y no como ventana", async () => {
    const { memberId, taskId } = await seedDialogTask({ maxGapToleranceSeconds: 60 })
    // Filas ≤ M (60 s): sin intra, el hueco inter 09:21→09:30 = 540 s es el
    // único aporte. Modelo 2026-09-30: el cortito inter aporta G COMPLETO
    // (la tolerancia no se resta) → 9 min.
    await seedRows(taskId, memberId, [
      { start: "09:20:00", end: "09:21:00" },
      { start: "09:30:00", end: "09:31:00" },
    ])

    const result = await getBacheWindowsCore(taskId, memberId, DATE, DATE)

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(result.data.windows, [])
    assert.equal(result.data.totalMinutes, 0)
    assert.equal(result.data.thresholdMinutes, 10)
    assert.deepEqual(result.data.excess, [
      {
        date: DATE,
        period: "morning",
        seconds: 9 * 60,
        justifiedMinutes: 0,
        pendingMinutes: 9,
        canJustify: false,
        // Fase 7: sin viewer ni filas activas.
        canVoid: false,
        justifications: [],
      },
    ])
  })

  it("un hueco de 10 min es ventana y NO exceso (cero doble conteo)", async () => {
    const { memberId, taskId } = await seedDialogTask({ maxGapToleranceSeconds: 60 })
    // Filas ≤ M (60 s): sin intra, el hueco 09:01→09:11 = 600 s es bache.
    await seedRows(taskId, memberId, [
      { start: "09:00:00", end: "09:01:00" },
      { start: "09:11:00", end: "09:12:00" },
    ])

    const result = await getBacheWindowsCore(taskId, memberId, DATE, DATE)

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.windows.length, 1)
    assert.equal(result.data.windows[0].minutes, 10)
    assert.deepEqual(result.data.excess, [])
  })

  it("el umbral legacy ya no eleva el piso de lectura (R1.3)", async () => {
    // `gap_threshold_seconds` = 3600 elevaba el piso a 1 h: el hueco de 25 min
    // quedaba fuera del diálogo. Ahora el piso es BACHE_MIN_SECONDS.
    const { memberId, taskId } = await seedDialogTask({ maxGapToleranceSeconds: 120, gapThresholdSeconds: 3600 })
    await seedRows(taskId, memberId, [
      { start: "09:00:00", end: "09:05:00" },
      { start: "09:30:00", end: "09:40:00" },
    ])

    const result = await getBacheWindowsCore(taskId, memberId, DATE, DATE)

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.windows.length, 1)
    assert.equal(result.data.windows[0].minutes, 25)
    assert.equal(result.data.thresholdMinutes, 10)
  })

  it("el exceso acumula sin tope por período", async () => {
    const { memberId, taskId } = await seedDialogTask({ maxGapToleranceSeconds: 60 })
    // 11 tareas de 1 min cada 10 min: 10 huecos de 9 min entre 09:15 y 10:56.
    const hm = (minutes: number): string =>
      `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`
    await seedRows(
      taskId,
      memberId,
      Array.from({ length: 11 }, (_, index) => {
        const startMin = 9 * 60 + 15 + index * 10
        return { start: hm(startMin), end: hm(startMin + 1) }
      }),
    )

    const result = await getBacheWindowsCore(taskId, memberId, DATE, DATE)

    assert.equal(result.ok, true)
    if (!result.ok) return
    // Crudo 90 min → 90 min (sin tope desde 2026-11-19).
    assert.deepEqual(result.data.excess, [
      {
        date: DATE,
        period: "morning",
        seconds: 5400,
        justifiedMinutes: 0,
        pendingMinutes: 90,
        canJustify: false,
        // Fase 7: sin viewer ni filas activas.
        canVoid: false,
        justifications: [],
      },
    ])
  })

  it("el path Supabase expone el shape con lista vacía (Fase 5/6 completa el cálculo)", async () => {
    const result = await getBacheWindowsCore("supabase:sch-excess", "", DATE, DATE, null, "ana.exceso")

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(result.data.excess, [])
    assert.deepEqual(result.data.windows, [])
  })
})
