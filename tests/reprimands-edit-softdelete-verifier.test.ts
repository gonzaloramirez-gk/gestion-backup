/** Verificador independiente — S8 (edición) y S9 (baja lógica) de apercibimientos. */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { Client } from "@libsql/client"

import {
  createReprimandForMember,
  deleteReprimandById,
  deleteReprimandForMember,
  listReprimandsForMember,
  updateReprimandById,
  updateReprimandForMember,
} from "@/lib/services/reprimands"
import { DELETE, PATCH } from "@/app/api/pm/apercibimientos/[id]/route"
import { resetDb, testDb } from "./helpers/db"

let db: Client
beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seed(userId: string, memberId: string, personId: string, name: string) {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, 'h', 'supervisor', 'M6', ?)",
    args: [userId, userId, "2026-01-01T00:00:00.000Z"],
  })
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [personId, personId, name, "2026-01-01T00:00:00.000Z"],
  })
  await db.execute({
    sql: `INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at)
          VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')`,
    args: [memberId, userId, personId, name],
  })
}

async function raw(id: string): Promise<Record<string, unknown>> {
  const r = await db.execute({ sql: "SELECT * FROM reprimands WHERE id = ?", args: [id] })
  assert.equal(r.rows.length, 1, "la fila tiene que existir")
  return r.rows[0] as unknown as Record<string, unknown>
}

describe("S8 — edición", () => {
  it("guardar sin cambios no falla y no toca created_at", async () => {
    await seed("u-1", "m-1", "p-1", "Ana")
    const c = await createReprimandForMember("u-1", "m-1", { date: "2026-10-20", note: "Igual." }, "u-1")
    const u = await updateReprimandForMember("u-1", "m-1", c.id, { date: "2026-10-20", note: "Igual." })
    assert.equal(u.note, "Igual.")
    assert.equal(u.createdAt, c.createdAt)
    assert.equal((await updateReprimandById(c.id, { date: "2026-10-20", note: "Igual." })).note, "Igual.")
  })

  it("una fila recién creada tiene updatedAt === createdAt y deleted_at NULL", async () => {
    await seed("u-1", "m-1", "p-1", "Ana")
    const c = await createReprimandForMember("u-1", "m-1", { date: "2026-10-20", note: "Nueva." })
    assert.equal(c.updatedAt, c.createdAt)
    assert.equal((await raw(c.id)).deleted_at, null)
  })
})

describe("S9 — baja lógica", () => {
  it("la baja mueve updated_at y conserva date/note; deleted_by es el actor", async () => {
    await seed("u-1", "m-1", "p-1", "Ana")
    const c = await createReprimandForMember("u-1", "m-1", { date: "2026-10-20", note: "Baja." }, "u-1")
    await db.execute({
      sql: "UPDATE reprimands SET created_at = ?, updated_at = ? WHERE id = ?",
      args: ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", c.id],
    })
    await deleteReprimandForMember("u-1", "m-1", c.id, "u-1")
    const row = await raw(c.id)
    assert.equal(row.created_at, "2026-01-01T00:00:00.000Z")
    assert.ok(String(row.updated_at) > "2026-01-01T00:00:00.000Z")
    assert.equal(row.deleted_by, "u-1")
    assert.equal(row.date, "2026-10-20")
    assert.equal(row.note, "Baja.")
  })

  it("repetir baja o editar una fila dada de baja no la muta", async () => {
    await seed("u-1", "m-1", "p-1", "Ana")
    const c = await createReprimandForMember("u-1", "m-1", { date: "2026-10-20", note: "Snap." }, "u-1")
    await deleteReprimandForMember("u-1", "m-1", c.id, "u-1")
    const snap = JSON.stringify(await raw(c.id))
    await assert.rejects(
      () => deleteReprimandForMember("u-1", "m-1", c.id, "u-1"),
      /Apercibimiento no encontrado\./,
    )
    await assert.rejects(
      () => updateReprimandForMember("u-1", "m-1", c.id, { date: "2026-10-21", note: "x" }),
      /Apercibimiento no encontrado\./,
    )
    await assert.rejects(() => deleteReprimandById(c.id, "pm"), /Apercibimiento no encontrado\./)
    assert.equal(JSON.stringify(await raw(c.id)), snap)
    assert.deepEqual(await listReprimandsForMember("u-1", "m-1"), [])
  })
})

describe("Migration 118 — aplicada sobre tabla pre-118", () => {
  it("agrega columnas, crea el índice parcial y deja updated_at = created_at", async () => {
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES ('p-1', 'p-1', 'Viejo', '2026-09-01T12:00:00.000Z')",
      args: [],
    })
    await db.execute("DROP INDEX IF EXISTS idx_reprimands_person_active")
    for (const col of ["deleted_by", "deleted_at", "updated_at"]) {
      await db.execute(`ALTER TABLE reprimands DROP COLUMN ${col}`)
    }
    await db.execute({
      sql: "INSERT INTO reprimands (id, person_id, date, note, created_by, created_at) VALUES ('old-1', 'p-1', '2026-09-01', 'Viejo.', NULL, '2026-09-01T12:00:00.000Z')",
      args: [],
    })
    const sql = readFileSync("lib/db/migrations/118_reprimands_edit_soft_delete.sql", "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
    for (const stmt of sql.split(";").map((s) => s.trim()).filter(Boolean)) {
      await db.execute(stmt)
    }
    const old = await raw("old-1")
    assert.equal(old.updated_at, "2026-09-01T12:00:00.000Z")
    assert.equal(old.deleted_at, null)
    const idx = await db.execute("SELECT sql FROM sqlite_master WHERE name = 'idx_reprimands_person_active'")
    assert.equal(idx.rows.length, 1)
    assert.match(String((idx.rows[0] as unknown as { sql: string }).sql), /WHERE deleted_at IS NULL/)
  })
})

describe("Ruta PM — validación antes de la auth", () => {
  it("body no-JSON → 400, id en blanco → 400", async () => {
    const bad = await PATCH(
      new Request("http://l/api/pm/apercibimientos/x", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: "no-json",
      }),
      { params: Promise.resolve({ id: "x" }) },
    )
    assert.equal(bad.status, 400)
    assert.deepEqual(await bad.json(), { error: "La fecha es obligatoria." })
    const noId = await DELETE(
      new Request("http://l/api/pm/apercibimientos/%20", { method: "DELETE" }),
      { params: Promise.resolve({ id: " " }) },
    )
    assert.equal(noId.status, 400)
    assert.deepEqual(await noId.json(), { error: "Apercibimiento requerido." })
  })
})
