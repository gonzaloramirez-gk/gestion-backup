/**
 * Máximo tolerable por tarea (rework-baches Fase 2, R1.1/R1.4).
 *
 * El campo es OBLIGATORIO al crear/editar (O1: sin default silencioso), entero
 * positivo en segundos, se persiste/lee por repo y servicio, y su cambio
 * limpia el hash del CSV (el próximo sync corre completo). La invalidación del
 * payload derivado se verifica en `tests/task-sheets-derived-payload.test.ts`.
 *
 * Patrón node:test + temp-file libsql (tests/helpers/db.ts).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { getTaskById, insertTask, updateTaskById } from "@/lib/db/repos/tasks"
import { assertMaxGapToleranceSeconds, createTask, updateTask } from "@/lib/services/tasks"
import { isValidMaxGapToleranceSeconds, MAX_GAP_TOLERANCE_MIN_SECONDS } from "@/lib/domain/task"
import { query } from "@/lib/db/query"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

const SHEET_URL = "https://docs.google.com/spreadsheets/d/max-tolerance-test/edit?gid=0"

describe("isValidMaxGapToleranceSeconds (dominio puro)", () => {
  it("acepta enteros positivos y rechaza el resto", () => {
    assert.equal(MAX_GAP_TOLERANCE_MIN_SECONDS, 1)
    assert.equal(isValidMaxGapToleranceSeconds(1), true)
    assert.equal(isValidMaxGapToleranceSeconds(60), true)
    assert.equal(isValidMaxGapToleranceSeconds(600), true)
    for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity, "120", null, undefined, {}, []]) {
      assert.equal(isValidMaxGapToleranceSeconds(bad), false, `esperaba inválido: ${String(bad)}`)
    }
  })

  it("assertMaxGapToleranceSeconds lanza con input inválido", () => {
    assert.doesNotThrow(() => assertMaxGapToleranceSeconds(120))
    assert.throws(() => assertMaxGapToleranceSeconds(0), /obligatorio/)
    assert.throws(() => assertMaxGapToleranceSeconds(1.5), /obligatorio/)
    assert.throws(() => assertMaxGapToleranceSeconds(undefined), /obligatorio/)
  })
})

describe("createTask exige y persiste el máximo tolerable (R1.1)", () => {
  it("crea con la tolerancia dada y la lee de vuelta", async () => {
    await seedUser("user-a", "alice")
    const task = await createTask("user-a", { title: "Con tolerancia", maxGapToleranceSeconds: 180 })

    assert.equal(task.maxGapToleranceSeconds, 180)
    assert.equal((await getTaskById(task.id))?.maxGapToleranceSeconds, 180)
  })

  it("rechaza tolerancia ausente o inválida (sin default silencioso)", async () => {
    await seedUser("user-a", "alice")
    await assert.rejects(
      () => createTask("user-a", { title: "Sin tolerancia" } as unknown as Parameters<typeof createTask>[1]),
      /obligatorio/,
    )
    for (const bad of [0, -30, 1.5]) {
      await assert.rejects(
        () => createTask("user-a", { title: "T", maxGapToleranceSeconds: bad }),
        /obligatorio/,
      )
    }
  })
})

describe("updateTask cambia la tolerancia y limpia el hash del CSV (R1.4)", () => {
  it("persiste el cambio y resetea sheet_csv_hash", async () => {
    await seedUser("user-a", "alice")
    const task = await insertTask("user-a", { title: "T", sheetUrl: SHEET_URL, maxGapToleranceSeconds: 120 })
    await db.execute({ sql: "UPDATE tasks SET sheet_csv_hash = 'deadbeef' WHERE id = ?", args: [task.id] })

    const updated = await updateTask(task.id, { maxGapToleranceSeconds: 300 })

    assert.equal(updated.maxGapToleranceSeconds, 300)
    const rows = await query<{ sheet_csv_hash: string | null }>(
      "SELECT sheet_csv_hash FROM tasks WHERE id = ?",
      [task.id],
    )
    assert.equal(rows[0]?.sheet_csv_hash, null)
  })

  it("rechaza una tolerancia inválida y conserva la actual cuando el patch la omite", async () => {
    await seedUser("user-a", "alice")
    const task = await insertTask("user-a", { title: "T", maxGapToleranceSeconds: 120 })

    await assert.rejects(() => updateTask(task.id, { maxGapToleranceSeconds: 0 }), /obligatorio/)

    const same = await updateTask(task.id, { title: "T2" })
    assert.equal(same.maxGapToleranceSeconds, 120)
    assert.equal(same.title, "T2")
  })
})

describe("repo: insertTask/updateTaskById con la columna 081", () => {
  it("default DDL 120 solo cuando el input la omite; el update persiste el valor", async () => {
    await seedUser("user-a", "alice")
    const task = await insertTask("user-a", { title: "Legacy" })
    assert.equal(task.maxGapToleranceSeconds, 120)

    const changed = await updateTaskById(task.id, { maxGapToleranceSeconds: 45 })
    assert.equal(changed?.maxGapToleranceSeconds, 45)
  })
})
