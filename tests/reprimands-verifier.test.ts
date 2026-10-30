/**
 * Apercibimientos — probes del verificador (S1, S2, S6, S7).
 * Fija el esquema exacto (sin fecha de fin), que cargar un apercibimiento no
 * deja rastro en time_off ni en los guards de sanción, la lectura
 * person-scoped desde dos células y desde el PM, los mensajes exactos de
 * validación y que la ruta PM responde 400 antes de la auth.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { parseReprimandFields } from "@/lib/domain/reprimands"
import { listReprimandsByPersonIds } from "@/lib/db/repos/reprimands"
import { listSanctionsCovering } from "@/lib/db/repos/timeoff"
import {
  createReprimandForMember,
  createReprimandForPerson,
  listReprimandsForMember,
  listReprimandsForPerson,
} from "@/lib/services/reprimands"
import { assertNoneSanctioned, isPersonSanctionedOn } from "@/lib/services/timeoff"
import { POST } from "@/app/api/pm/apercibimientos/route"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null, role = "supervisor") {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, 'h', ?, ?, ?)",
    args: [id, username, role, celula, new Date().toISOString()],
  })
}
async function seedPerson(id: string, name: string) {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, name, new Date().toISOString()],
  })
}
async function seedMember(id: string, userId: string, personId: string | null, name: string) {
  await db.execute({
    sql: `INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at)
          VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')`,
    args: [id, userId, personId, name],
  })
}

describe("S2 — esquema sin fecha de fin", () => {
  it("reprimands tiene sólo las columnas de la spec y la migración quedó aplicada", async () => {
    const cols = await db.execute("PRAGMA table_info(reprimands)")
    assert.deepEqual(
      cols.rows.map((r) => String(r.name)),
      [
        "id",
        "person_id",
        "date",
        "note",
        "created_by",
        "created_at",
        "updated_at",
        "deleted_at",
        "deleted_by",
      ],
    )
    const idx = await db.execute(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_reprimands_person_active'",
    )
    assert.equal(idx.rows.length, 1)
    for (const version of ["117_reprimands.sql", "118_reprimands_edit_soft_delete.sql"]) {
      const mig = await db.execute("SELECT version FROM schema_migrations WHERE version = ?", [version])
      assert.equal(mig.rows.length, 1)
    }
  })
})

describe("S1 — no deja rastro en time_off ni en los guards", () => {
  it("carga del supervisor: time_off vacío y guard limpio", async () => {
    await seedUser("u-6", "m6", "M6")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-6", "u-6", "ana.gomez", "Ana")
    await createReprimandForMember("u-6", "member-6", { date: "2026-10-20", note: "Tarde." }, "u-6")
    const n = await db.execute("SELECT COUNT(*) AS n FROM time_off")
    assert.equal(Number(n.rows[0].n), 0)
    assert.deepEqual(await listSanctionsCovering(["ana.gomez"], "2026-10-20"), [])
    assert.equal(await isPersonSanctionedOn("ana.gomez", "2026-10-20"), false)
    await assertNoneSanctioned(["ana.gomez"], "2026-10-20")
  })

  it("carga del PM: time_off vacío y guard limpio", async () => {
    await seedUser("pm", "pm", null, "pm")
    await seedPerson("juan.perez", "Juan Perez")
    await createReprimandForPerson("juan.perez", { date: "2026-10-21", note: "Celular." }, "pm")
    const n = await db.execute("SELECT COUNT(*) AS n FROM time_off")
    assert.equal(Number(n.rows[0].n), 0)
    await assertNoneSanctioned(["juan.perez"], "2026-10-21")
  })
})

describe("S6 — una fila, dos células y el PM", () => {
  it("el mismo id se lee desde la otra célula y desde el camino PM", async () => {
    await seedUser("u-6", "m6", "M6")
    await seedUser("u-9", "m9", "M9")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-6", "u-6", "ana.gomez", "Ana")
    await seedMember("member-9", "u-9", "ana.gomez", "Ana")
    const created = await createReprimandForMember(
      "u-6",
      "member-6",
      { date: "2026-10-20", note: "Unico." },
      "u-6",
    )
    assert.deepEqual(
      (await listReprimandsForMember("u-9", "member-9")).map((r) => r.id),
      [created.id],
    )
    assert.deepEqual(
      (await listReprimandsForPerson("ana.gomez")).map((r) => r.id),
      [created.id],
    )
    const rows = await db.execute("SELECT COUNT(*) AS n FROM reprimands")
    assert.equal(Number(rows.rows[0].n), 1)
    assert.deepEqual(await listReprimandsByPersonIds([]), [])
    assert.deepEqual(await listReprimandsForMember("u-9", "member-6"), [])
    await assert.rejects(
      () => createReprimandForMember("u-9", "member-6", { date: "2026-10-20", note: "x" }),
      /Miembro no encontrado/,
    )
  })
})

describe("S7 — mensajes exactos", () => {
  it("rechaza fechas imposibles, motivo vacío y >500 con el texto en español", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ note: "x" }, "La fecha es obligatoria."],
      [{ date: "", note: "x" }, "La fecha es obligatoria."],
      [{ date: "2026-02-30", note: "x" }, "La fecha debe ser válida (AAAA-MM-DD)."],
      [{ date: "2026-13-01", note: "x" }, "La fecha debe ser válida (AAAA-MM-DD)."],
      [{ date: "20/10/2026", note: "x" }, "La fecha debe ser válida (AAAA-MM-DD)."],
      [{ date: "2026-10-20T00:00:00Z", note: "x" }, "La fecha debe ser válida (AAAA-MM-DD)."],
      [{ date: "2026-10-20", note: "   " }, "El motivo es obligatorio."],
      [{ date: "2026-10-20" }, "El motivo es obligatorio."],
      [{ date: "2026-10-20", note: "a".repeat(501) }, "El motivo no puede superar los 500 caracteres."],
    ]
    for (const [input, error] of cases) {
      const got = parseReprimandFields(input as { date?: unknown; note?: unknown })
      assert.equal(got.ok, false)
      if (!got.ok) assert.equal(got.error, error)
    }
    assert.equal(parseReprimandFields({ date: "2026-10-20", note: "a".repeat(500) }).ok, true)
    assert.deepEqual(parseReprimandFields({ date: " 2026-10-20 ", note: "  ok  " }), {
      ok: true,
      value: { date: "2026-10-20", note: "ok" },
    })
  })
})

describe("S4/S7 — la ruta PM valida antes de la auth", () => {
  it("body roto y fecha inválida devuelven 400 sin tocar la DB", async () => {
    const bad = await POST(
      new Request("http://localhost/api/pm/apercibimientos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      }),
    )
    assert.equal(bad.status, 400)
    assert.deepEqual(await bad.json(), { error: "Cuerpo inválido: se esperaba un objeto JSON." })
    const badDate = await POST(
      new Request("http://localhost/api/pm/apercibimientos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId: "ana.gomez", date: "2026-02-30", note: "x" }),
      }),
    )
    assert.equal(badDate.status, 400)
    assert.deepEqual(await badDate.json(), { error: "La fecha debe ser válida (AAAA-MM-DD)." })
    const n = await db.execute("SELECT COUNT(*) AS n FROM reprimands")
    assert.equal(Number(n.rows[0].n), 0)
  })
})
