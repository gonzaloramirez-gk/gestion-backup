/**
 * Apercibimientos — registro disciplinario person-scoped, NO time_off.
 *
 * Contrato (feature `apercibimientos`):
 * - S1: cargar un apercibimiento NO escribe `time_off` y no bloquea nada
 *   (el guard de asignación y los badges de sanción lo ignoran).
 * - S2: una sola fecha (sin fecha de fin), motivo y autor.
 * - S5/S6: person-scoped — se lee igual desde cualquier célula y para el PM.
 * - S7: fecha ISO válida y motivo obligatorio (≤500), con mensajes es.
 * - La ruta del PM valida antes de la auth (verdaderos 400 sin sesión).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Client } from "@libsql/client"

import { parseReprimandFields, REPRIMAND_NOTE_MAX_LENGTH } from "@/lib/domain/reprimands"
import { insertReprimand, listReprimandsByPersonIds } from "@/lib/db/repos/reprimands"
import {
  createReprimandForMember,
  createReprimandForPerson,
  deleteReprimandById,
  deleteReprimandForMember,
  listReprimandsForMember,
  listReprimandsForPerson,
  updateReprimandById,
  updateReprimandForMember,
} from "@/lib/services/reprimands"
import { assertNoneSanctioned, isPersonSanctionedOn } from "@/lib/services/timeoff"
import { parseApercibimientoInput } from "@/app/api/pm/apercibimientos/route"
import { PATCH } from "@/app/api/pm/apercibimientos/[id]/route"
import { resetDb, testDb } from "./helpers/db"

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

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

async function seedMember(id: string, userId: string, personId: string | null, name: string): Promise<void> {
  await db.execute({
    sql: `INSERT INTO members
      (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at)
      VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?)`,
    args: [id, userId, personId, name, "2026-01-01", "2026-01-01"],
  })
}

async function countTimeOff(): Promise<number> {
  const result = await db.execute("SELECT COUNT(*) AS n FROM time_off")
  return Number(result.rows[0].n)
}

describe("S1 — un apercibimiento no es time_off", () => {
  it("insertar un apercibimiento deja time_off vacío y no sanciona a la persona", async () => {
    await seedUser("u-6", "m6", "M6")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-6", "u-6", "ana.gomez", "Ana")

    const created = await createReprimandForPerson(
      "ana.gomez",
      { date: "2026-10-20", note: "Llegó tarde tres veces." },
      "u-6",
    )
    assert.equal(created.personId, "ana.gomez")
    assert.equal(await countTimeOff(), 0)
    assert.equal(await isPersonSanctionedOn("ana.gomez", "2026-10-20"), false)
    // El guard de asignación sigue dejando pasar a la persona apercibida.
    await assert.doesNotReject(() => assertNoneSanctioned(["ana.gomez"], "2026-10-20"))
  })

  it("una sanción real sí bloquea — el apercibimiento no contamina el camino", async () => {
    await seedUser("u-6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-6", "u-6", "juan.perez", "Juan")
    await db.execute({
      sql: "INSERT INTO time_off (id, user_id, member_id, start_date, end_date, type, status, note, created_at) VALUES ('t-1', 'u-6', 'member-6', '2026-10-20', '2026-10-20', 'sanction', 'approved', 'Suspensión', ?)",
      args: [new Date().toISOString()],
    })
    await insertReprimand({ personId: "juan.perez", date: "2026-10-20", note: "Apercibimiento." })
    await assert.rejects(() => assertNoneSanctioned(["juan.perez"], "2026-10-20"))
  })
})

describe("S2/S5/S6 — registro person-scoped", () => {
  it("persiste una sola fecha, motivo y autor resuelto a username", async () => {
    await seedUser("u-6", "sup.m6", "M6")
    await seedPerson("ana.gomez", "Ana Gomez")

    const created = await insertReprimand({
      personId: "ana.gomez",
      date: "2026-10-20",
      note: "Uso indebido del celular.",
      createdBy: "u-6",
    })
    assert.equal(created.date, "2026-10-20")
    assert.equal(created.note, "Uso indebido del celular.")
    assert.equal(created.createdBy, "u-6")
    assert.equal(created.createdByName, "sup.m6")
    assert.ok(created.createdAt.length > 0)
  })

  it("la misma persona en dos células ve el mismo registro; devuelve más nuevo primero", async () => {
    await seedUser("u-6", "m6", "M6")
    await seedUser("u-9", "m9", "M9")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-6", "u-6", "ana.gomez", "Ana")
    await seedMember("member-9", "u-9", "ana.gomez", "Ana")

    await insertReprimand({ personId: "ana.gomez", date: "2026-10-01", note: "Primero." })
    await insertReprimand({ personId: "ana.gomez", date: "2026-10-20", note: "Segundo." })

    const fromM6 = await listReprimandsForMember("u-6", "member-6")
    const fromM9 = await listReprimandsForMember("u-9", "member-9")
    assert.deepEqual(fromM6.map((r) => r.note), ["Segundo.", "Primero."])
    assert.deepEqual(fromM9.map((r) => r.id), fromM6.map((r) => r.id))
    assert.deepEqual(await listReprimandsByPersonIds(["otra.persona"]), [])
    assert.deepEqual(await listReprimandsForPerson(null), [])
  })

  it("no inventa registros para un miembro de otro tenant", async () => {
    await seedUser("u-6", "m6", "M6")
    await seedUser("u-9", "m9", "M9")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-9", "u-9", "ana.gomez", "Ana")

    assert.deepEqual(await listReprimandsForMember("u-6", "member-9"), [])
    await assert.rejects(
      () => createReprimandForMember("u-6", "member-9", { date: "2026-10-20", note: "x" }),
      /Miembro no encontrado/,
    )
  })
})

describe("S7 — validación pura", () => {
  it("exige fecha válida y motivo, y recorta espacios", () => {
    assert.deepEqual(parseReprimandFields({ note: "x" }), {
      ok: false,
      error: "La fecha es obligatoria.",
    })
    assert.deepEqual(parseReprimandFields({ date: "20/10/2026", note: "x" }), {
      ok: false,
      error: "La fecha debe ser válida (AAAA-MM-DD).",
    })
    assert.deepEqual(parseReprimandFields({ date: "2026-10-20", note: "   " }), {
      ok: false,
      error: "El motivo es obligatorio.",
    })
    assert.deepEqual(
      parseReprimandFields({ date: "2026-10-20", note: "a".repeat(REPRIMAND_NOTE_MAX_LENGTH + 1) }),
      {
        ok: false,
        error: `El motivo no puede superar los ${REPRIMAND_NOTE_MAX_LENGTH} caracteres.`,
      },
    )
    assert.deepEqual(parseReprimandFields({ date: " 2026-10-20 ", note: "  motivo  " }), {
      ok: true,
      value: { date: "2026-10-20", note: "motivo" },
    })
  })

  it("la ruta del PM valida antes de la auth y exige persona", () => {
    assert.deepEqual(parseApercibimientoInput(null), {
      ok: false,
      error: "Cuerpo inválido: se esperaba un objeto JSON.",
    })
    assert.deepEqual(parseApercibimientoInput({ date: "2026-10-20", note: "x" }), {
      ok: false,
      error: "Persona requerida.",
    })
    assert.deepEqual(parseApercibimientoInput({ personId: "ana.gomez", date: "mal", note: "x" }), {
      ok: false,
      error: "La fecha debe ser válida (AAAA-MM-DD).",
    })
    assert.deepEqual(parseApercibimientoInput({ personId: "ana.gomez", date: "2026-10-20", note: "x" }), {
      ok: true,
      value: { personId: "ana.gomez", date: "2026-10-20", note: "x" },
    })
  })

  it("rechaza personas y miembros inexistentes con mensajes en español", async () => {
    await seedUser("u-6", "m6", "M6")
    await seedPerson("sin.vinculo", "Sin Vinculo")
    await seedMember("member-sin-persona", "u-6", null, "Sin Persona")

    await assert.rejects(
      () => createReprimandForPerson("no.existe", { date: "2026-10-20", note: "x" }),
      /Persona no encontrada/,
    )
    await assert.rejects(
      () => createReprimandForMember("u-6", "member-sin-persona", { date: "2026-10-20", note: "x" }),
      /no tiene una persona vinculada/,
    )
  })
})

describe("Edición y baja lógica (migration 118)", () => {
  it("editar mueve updated_at, conserva created_at y cambia fecha/motivo", async () => {
    await seedUser("u-6", "m6", "M6")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-6", "u-6", "ana.gomez", "Ana")
    const created = await createReprimandForMember("u-6", "member-6", {
      date: "2026-10-20",
      note: "Motivo original.",
    })
    // Timestamps viejos a propósito: prueba determinista de que updated_at se mueve.
    await db.execute({
      sql: "UPDATE reprimands SET created_at = ?, updated_at = ? WHERE id = ?",
      args: ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", created.id],
    })

    const updated = await updateReprimandForMember("u-6", "member-6", created.id, {
      date: "2026-10-21",
      note: "Motivo corregido.",
    })
    assert.equal(updated.id, created.id)
    assert.equal(updated.date, "2026-10-21")
    assert.equal(updated.note, "Motivo corregido.")
    assert.equal(updated.createdAt, "2026-01-01T00:00:00.000Z")
    assert.ok(updated.updatedAt > updated.createdAt, "updated_at tiene que avanzar")
    assert.equal((await listReprimandsForMember("u-6", "member-6"))[0].note, "Motivo corregido.")
  })

  it("la baja es lógica: la fila queda con deleted_at/deleted_by y sale de las listas", async () => {
    await seedUser("u-6", "m6", "M6")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-6", "u-6", "ana.gomez", "Ana")
    const created = await createReprimandForMember("u-6", "member-6", {
      date: "2026-10-20",
      note: "Para dar de baja.",
    })

    await deleteReprimandForMember("u-6", "member-6", created.id, "u-6")

    const rows = await db.execute(
      "SELECT deleted_at, deleted_by, note FROM reprimands WHERE id = ?",
      [created.id],
    )
    assert.equal(rows.rows.length, 1, "la fila NO se borra físicamente")
    assert.ok(String(rows.rows[0].deleted_at).length > 0)
    assert.equal(String(rows.rows[0].deleted_by), "u-6")
    assert.deepEqual(await listReprimandsForMember("u-6", "member-6"), [])
    assert.deepEqual(await listReprimandsForPerson("ana.gomez"), [])
    // Ya no se puede editar ni volver a dar de baja.
    await assert.rejects(
      () => updateReprimandForMember("u-6", "member-6", created.id, { date: "2026-10-22", note: "x" }),
      /no encontrado/,
    )
    await assert.rejects(
      () => deleteReprimandForMember("u-6", "member-6", created.id, "u-6"),
      /no encontrado/,
    )
  })

  it("no deja editar ni dar de baja un registro de otra persona", async () => {
    await seedUser("u-6", "m6", "M6")
    await seedUser("u-9", "m9", "M9")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-6", "u-6", "ana.gomez", "Ana")
    await seedMember("member-9", "u-9", "juan.perez", "Juan")
    const ajeno = await createReprimandForMember("u-9", "member-9", {
      date: "2026-10-20",
      note: "Ajeno.",
    })

    // Miembro de otro tenant → no existe para u-6.
    await assert.rejects(
      () => updateReprimandForMember("u-6", "member-9", ajeno.id, { date: "2026-10-21", note: "x" }),
      /Miembro no encontrado/,
    )
    // Miembro propio pero registro de otra persona → no encontrado.
    await assert.rejects(
      () => updateReprimandForMember("u-6", "member-6", ajeno.id, { date: "2026-10-21", note: "x" }),
      /no encontrado/,
    )
    await assert.rejects(
      () => deleteReprimandForMember("u-6", "member-6", ajeno.id, "u-6"),
      /no encontrado/,
    )
    // Sigue intacto para su dueño.
    assert.equal((await listReprimandsForPerson("juan.perez")).length, 1)
  })

  it("el PM edita y da de baja por id (es global)", async () => {
    await seedUser("pm", "pm", null)
    await seedPerson("juan.perez", "Juan Perez")
    const created = await createReprimandForPerson(
      "juan.perez",
      { date: "2026-10-20", note: "PM original." },
      "pm",
    )
    const updated = await updateReprimandById(created.id, { date: "2026-10-22", note: "PM corregido." })
    assert.equal(updated.note, "PM corregido.")
    await deleteReprimandById(created.id, "pm")
    assert.deepEqual(await listReprimandsForPerson("juan.perez"), [])
    await assert.rejects(() => updateReprimandById(created.id, { date: "2026-10-23", note: "x" }), /no encontrado/)
  })

  it("PATCH del PM valida antes de la auth", async () => {
    const bad = await PATCH(
      new Request("http://localhost/api/pm/apercibimientos/x", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ date: "2026-02-30", note: "x" }),
      }),
      { params: Promise.resolve({ id: "x" }) },
    )
    assert.equal(bad.status, 400)
    assert.deepEqual(await bad.json(), { error: "La fecha debe ser válida (AAAA-MM-DD)." })
  })
})

describe("Superficies — cada rol carga donde corresponde", () => {
  const read = (path: string): string => readFileSync(join(process.cwd(), path), "utf8")

  it("super: calendario y vista dinámica del miembro; PM: vista del matcheador", () => {
    assert.match(read("app/calendar/page.tsx"), /ReprimandForm kind="supervisor"/)
    assert.match(read("app/members/[id]/page.tsx"), /ReprimandForm kind="supervisor"/)
    assert.match(read("app/members/[id]/page.tsx"), /ReprimandList\s+mode="supervisor"/)
    assert.match(
      read("app/pm/matcheadores/[personId]/page.tsx"),
      /ReprimandForm kind="pm" personId=\{personId\}/,
    )
    assert.match(read("app/pm/matcheadores/[personId]/page.tsx"), /ReprimandList\s+mode="pm"/)
    // Edición y baja lógica cableadas en ambos transportes.
    const list = read("components/feature/reprimand-list.tsx")
    assert.match(list, /updateReprimandAction/)
    assert.match(list, /deleteReprimandAction/)
    assert.match(list, /pmMutation\(reprimand\.id, "PATCH"/)
    assert.match(list, /pmMutation\(reprimand\.id, "DELETE"/)
    // El registro no se mezcla con el timeline de ausencias (no es time_off).
    assert.doesNotMatch(read("components/feature/leave-timeline.tsx"), /reprimand/i)
  })
})
