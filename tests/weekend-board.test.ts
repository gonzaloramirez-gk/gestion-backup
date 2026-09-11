/**
 * Repo del tablero de guardias server-authoritative (migration 067).
 *
 * Cubre: creación idempotente de la fila inicial (20 filas nulas), CAS con
 * revisión monótona, mutación sin cambios que no avanza revisión, y dos
 * mutaciones concurrentes que NO se pisan (ambas sobreviven).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  applyBoardMutation,
  ensureWeekendLifecycle,
  getBoardLifecycle,
  getBoardState,
} from "@/lib/db/repos/weekend-board"
import {
  addManualCandidate,
  getWeekendAssignmentsInRange,
  listManualCandidates,
  upsertWeekendAssignment,
} from "@/lib/db/repos/weekend"
import {
  applyGuardiasOp,
  type BoardOp,
} from "@/lib/actions/guardias-board-core"
import { LINEUP_SLOTS } from "@/components/feature/guardias/guardias-shared"
import { resetDb, testDb } from "./helpers/db"

beforeEach(async () => {
  await resetDb()
  await testDb()
})

/** Los candidatos manuales y asignaciones referencian people(id) (FK). */
async function seedPerson(id: string): Promise<void> {
  const client = await testDb()
  await client.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, id, new Date().toISOString()],
  })
}

function place(day: "sab" | "dom", personKey: string, index: number): BoardOp {
  return { kind: "place", day, personKey, index }
}

describe("weekend-board repo", () => {
  it("getBoardState crea la fila inicial vacía (20 filas nulas) y es idempotente", async () => {
    const state = await getBoardState()
    assert.equal(state.revision, 0)
    assert.equal(state.payload.rows.length, LINEUP_SLOTS)
    assert.ok(
      state.payload.rows.every((row) => row.sab === null && row.dom === null),
    )
    assert.deepEqual(state.payload.onDuty, [])

    const again = await getBoardState()
    assert.equal(again.revision, 0)
  })

  it("la revisión avanza de forma monótona con cada mutación aplicada", async () => {
    const first = await applyBoardMutation((payload) =>
      applyGuardiasOp(payload, place("sab", "p:ana", 0)),
    )
    assert.equal(first.revision, 1)
    const second = await applyBoardMutation((payload) =>
      applyGuardiasOp(payload, place("sab", "p:beto", 1)),
    )
    assert.equal(second.revision, 2)
    assert.equal(second.payload.rows[0]?.sab, "p:ana")
    assert.equal(second.payload.rows[1]?.sab, "p:beto")
  })

  it("una mutación sin cambios (FWW) no avanza la revisión", async () => {
    const first = await applyBoardMutation((payload) =>
      applyGuardiasOp(payload, place("sab", "p:ana", 0)),
    )
    assert.equal(first.revision, 1)
    const rejected = await applyBoardMutation((payload) =>
      applyGuardiasOp(payload, place("sab", "p:beto", 0)),
    )
    assert.equal(rejected.revision, 1)
    assert.equal(rejected.payload.rows[0]?.sab, "p:ana")
  })

  it("dos mutaciones concurrentes no se pisan: ambas sobreviven (CAS)", async () => {
    await getBoardState()
    const [a, b] = await Promise.all([
      applyBoardMutation((payload) =>
        applyGuardiasOp(payload, place("sab", "p:ana", 0)),
      ),
      applyBoardMutation((payload) =>
        applyGuardiasOp(payload, place("sab", "p:beto", 1)),
      ),
    ])

    const final = await getBoardState()
    assert.ok(final.payload.rows.some((row) => row.sab === "p:ana"))
    assert.ok(final.payload.rows.some((row) => row.sab === "p:beto"))
    // Exactamente dos avances: ninguna actualización se perdió por la carrera.
    assert.equal(final.revision, 2)
    assert.ok(a.revision <= 2 && b.revision <= 2)
  })
})

describe("weekend-board lifecycle (migration 068)", () => {
  const KEY_A = "2026-09-12|2026-09-13"
  const KEY_B = "2026-09-19|2026-09-20"

  it("adopta el weekend_key sin resetear y resetea el payload al cambiar de finde", async () => {
    await applyBoardMutation((payload) =>
      applyGuardiasOp(payload, place("sab", "p:ana", 0)),
    )

    // Primer read (fila sin key): adopta el finde vigente sin perder el armado.
    await ensureWeekendLifecycle({ weekendKey: KEY_A, weekendOver: false })
    let state = await getBoardState()
    assert.equal(state.payload.rows[0]?.sab, "p:ana")
    assert.deepEqual(await getBoardLifecycle(), {
      weekendKey: KEY_A,
      cleanedWeekendKey: null,
    })

    // Finde nuevo: el payload viejo no se muestra (20 filas nulas, sin on-duty).
    await ensureWeekendLifecycle({ weekendKey: KEY_B, weekendOver: false })
    state = await getBoardState()
    assert.equal(state.payload.rows.length, LINEUP_SLOTS)
    assert.ok(state.payload.rows.every((row) => row.sab === null && row.dom === null))
    assert.deepEqual(state.payload.onDuty, [])
    assert.deepEqual(await getBoardLifecycle(), {
      weekendKey: KEY_B,
      cleanedWeekendKey: null,
    })
  })

  it("weekendOver borra TODOS los candidatos manuales y resetea el tablero, una sola vez", async () => {
    await applyBoardMutation((payload) =>
      applyGuardiasOp(payload, place("sab", "p:ana", 0)),
    )
    await seedPerson("p:ana")
    await seedPerson("p:beto")
    await addManualCandidate("Celula A", "p:ana", "both", null)
    await addManualCandidate("Celula B", "p:beto", "saturday", null)

    await ensureWeekendLifecycle({ weekendKey: KEY_A, weekendOver: true })
    assert.equal((await listManualCandidates()).length, 0)
    const state = await getBoardState()
    assert.ok(state.payload.rows.every((row) => row.sab === null && row.dom === null))
    assert.deepEqual(await getBoardLifecycle(), {
      weekendKey: KEY_A,
      cleanedWeekendKey: KEY_A,
    })

    // Idempotente: un candidato agregado DESPUÉS no se borra al re-correr el
    // mismo finde (el guard `cleaned_weekend_key` ya lo marcó como limpiado).
    await seedPerson("p:caro")
    await addManualCandidate("Celula A", "p:caro", "both", null)
    await ensureWeekendLifecycle({ weekendKey: KEY_A, weekendOver: true })
    assert.equal((await listManualCandidates()).length, 1)
  })

  it("nunca toca weekend_assignments", async () => {
    await seedPerson("p:ana")
    await seedPerson("p:beto")
    await upsertWeekendAssignment("2026-09-12", "p:ana", null)
    await addManualCandidate("Celula A", "p:beto", "both", null)

    await ensureWeekendLifecycle({ weekendKey: KEY_A, weekendOver: true })

    const assigned = await getWeekendAssignmentsInRange("2026-09-12", "2026-09-13")
    assert.equal(assigned.length, 1)
    assert.equal(assigned[0]?.personId, "p:ana")
  })

  it("es idempotente: con el finde ya adoptado no vuelve a escribir", async () => {
    await getBoardState()
    await ensureWeekendLifecycle({ weekendKey: KEY_A, weekendOver: false })
    const first = await getBoardState()
    await ensureWeekendLifecycle({ weekendKey: KEY_A, weekendOver: false })
    const second = await getBoardState()
    assert.equal(second.revision, first.revision)
  })
})
