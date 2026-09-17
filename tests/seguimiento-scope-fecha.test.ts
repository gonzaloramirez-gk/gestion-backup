/**
 * Hotfix prod 500 2026-09-17 (digest 4245919993):
 * `TypeError ... loadSupabaseWorkByPersonByDates is not a function` en el
 * chunk SSR de /seguimiento + scope-fecha en iniciativas.
 *
 * Fija que:
 * 1. `loadSupabaseWorkByPersonByDates` se importa ESTÁTICAMENTE (era un
 *    `require` diferido con ciclo task-sheets ↔ seguimiento que el bundler
 *    de prod resolvía a un módulo sin ese export). Si alguien lo vuelve a
 *    romper, este test falla en CI antes que en prod.
 * 2. `scopedSheetRangeDates` acota [desde, hasta]: ≤7 días → fechas exactas,
 *    >7/invertido → null (path viejo).
 * 3. `getTaskSheetView(viewer, taskId, celula, { desde, hasta })` con 1 día
 *    SOLO sirve ese día (sin histórico): gapDetails/intensity sin la fecha
 *    vieja. Rango grande = fallback con todo.
 *
 * Patrón node:test + temp-file libsql (tests/helpers/db.ts), como
 * tests/sheet-rows-read-indexes.test.ts.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { loadSupabaseWorkByPersonByDates } from "@/lib/services/seguimiento"
import { getTaskSheetView, scopedSheetRangeDates } from "@/lib/services/task-sheets"
import { buildSeguimientoCelulaHref } from "@/lib/domain/seguimiento"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, replaceTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

describe("hotfix 500 — loadSupabaseWorkByPersonByDates es import estático", () => {
  it("el export existe y es función (regresión del chunk SSR sin export)", () => {
    assert.equal(typeof loadSupabaseWorkByPersonByDates, "function")
  })
})

describe("scopedSheetRangeDates — acota [desde, hasta] a ≤7 días", () => {
  it("1 día → solo esa fecha", () => {
    assert.deepEqual(scopedSheetRangeDates("2026-09-16", "2026-09-16"), ["2026-09-16"])
  })

  it("7 días → las 7 fechas", () => {
    assert.deepEqual(scopedSheetRangeDates("2026-09-10", "2026-09-16"), [
      "2026-09-10",
      "2026-09-11",
      "2026-09-12",
      "2026-09-13",
      "2026-09-14",
      "2026-09-15",
      "2026-09-16",
    ])
  })

  it("cruce de mes expande bien (2026-08-31 → 2026-09-01)", () => {
    assert.deepEqual(scopedSheetRangeDates("2026-08-31", "2026-09-01"), ["2026-08-31", "2026-09-01"])
  })

  it("8 días → null (path viejo)", () => {
    assert.equal(scopedSheetRangeDates("2026-09-09", "2026-09-16"), null)
  })

  it("rango invertido → null", () => {
    assert.equal(scopedSheetRangeDates("2026-09-16", "2026-09-10"), null)
  })
})

describe("getTaskSheetView — scope fecha de 1 día (sin histórico)", () => {
  const SHEET_URL = "https://docs.google.com/spreadsheets/d/scope-fecha-1/edit?gid=0"

  let db: Client

  beforeEach(async () => {
    await resetDb()
    db = await testDb()
  })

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

  /** M6 con gap 25 min el 2026-08-10 (viejo) y gap 20 min el 2026-08-11 (día pedido). */
  async function seedScopedTask() {
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
      args: ["user-m6", "m6", "hash", "M6", new Date().toISOString()],
    })
    const member = await insertMember("user-m6", {
      name: "Juan Perez",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-m6", { title: "Planilla Scope", sheetUrl: SHEET_URL })
    await replaceTaskSheetMembers(task.id, [{ memberId: member.id, sheetUser: "juan.perez" }])
    await insertSheetRows(task.id, [
      row(member.id, "2026-08-10", "09:00:00", "09:05:00", 1),
      row(member.id, "2026-08-10", "09:30:00", "09:40:00", 2),
      row(member.id, "2026-08-11", "10:00:00", "10:05:00", 1),
      row(member.id, "2026-08-11", "10:25:00", "10:30:00", 2),
    ])
    return { taskId: task.id, memberId: member.id }
  }

  it("con { desde, hasta } de 1 día solo trae ese día (no el histórico)", async () => {
    const { taskId, memberId } = await seedScopedTask()
    const viewer = { id: "user-m6", role: "supervisor" as const }
    const view = await getTaskSheetView(viewer, taskId, "M6", { desde: "2026-08-11", hasta: "2026-08-11" })

    // Solo el día pedido: la fecha vieja no aparece en ningún mapa.
    assert.deepEqual([...(view.gapDetails.get(memberId)?.keys() ?? [])], ["2026-08-11"])
    assert.deepEqual(
      (view.gapDetails.get(memberId)?.get("2026-08-11") ?? []).map((g) => ({
        from: g.from,
        to: g.to,
        seconds: g.seconds,
      })),
      [{ from: "2026-08-11 10:05:00", to: "2026-08-11 10:25:00", seconds: 20 * 60 }],
    )
    for (const byDate of view.intensity.values()) {
      assert.ok(!byDate.has("2026-08-10"), "intensity no trae la fecha vieja")
    }
  })

  it("rango grande (>7 días) usa el fallback con todo el histórico", async () => {
    const { taskId, memberId } = await seedScopedTask()
    const viewer = { id: "user-m6", role: "supervisor" as const }
    const view = await getTaskSheetView(viewer, taskId, "M6", { desde: "2026-08-01", hasta: "2026-08-31" })

    assert.deepEqual([...(view.gapDetails.get(memberId)?.keys() ?? [])].sort(), ["2026-08-10", "2026-08-11"])
  })
})

