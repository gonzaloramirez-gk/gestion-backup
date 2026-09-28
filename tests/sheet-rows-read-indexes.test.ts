/**
 * Optimización de lecturas (Turso Rows Read) — auditoría 2026-09-16.
 *
 * Criterio: CERO cambios de comportamiento. Estos tests fijan que:
 * 1. La migración 071 deja los dos índices de lectura (idempotente).
 * 2. `listSheetRowsByDates` (con `INDEXED BY idx_sheet_rows_task_date`) devuelve
 *    exactamente las mismas filas y el mismo orden que la misma query sin forzar
 *    el índice (contra la query "de antes" literal).
 * 3. `listSheetRowsByMembers` (TAREA 3) devuelve exactamente lo mismo que
 *    `listAllSheetRows(...).filter(visibleIds)` — payload completo y orden.
 * 4. La rama scoped de `getTaskSheetView` (supervisor con roster parcial) da los
 *    MISMOS gaps que la vista completa para los miembros visibles, y ninguno
 *    para los no visibles.
 * 5. (W2) `idx_sheet_rows_hourly_cover` is ABSENT after migrating: migration 076
 *    drops it, 074 no longer recreates it, and the hourly read resolves against
 *    the `task_hourly_starts` aggregate (PK). The other three 074 cover indexes
 *    remain present and in use (deliveries + coverage).
 *
 * Patrón node:test + temp-file libsql (tests/helpers/db.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import {
  insertSheetRows,
  listAllSheetRows,
  listSheetRowsByDates,
  listSheetRowsByMembers,
} from "@/lib/db/repos/task-sheets"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { replaceTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { getTaskSheetView } from "@/lib/services/task-sheets"
import { query } from "@/lib/db/query"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const SHEET_URL = "https://docs.google.com/spreadsheets/d/read-optim-71/edit?gid=0"

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedMember(userId: string, name: string, joinedAt = "2026-01-01"): Promise<string> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt,
  })
  return member.id
}

/** Fila de planilla con timestamps (los que alimentan gaps/ventanas). */
function row(memberId: string, date: string, start: string, end: string, sortOrder: number) {
  return {
    memberId,
    date,
    result: "done",
    timestampStart: `${date} ${start}`,
    timestampEnd: `${date} ${end}`,
    elapsedSeconds: 60,
    sortOrder,
  }
}

/** "clave de fila" para comparar colecciones sin depender del orden de columnas. */
function rowKeys(rows: Array<Record<string, unknown>>): string[] {
  return rows.map((r) => `${r.member_id}|${r.date}|${r.sort_order}|${r.timestamp_start}|${r.timestamp_end}`)
}

describe("migración 071 — índices de lectura de task_sheet_rows", () => {
  it("los dos índices existen tras migrar (y son los de la migración, no los UNIQUE)", async () => {
    const rows = await query<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='task_sheet_rows' ORDER BY name",
    )
    const byName = new Map(rows.map((r) => [r.name, r.sql.replace(/\s+/g, " ")]))

    assert.ok(byName.has("idx_sheet_rows_task_date"), "falta idx_sheet_rows_task_date")
    assert.ok(byName.has("idx_sheet_rows_date_member"), "falta idx_sheet_rows_date_member")
    assert.match(String(byName.get("idx_sheet_rows_date_member")), /\(date, member_id\)/)
    // El índice de fecha arranca por task_id + date (sirve para el seek filtrado).
    assert.match(String(byName.get("idx_sheet_rows_task_date")), /\(task_id, date/)

    // Los UNIQUE que sostienen la idempotencia del insert siguen intactos.
    assert.ok(byName.has("idx_sheet_rows_dedup"))
    assert.ok(byName.has("idx_sheet_rows_unique"))
    assert.match(String(byName.get("idx_sheet_rows_dedup")), /UNIQUE/)
    assert.match(String(byName.get("idx_sheet_rows_unique")), /UNIQUE/)
  })

  it("la migración es idempotente: re-correr el DDL no falla", async () => {
    await db.execute(
      "CREATE INDEX IF NOT EXISTS idx_sheet_rows_date_member ON task_sheet_rows (date, member_id)",
    )
    await db.execute(
      "CREATE INDEX IF NOT EXISTS idx_sheet_rows_task_date ON task_sheet_rows (task_id, date, member_id, sort_order)",
    )
    const rows = await query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name IN ('idx_sheet_rows_task_date','idx_sheet_rows_date_member')",
    )
    assert.equal(Number(rows[0]?.n), 2)
  })
})

