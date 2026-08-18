/**
 * Auto-match del sync — task 2.4: scoped por la célula del creador.
 *
 * syncTaskSheet descarga el CSV vía fetch; cada test stubea fetch con un
 * CSV en memoria, así la suite corre 100% offline.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { listTaskSheetMembers, replaceTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { syncTaskSheet } from "@/lib/services/task-sheets"
import { resetDb, testDb } from "./helpers/db"
import { todayISO } from "@/lib/domain/date"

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

/** Stubs global fetch so the sync reads an in-memory CSV instead of Google. */
function stubSheetCsv(csv: string): void {
  globalThis.fetch = (async () => new Response(csv, { status: 200 })) as typeof fetch
}

const SHEET_URL = "https://docs.google.com/spreadsheets/d/sync-test-1/edit?gid=0"

function csvOf(rows: Array<[string, string, string, string]>): string {
  return ["USER,TASK_STATUS,FECHA,FINAL_RESULT", ...rows.map((row) => row.join(","))].join("\n")
}

/** Fila contable: estado done, fecha de HOY (el sync solo lee el día actual), resultado no_match. */
const doneRow = (user: string, date = todayISO()): [string, string, string, string] =>
  [user, "done", date, "No_match"]

describe("syncTaskSheet auto-match", () => {
  it("matches a sheet user with EXACTLY ONE member in the creator's celula", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: SHEET_URL })
    stubSheetCsv(csvOf([doneRow("Juan Pérez")])) // distinto spelling: prueba normalización

    const summary = await syncTaskSheet(task.id)

    assert.equal(summary.autoMatchedLinks, 1)
    assert.equal(summary.countedRows, 1)
    assert.deepEqual(summary.unmatchedUsers, {})
    // El link quedó persistido (visible/editable en la UI) con el raw del sheet.
    const links = await listTaskSheetMembers(task.id)
    assert.equal(links.length, 1)
    assert.equal(links[0].memberId, member.id)
    assert.equal(links[0].sheetUser, "Juan Pérez")
  })

  it("keeps the row unmatched when NO member in the celula matches", async () => {
    await seedUser("user-m6", "m6", "M6")
    await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: SHEET_URL })
    stubSheetCsv(csvOf([doneRow("ghost.user")]))

    const summary = await syncTaskSheet(task.id)

    assert.equal(summary.autoMatchedLinks, 0)
    assert.equal(summary.countedRows, 0)
    assert.equal(summary.unmatchedUsers["ghost.user"], 1)
    assert.ok(summary.warning, "expected a warning when nothing counts")
    assert.equal((await listTaskSheetMembers(task.id)).length, 0)
  })

  it("never auto-matches when the celula has >1 member with the same canonical (homonym safety)", async () => {
    await seedUser("user-m6", "m6", "M6")
    // Homónimos de la MISMA célula → ambos person_id NULL (invariante 027):
    // cero candidatos para el auto-match.
    await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    await insertMember("user-m6", { name: "Juan Pérez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-02" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: SHEET_URL })
    stubSheetCsv(csvOf([doneRow("juan.perez")]))

    const summary = await syncTaskSheet(task.id)

    assert.equal(summary.autoMatchedLinks, 0)
    assert.equal(summary.unmatchedUsers["juan.perez"], 1)
    assert.equal((await listTaskSheetMembers(task.id)).length, 0)
  })

  it("auto-matches a single global match even when the member lives in ANOTHER celula", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedUser("user-shipping", "shipping", "Shipping")
    // El único member con ese canonical vive en Shipping (tareas generales:
    // la planilla une a todos los supervisores → el match es global).
    const shippingJuan = await insertMember("user-shipping", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: SHEET_URL })
    stubSheetCsv(csvOf([doneRow("juan perez")]))

    const summary = await syncTaskSheet(task.id)

    assert.equal(summary.autoMatchedLinks, 1)
    assert.equal(summary.unmatchedUsers["juan perez"], undefined)
    const links = await listTaskSheetMembers(task.id)
    assert.equal(links.length, 1)
    // El miembro vinculado es el de Shipping (único match global).
    assert.equal(links[0].memberId, shippingJuan.id)
  })

  it("keeps the row unmatched when the same canonical exists in >1 celula (global ambiguity)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedUser("user-shipping", "shipping", "Shipping")
    // Mismo canonical en dos células (homónimos reales o persona en dos
    // rosters): el match global es ambiguo → resolución manual, nunca
    // auto-vincular.
    await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    await insertMember("user-shipping", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: SHEET_URL })
    stubSheetCsv(csvOf([doneRow("juan.perez")]))

    const summary = await syncTaskSheet(task.id)

    assert.equal(summary.autoMatchedLinks, 0)
    assert.equal(summary.unmatchedUsers["juan.perez"], 1)
    assert.equal((await listTaskSheetMembers(task.id)).length, 0)
  })

  it("manual alias always wins; a supervisor remap is respected on the next run", async () => {
    await seedUser("user-m6", "m6", "M6")
    const juan = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const maria = await insertMember("user-m6", { name: "Maria Gomez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: SHEET_URL })
    await replaceTaskSheetMembers(task.id, [{ memberId: juan.id, sheetUser: "jperez" }])

    // Run 1: el alias manual "jperez" matchea sin pasar por el auto-match.
    stubSheetCsv(csvOf([doneRow("jperez")]))
    const first = await syncTaskSheet(task.id)
    assert.equal(first.autoMatchedLinks, 0)
    assert.equal(first.countedRows, 1)
    assert.deepEqual(first.byMember[juan.id], { done: 1, found: 0, hardMatch: 0, softMatch: 0, notFound: 0, noMatch: 1, other: 0 })

    // El supervisor re-mapea jperez → Maria (reemplaza el mapeo entero).
    await replaceTaskSheetMembers(task.id, [{ memberId: maria.id, sheetUser: "jperez" }])
    stubSheetCsv(csvOf([doneRow("jperez")]))
    const second = await syncTaskSheet(task.id)
    assert.equal(second.autoMatchedLinks, 0)
    assert.equal(second.countedRows, 1)
    assert.ok(second.byMember[maria.id], "rows counted under the remapped member")
    assert.equal(second.byMember[juan.id], undefined)
    // La selección manual queda persistida.
    const links = await listTaskSheetMembers(task.id)
    assert.equal(links.length, 1)
    assert.equal(links[0].memberId, maria.id)
  })

  it("price validation: one CSV row counts 3 independent site results (found/not_found)", async () => {
    await seedUser("user-m6", "m6", "M6")
    const juan = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "PV", sheetUrl: SHEET_URL })

    // Planilla Price Validation: USER + 3 RESULTADO_* + timestamps. Sin
    // TASK_STATUS (todas las filas cuentan), fecha en "Update date".
    const csv = [
      "USER,UPDATE DATE,RESULTADO_AMAZON,RESULTADO_TEMU,RESULTADO_FALABELLA,TIMESTAMP_START,TIMESTAMP_END",
      `juan.perez,${todayISO()},Found,Not_Found,Found,${todayISO()} 12:08:34,${todayISO()} 12:13:09`,
    ].join("\n")
    stubSheetCsv(csv)

    const summary = await syncTaskSheet(task.id)

    // 2 Found + 1 Not_Found por fila → 3 resultados independientes.
    assert.equal(summary.countedRows, 3)
    assert.equal(summary.byResult.found, 2)
    assert.equal(summary.byResult.not_found, 1)
    assert.equal(summary.byMember[juan.id]?.found, 2)
    assert.equal(summary.byMember[juan.id]?.notFound, 1)
    assert.equal(summary.byMember[juan.id]?.done, 3)

    // Se persistieron 3 rows (una por site) con el mismo timestamp → gaps 0.
    const stats = await db.execute("SELECT result, count FROM task_daily_stats WHERE task_id = ? ORDER BY result", [task.id])
    const byResult = new Map((stats.rows as unknown as Array<{ result: string; count: number }>).map((r) => [r.result, r.count]))
    assert.equal(byResult.get("found"), 2)
    assert.equal(byResult.get("not_found"), 1)
  })
})