/**
 * Streaming /seguimiento M6 (2026-09-17): SheetDetailSection decide scoped
 * (≤7 días) vs unscoped (>7 días) con `scopedSheetRangeDates` (una sola
 * fuente de verdad, compartida con el writer) y las pills de célula navegan
 * con `buildSeguimientoCelulaHref` (preserva schema/rango). El parent crea
 * las promesas pesadas SIN await y los hijos en <Suspense> las resuelven:
 * estos tests fijan el contrato puro de esa decisión.
 */
describe("streaming M6 — regla scoped de SheetDetailSection (≤7d scoped, >7d unscoped)", () => {
  it("rango de 1 día → scoped (no null)", () => {
    assert.notEqual(scopedSheetRangeDates("2026-09-16", "2026-09-16"), null)
  })

  it("rango de 7 días → scoped (no null)", () => {
    assert.notEqual(scopedSheetRangeDates("2026-09-10", "2026-09-16"), null)
  })

  it("rango de 8 días → unscoped (null, path viejo)", () => {
    assert.equal(scopedSheetRangeDates("2026-09-09", "2026-09-16"), null)
  })

  it("rango invertido → unscoped (null)", () => {
    assert.equal(scopedSheetRangeDates("2026-09-16", "2026-09-10"), null)
  })
})

describe("streaming M6 — celulaHref preserva schema y rango", () => {
  const BASE = "/seguimiento"

  it("preserva ?schema= crudo + rango y fija ?celula=", () => {
    const href = buildSeguimientoCelulaHref(BASE, {
      desde: "2026-09-10",
      hasta: "2026-09-16",
      schemaParam: "M6",
      activeFallback: "M6",
      celula: "M7",
    })
    const url = new URL(href, "http://test")
    assert.equal(url.pathname, BASE)
    assert.equal(url.searchParams.get("schema"), "M6")
    assert.equal(url.searchParams.get("desde"), "2026-09-10")
    assert.equal(url.searchParams.get("hasta"), "2026-09-16")
    assert.equal(url.searchParams.get("celula"), "M7")
  })

  it("sin ?schema= usa el fallback activo (no pierde la selección)", () => {
    const href = buildSeguimientoCelulaHref(BASE, {
      desde: "2026-09-16",
      hasta: "2026-09-16",
      schemaParam: "",
      activeFallback: "task-123",
      celula: "M6",
    })
    const url = new URL(href, "http://test")
    assert.equal(url.searchParams.get("schema"), "task-123")
    assert.equal(url.searchParams.get("celula"), "M6")
  })

  it("respeta el basePath (vista PM)", () => {
    const href = buildSeguimientoCelulaHref("/pm/seguimiento", {
      desde: "2026-09-16",
      hasta: "2026-09-16",
      schemaParam: "M6",
      activeFallback: "M6",
      celula: "M6",
    })
    assert.ok(href.startsWith("/pm/seguimiento?"))
  })

  it("codifica nombres con espacios (URLSearchParams)", () => {
    const href = buildSeguimientoCelulaHref(BASE, {
      desde: "2026-09-16",
      hasta: "2026-09-16",
      schemaParam: "Módulo 6",
      activeFallback: "",
      celula: "Célula Norte",
    })
    const url = new URL(href, "http://test")
    assert.equal(url.searchParams.get("schema"), "Módulo 6")
    assert.equal(url.searchParams.get("celula"), "Célula Norte")
  })
})