describe("listSheetRowsByDates — INDEXED BY sin cambio de resultado", () => {
  it("mismas filas y mismo orden que la query sin forzar el índice", async () => {
    const task = await insertTask("user-opt", { title: "T1", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [
      row("m1", "2026-08-10", "09:00:00", "09:05:00", 1),
      row("m1", "2026-08-10", "09:30:00", "09:35:00", 2),
      row("m2", "2026-08-10", "09:10:00", "09:15:00", 1),
      row("m1", "2026-08-11", "10:00:00", "10:05:00", 1),
      row("m2", "2026-08-12", "11:00:00", "11:05:00", 1),
      row("m2", "2026-08-13", "12:00:00", "12:05:00", 1),
    ])

    const dates = ["2026-08-10", "2026-08-12"]
    const withIndex = await listSheetRowsByDates(task.id, dates)
    // La query equivalente SIN INDEXED BY (la de antes del cambio).
    const placeholders = dates.map(() => "?").join(",")
    const withoutIndex = await query<Record<string, unknown>>(
      `SELECT * FROM task_sheet_rows WHERE task_id = ? AND date IN (${placeholders}) ORDER BY member_id ASC, date ASC, sort_order ASC`,
      [task.id, ...dates],
    )

    assert.ok(withIndex.length > 0)
    assert.deepEqual(
      withIndex.map((r) => `${r.memberId}|${r.date}|${r.sortOrder}`),
      rowKeys(withoutIndex).map((key) => {
        const [memberId, date, sortOrder] = key.split("|")
        return `${memberId}|${date}|${sortOrder}`
      }),
    )
    // Literales: solo las dos fechas pedidas, orden (member, date, sort_order).
    assert.deepEqual(
      withIndex.map((r) => `${r.memberId}|${r.date}|${r.sortOrder}`),
      [
        "m1|2026-08-10|1",
        "m1|2026-08-10|2",
        "m2|2026-08-10|1",
        "m2|2026-08-12|1",
      ],
    )
  })

  it("sin fechas devuelve [] (no toca la BD)", async () => {
    assert.deepEqual(await listSheetRowsByDates("task-x", []), [])
  })
})

describe("listSheetRowsByMembers — TAREA 3: idéntico a allRows.filter(visible)", () => {
  it("mismas filas, mismo orden y mismo payload que listAllSheetRows + filtro", async () => {
    const task = await insertTask("user-opt", { title: "T2", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [
      row("m1", "2026-08-10", "09:00:00", "09:05:00", 1),
      row("m1", "2026-08-10", "09:30:00", "09:35:00", 2),
      row("m2", "2026-08-10", "09:10:00", "09:15:00", 1),
      row("m2", "2026-08-11", "10:00:00", "10:05:00", 1),
      row("m3", "2026-08-11", "09:00:00", "09:05:00", 1),
      row("m3", "2026-08-12", "09:00:00", "09:05:00", 1),
    ])

    const visible = ["m2", "m1"] // orden del Set del caller: NO ascendente
    const scoped = await listSheetRowsByMembers(task.id, visible)
    const all = await listAllSheetRows(task.id)
    const filtered = all.filter((r) => visible.includes(r.memberId))

    assert.deepEqual(scoped, filtered)
    // Literales: solo los visibles, orden (member, date, sort_order).
    assert.deepEqual(
      scoped.map((r) => `${r.memberId}|${r.date}|${r.sortOrder}`),
      ["m1|2026-08-10|1", "m1|2026-08-10|2", "m2|2026-08-10|1", "m2|2026-08-11|1"],
    )
  })

  it("sin miembros devuelve [] (equivalente al filtro sobre conjunto vacío)", async () => {
    const task = await insertTask("user-opt", { title: "T3", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [row("m1", "2026-08-10", "09:00:00", "09:05:00", 1)])
    assert.deepEqual(await listSheetRowsByMembers(task.id, []), [])
  })
})

describe("getTaskSheetView — rama scoped con roster parcial (TAREA 3 end-to-end)", () => {
  /** M6 con 2 filas (gap 25 min) + Shipping con 2 filas (gap 40 min). */
  async function seedTwoMembers() {
    await seedUser("user-m6", "m6", "M6")
    await seedUser("user-shipping", "shipping", "Shipping")
    const m6 = await seedMember("user-m6", "Juan Perez")
    const shipping = await seedMember("user-shipping", "Maria Gomez")
    const task = await insertTask("user-m6", { title: "Planilla X", sheetUrl: SHEET_URL })
    await replaceTaskSheetMembers(task.id, [
      { memberId: m6, sheetUser: "juan.perez" },
      { memberId: shipping, sheetUser: "maria.gomez" },
    ])
    await insertSheetRows(task.id, [
      // Gap 09:05→09:30 = 25 min.
      row(m6, "2026-08-10", "09:00:00", "09:05:00", 1),
      row(m6, "2026-08-10", "09:30:00", "09:40:00", 2),
      // Gap 09:00→09:40 = 40 min.
      row(shipping, "2026-08-10", "08:55:00", "09:00:00", 1),
      row(shipping, "2026-08-10", "09:40:00", "09:45:00", 2),
    ])
    return { taskId: task.id, m6, shipping }
  }

  it("el supervisor scoped ve SOLO los gaps de su gente, idénticos a la vista completa", async () => {
    const { taskId, m6, shipping } = await seedTwoMembers()
    const supervisor = { id: "user-m6", role: "supervisor" as const }
    const pm = { id: "user-admin", role: "pm" as const }

    // Rama scoped (no unscoped): visibleIds = solo los members de user-m6.
    const scoped = await getTaskSheetView(supervisor, taskId)
    // Vista completa equivalente para el mismo task (todos los miembros).
    const full = await getTaskSheetView(pm, taskId)

    // Literales de los gaps del miembro visible (misma matemática de siempre).
    const scopedGaps = scoped.gapDetails.get(m6)?.get("2026-08-10") ?? []
    assert.deepEqual(
      scopedGaps.map((g) => ({ from: g.from, to: g.to, seconds: g.seconds })),
      [{ from: "2026-08-10 09:05:00", to: "2026-08-10 09:30:00", seconds: 25 * 60 }],
    )
    // Y son EXACTAMENTE los de la vista completa para ese miembro.
    assert.deepEqual(scopedGaps, full.gapDetails.get(m6)?.get("2026-08-10"))

    // El miembro no visible no aparece (ni en gaps ni en detalle).
    assert.equal(scoped.gapDetails.has(shipping), false)
    assert.equal(full.gapDetails.has(shipping), true)

    // El resto de la vista (roster visible) tampoco cambia.
    assert.deepEqual(
      scoped.members.map((m) => m.memberId),
      [m6],
    )
    assert.deepEqual(scoped.members, full.members.filter((m) => m.memberId === m6))
  })

  it("un supervisor sin miembros en la tarea ve una vista vacía (sin leer filas)", async () => {
    await seedTwoMembers()
    await seedUser("user-otro", "otro", "Otro")
    const otro = await seedMember("user-otro", "Otro Miembro")
    void otro
    const task = await insertTask("user-otro", { title: "Planilla Y", sheetUrl: SHEET_URL })
    const view = await getTaskSheetView({ id: "user-otro", role: "supervisor" }, task.id)
    assert.deepEqual(view.members, [])
    assert.equal(view.gapDetails.size, 0)
    assert.equal(view.intensity.size, 0)
  })
})

/**
 * W2 — 074 surgery. The hourly covering index is retired because W1 moved the
 * hourly read onto the `task_hourly_starts` aggregate; this fixes the intended
 * end state so a future edit cannot silently resurrect it (074) or forget to
 * drop it (076). The other three 074 indexes must survive.
 */
describe("W2 — retire idx_sheet_rows_hourly_cover (074/076)", () => {
  it("the full migration leaves the hourly index absent and the other three intact", async () => {
    const gone = await query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_sheet_rows_hourly_cover'",
    )
    assert.equal(gone.length, 0, "idx_sheet_rows_hourly_cover must not exist after migrating")

    const kept = await query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='index' AND name IN " +
        "('idx_initiative_deliveries_range_cover','idx_task_daily_stats_coverage_cover'," +
        "'idx_task_daily_stats_series_cover') ORDER BY name",
    )
    assert.deepEqual(
      kept.map((r) => r.name),
      [
        "idx_initiative_deliveries_range_cover",
        "idx_task_daily_stats_coverage_cover",
        "idx_task_daily_stats_series_cover",
      ],
    )
  })

  it("the hourly read resolves against the aggregate, not task_sheet_rows", async () => {
    const plan = await query<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT member_id, date, hour, starts FROM task_hourly_starts " +
        "WHERE task_id = ? ORDER BY date ASC, hour ASC",
      ["task-x"],
    )
    const detail = plan.map((r) => r.detail).join(" | ")
    assert.match(detail, /task_hourly_starts/)
    // 086 agregó idx_task_hourly_starts_task_date (task_id, date) para el
    // DELETE del worker: el planner ahora lo prefiere sobre la PK. Sigue
    // siendo SEEK con las mismas filas (el invariante real es la línea de
    // abajo: nunca lee la tabla cruda).
    assert.match(detail, /PRIMARY KEY|idx_task_hourly_starts_task_date/)
    assert.doesNotMatch(detail, /task_sheet_rows/)
  })

  it("the deliveries read keeps its 074 range covering index", async () => {
    const plan = await query<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT d.* FROM initiative_deliveries d " +
        "WHERE d.art_date >= ? AND d.art_date <= ?",
      ["2026-08-01", "2026-08-31"],
    )
    const detail = plan.map((r) => r.detail).join(" | ")
    assert.match(detail, /idx_initiative_deliveries_range_cover/)
  })

  it("the daily read stays pinned to idx_task_daily_stats_result_date (raw)", async () => {
    const plan = await query<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT member_id, date, count FROM task_daily_stats " +
        "WHERE task_id = ? AND result = 'done' ORDER BY date ASC, rowid ASC",
      ["task-x"],
    )
    const detail = plan.map((r) => r.detail).join(" | ")
    assert.match(detail, /idx_task_daily_stats_result_date/)
  })
})
