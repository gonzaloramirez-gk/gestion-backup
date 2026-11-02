/**
 * Justificación del exceso de PLATAFORMA (Supabase) end-to-end
 * (rework-baches Fase 6.5, R7/R9.1).
 *
 * Cubre:
 * - `create` → pendiente baja (bucket recomputado con el MISMO motor que el
 *   overview) → `void` deja el pendiente como estaba;
 * - clamp O2 (`min(pedido, bucket)`) sobre el bucket de plataforma;
 * - ownership: solo el supervisor dueño de la célula de la persona puede crear;
 * - el diálogo PM (`getBacheWindowsCore`) expone `data.excess` con el shape real
 *   (antes devolvía `excess: []` y el create fallaba con error explícito).
 *
 * Harness: BD temporal (mismo patrón que tests/baches-excess-justify.test.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { createGapJustificationCore, voidGapJustificationCore } from "@/lib/actions/gap-justifications-core"
import { listActiveExcessForTaskPerson } from "@/lib/db/repos/gap-justifications"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertMember } from "@/lib/db/repos/members"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const DATE = "2026-08-25"
const FROM = "2026-08-24"
const TO = "2026-08-30"
const SUP = "user-sup"
const OTHER = "user-other"
const PERSON = "juan.munoz"
const SCHEMA = "s1"
const TASK_ID = `supabase:${SCHEMA}`
const VIEWER = { userId: SUP, role: "supervisor" }

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number): string {
  return new Date(Date.UTC(2026, 7, 25, hour + 3, minute)).toISOString()
}

async function seedSupervisor(id: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, id, "hash", celula, new Date().toISOString()],
  })
}

async function seedPersonAndMember(userId: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [PERSON, PERSON, "Juan Muñoz", new Date().toISOString(), `${PERSON}@grupokelsoft.com`],
  })
  await insertMember(userId, {
    name: "Juan Muñoz",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
}

/** 11 entregas de 1 min cada 10 min desde 09:15 → 10 huecos de 9 min (bucket 60, tope). */
async function seedCanonical(): Promise<void> {
  await upsertInitiative({ schemaId: SCHEMA, name: "Init s1" })
  for (let index = 0; index < 11; index++) {
    const endMin = 9 * 60 + 15 + index * 10 + 1
    await upsertDelivery({
      eventId: 100 + index,
      schemaId: SCHEMA,
      taskId: `t-${index}`,
      rpcUsername: PERSON,
      rpcFullName: null,
      submittedAt: artIso(Math.floor(endMin / 60), endMin % 60),
      durationSeconds: 60,
    })
  }
}

async function dialog(): Promise<Awaited<ReturnType<typeof getBacheWindowsCore>>> {
  return getBacheWindowsCore(TASK_ID, "", FROM, TO, VIEWER, PERSON)
}

describe("exceso de plataforma — justificación end-to-end (F6.5)", () => {
  it("el diálogo expone el exceso real (antes era `excess: []`)", async () => {
    await seedSupervisor(SUP, "Alfa")
    await seedPersonAndMember(SUP)
    await seedCanonical()

    const result = await dialog()
    assert.ok(result.ok)
    assert.deepEqual(result.data.excess, [
      {
        date: DATE,
        period: "morning",
        seconds: 3600,
        justifiedMinutes: 0,
        pendingMinutes: 60,
        canJustify: true,
        // Fase 7: sin filas activas todavía; el bucket expone la lista vacía.
        canVoid: false,
        justifications: [],
      },
    ])
  })

  it("create → pendiente baja; void → vuelve al pendiente original", async () => {
    await seedSupervisor(SUP, "Alfa")
    await seedPersonAndMember(SUP)
    await seedCanonical()

    const created = await createGapJustificationCore(SUP, {
      taskId: TASK_ID,
      memberId: "",
      personId: PERSON,
      gapDate: DATE,
      minutes: 30,
      motive: "corte de luz",

      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(created.ok, true, created.ok ? "" : created.error)
    assert.ok(created.ok)

    const afterCreate = await dialog()
    assert.ok(afterCreate.ok)
    assert.equal(afterCreate.data.excess[0].justifiedMinutes, 30)
    assert.equal(afterCreate.data.excess[0].pendingMinutes, 30)
    assert.equal(afterCreate.data.excess[0].canJustify, true)

    const voided = await voidGapJustificationCore(SUP, created.data.id)
    assert.equal(voided.ok, true, voided.ok ? "" : voided.error)

    const afterVoid = await dialog()
    assert.ok(afterVoid.ok)
    assert.equal(afterVoid.data.excess[0].justifiedMinutes, 0)
    assert.equal(afterVoid.data.excess[0].pendingMinutes, 60)
    assert.deepEqual(await listActiveExcessForTaskPerson(TASK_ID, PERSON, FROM, TO), [])
  })

  it("clamp O2: pedir 90 min persiste 60 (el tope del bucket)", async () => {
    await seedSupervisor(SUP, "Alfa")
    await seedPersonAndMember(SUP)
    await seedCanonical()

    const created = await createGapJustificationCore(SUP, {
      taskId: TASK_ID,
      memberId: "",
      personId: PERSON,
      gapDate: DATE,
      minutes: 90,
      motive: "sin señal",

      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.ok(created.ok)
    assert.equal(Number(created.data.minutes), 60, "min(pedido, bucket)")

    const after = await dialog()
    assert.ok(after.ok)
    assert.equal(after.data.excess[0].pendingMinutes, 0)
    assert.equal(after.data.excess[0].canJustify, false, "el período quedó cerrado")
  })

  it("un supervisor de OTRA célula también justifica (cualquier célula)", async () => {
    await seedSupervisor(SUP, "Alfa")
    await seedSupervisor(OTHER, "Beta")
    await seedPersonAndMember(SUP)
    await seedCanonical()

    const foreign = await createGapJustificationCore(OTHER, {
      taskId: TASK_ID,
      memberId: "",
      personId: PERSON,
      gapDate: DATE,
      minutes: 30,
      motive: "justifica otra célula",

      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(foreign.ok, true)

    // El diálogo del viewer ajeno también habilita la acción (queda pendiente).
    const otherView = await getBacheWindowsCore(TASK_ID, "", FROM, TO, { userId: OTHER, role: "supervisor" }, PERSON)
    assert.ok(otherView.ok)
    assert.equal(otherView.data.excess[0].canJustify, true)
  })

  it("sin exceso pendiente el create se rechaza con mensaje claro", async () => {
    await seedSupervisor(SUP, "Alfa")
    await seedPersonAndMember(SUP)
    // Una sola entrega: no hay huecos → no hay exceso.
    await upsertInitiative({ schemaId: SCHEMA, name: "Init s1" })
    await upsertDelivery({
      eventId: 900,
      schemaId: SCHEMA,
      taskId: "t-only",
      rpcUsername: PERSON,
      rpcFullName: null,
      submittedAt: artIso(10, 0),
      durationSeconds: 1200,
    })

    const rejected = await createGapJustificationCore(SUP, {
      taskId: TASK_ID,
      memberId: "",
      personId: PERSON,
      gapDate: DATE,
      minutes: 10,
      motive: "no hay exceso",

      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(rejected.ok, false)
    assert.match(rejected.ok ? "" : rejected.error, /exceso pendiente/)
  })
})
