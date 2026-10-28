/**
 * Justificación de baches Supabase (fix 2026-09-10): anclaje por persona.
 *
 * Cubre: repo (create/void/list por personId, member "" + person_id),
 * permiso autoritativo (dueño de célula crea, otra célula y PM rechazados),
 * core Supabase (ventanas desde deliveries + justificación adjunta +
 * canJustify/canVoid) y split del dashboard (resta lo justificado con tope).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import {
  createGapJustificationCore,
  voidGapJustificationCore,
} from "@/lib/actions/gap-justifications-core"
import {
  createJustification,
  getActiveForRange,
  listActiveForTaskPerson,
  listHistoryGrouped,
  listVoidedForTaskPerson,
  voidJustificationById,
} from "@/lib/db/repos/gap-justifications"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { getPmDashboard } from "@/lib/services/pm-dashboard"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, role: "supervisor" | "pm", celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [id, username, "hash", role, celula, new Date().toISOString()],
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
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
    args: [id, userId, personId, name],
  })
}

const SCHEMA = "sch-plataforma"
const TASK = `supabase:${SCHEMA}`
const PERSON = "juan.perez"
const DAY = "2026-09-08"

async function seedSupabaseGap(): Promise<void> {
  await upsertInitiative({ schemaId: SCHEMA, name: "Plataforma" })
  // 07:00→07:02 y 07:20→07:22 ART (10:00/10:20 UTC): hueco de 18 min.
  await upsertDelivery({
    eventId: 1,
    schemaId: SCHEMA,
    taskId: "t1",
    rpcUsername: "juan.perez",
    rpcFullName: "Juan Perez",
    submittedAt: `${DAY}T10:00:00.000Z`,
    durationSeconds: 120,
  })
  await upsertDelivery({
    eventId: 2,
    schemaId: SCHEMA,
    taskId: "t2",
    rpcUsername: "juan.perez",
    rpcFullName: "Juan Perez",
    submittedAt: `${DAY}T10:20:00.000Z`,
    durationSeconds: 120,
  })
}

const SUPA_JUST = {
  taskId: TASK,
  memberId: "",
  personId: PERSON,
  gapDate: DAY,
  windowFrom: "07:00",
  windowTo: "07:18",
  minutes: 18,
  motive: "Soporte en otra iniciativa",
}

// ---------------------------------------------------------------------------
// Repo por persona
// ---------------------------------------------------------------------------

describe("gap-justifications supabase repo", () => {
  it("create guarda con member vacío + person_id; getActiveForRange y por persona la devuelven", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedPerson(PERSON, "Juan Perez")
    await seedMember("member-juan", "user-sup", PERSON, "Juan Perez")

    const created = await createJustification({ ...SUPA_JUST, authorUserId: "user-sup" })
    assert.equal(created.status, "active")
    assert.equal(created.memberId, "")
    assert.equal(created.personId, PERSON)

    const active = await getActiveForRange("2026-09-01", "2026-09-30")
    assert.equal(active.length, 1)
    assert.equal(active[0].personId, PERSON)

    const byPerson = await listActiveForTaskPerson(TASK, PERSON, "2026-09-01", "2026-09-30")
    assert.equal(byPerson.length, 1)
    assert.equal(byPerson[0].motive, SUPA_JUST.motive)
  })

  it("sheets exige member y rechaza person; supabase exige person", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await assert.rejects(
      () => createJustification({ ...SUPA_JUST, taskId: "task-sheets", memberId: "", personId: PERSON, authorUserId: "user-sup" }),
      /datos/i,
    )
    await assert.rejects(
      () => createJustification({ ...SUPA_JUST, personId: null, authorUserId: "user-sup" }),
      /datos/i,
    )
  })

  it("historial agrupa supabase por persona con nombre y célula del roster", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedPerson(PERSON, "Juan Perez")
    await seedMember("member-juan", "user-sup", PERSON, "Juan Perez")
    await upsertInitiative({ schemaId: SCHEMA, name: "Plataforma" })
    await createJustification({ ...SUPA_JUST, authorUserId: "user-sup" })

    const groups = await listHistoryGrouped("2026-09-01", "2026-09-30")
    assert.equal(groups.length, 1)
    assert.equal(groups[0].users.length, 1)
    assert.equal(groups[0].users[0].personId, PERSON)
    assert.equal(groups[0].users[0].memberName, "Juan Perez")
    assert.equal(groups[0].users[0].celula, "M6")
    assert.equal(groups[0].users[0].justifications[0].taskTitle, "Plataforma")
  })
})

// ---------------------------------------------------------------------------
// Permiso autoritativo Supabase
// ---------------------------------------------------------------------------

describe("gap-justifications supabase permiso", () => {
  it("cualquier supervisor crea (cualquier célula); PM rechazada; solo el autor anula", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedUser("user-m9", "otro", "supervisor", "M9")
    await seedUser("user-pm", "pm", "pm", null)
    await seedPerson(PERSON, "Juan Perez")
    await seedMember("member-juan", "user-sup", PERSON, "Juan Perez")

    // M9 (otra célula) crea una justificación de una persona de M6.
    const foreign = await createGapJustificationCore("user-m9", { ...SUPA_JUST })
    assert.equal(foreign.ok, true)

    const pm = await createGapJustificationCore("user-pm", { ...SUPA_JUST })
    assert.equal(pm.ok, false)

    if (!foreign.ok) return
    assert.equal((await getActiveForRange("2026-09-01", "2026-09-30")).length, 1)

    // Anular: el autor sí, otro supervisor no (ni la PM).
    const voidForeign = await voidGapJustificationCore("user-sup", foreign.data.id)
    assert.equal(voidForeign.ok, false)

    const voidPm = await voidGapJustificationCore("user-pm", foreign.data.id)
    assert.equal(voidPm.ok, false)
    assert.equal((await getActiveForRange("2026-09-01", "2026-09-30")).length, 1)

    const voidOwn = await voidGapJustificationCore("user-m9", foreign.data.id)
    assert.equal(voidOwn.ok, true)
    assert.equal((await getActiveForRange("2026-09-01", "2026-09-30")).length, 0)
  })
})

// ---------------------------------------------------------------------------
// Core + split del dashboard
// ---------------------------------------------------------------------------

describe("gap-justifications supabase join coverage", () => {
  it("el core devuelve la ventana Supabase con justificación, canJustify/canVoid y umbral 10", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedPerson(PERSON, "Juan Perez")
    await seedMember("member-juan", "user-sup", PERSON, "Juan Perez")
    await seedSupabaseGap()

    const before = await getBacheWindowsCore(TASK, "", DAY, DAY, { userId: "user-sup", role: "supervisor" }, PERSON)
    assert.equal(before.ok, true)
    if (!before.ok) return
    assert.equal(before.data.windows.length, 1)
    assert.equal(before.data.windows[0].from, "07:00")
    assert.equal(before.data.windows[0].to, "07:18")
    assert.equal(before.data.windows[0].minutes, 18)
    assert.equal(before.data.windows[0].justification, null)
    assert.equal(before.data.windows[0].canJustify, true)
    assert.equal(before.data.thresholdMinutes, 10)

    await createJustification({ ...SUPA_JUST, authorUserId: "user-sup" })

    const asAuthor = await getBacheWindowsCore(TASK, "", DAY, DAY, { userId: "user-sup", role: "supervisor" }, PERSON)
    assert.equal(asAuthor.ok, true)
    if (!asAuthor.ok) return
    assert.equal(asAuthor.data.windows[0].justification?.motive, SUPA_JUST.motive)
    assert.equal(asAuthor.data.windows[0].canJustify, false)
    assert.equal(asAuthor.data.windows[0].canVoid, true)

    const asReader = await getBacheWindowsCore(TASK, "", DAY, DAY, null, PERSON)
    assert.equal(asReader.ok, true)
    if (!asReader.ok) return
    assert.equal(asReader.data.windows[0].justification?.motive, SUPA_JUST.motive)
    assert.equal(asReader.data.windows[0].canJustify, false)
    assert.equal(asReader.data.windows[0].canVoid, false)
  })

  it("sin personId el core supabase rechaza en español", async () => {
    const result = await getBacheWindowsCore(TASK, "", DAY, DAY, null, null)
    assert.equal(result.ok, false)
  })

  it("el dashboard propaga personId y resta lo justificado con tope", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedPerson(PERSON, "Juan Perez")
    await seedMember("member-juan", "user-sup", PERSON, "Juan Perez")
    await seedSupabaseGap()
    await createJustification({ ...SUPA_JUST, authorUserId: "user-sup" })

    const data = await getPmDashboard({ desde: DAY, hasta: DAY, celula: null })
    const row = data.topBaches.find((b) => b.taskId === TASK)
    assert.ok(row)
    assert.equal(row?.personId, PERSON)
    assert.equal(row?.minutes, 18)
    assert.equal(row?.justifiedMinutes, 18)
    assert.equal(row?.unjustifiedMinutes, 0)

    const insight = data.gapInsights.find((g) => g.taskId === TASK)
    assert.ok(insight)
    assert.equal(insight?.leaders[0]?.personId, PERSON)
    assert.equal(insight?.leaders[0]?.justifiedMinutes, 18)
    assert.equal(insight?.leaders[0]?.unjustifiedMinutes, 0)
  })
})

// ---------------------------------------------------------------------------
// Anuladas en el diálogo (anclaje por persona)
// ---------------------------------------------------------------------------

describe("gap-justifications supabase voided en el diálogo", () => {
  async function seedOwner(): Promise<void> {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedPerson(PERSON, "Juan Perez")
    await seedMember("member-juan", "user-sup", PERSON, "Juan Perez")
    await seedSupabaseGap()
  }

  it("la carga trae las anuladas de esa ventana (sin activa, re-justificable)", async () => {
    await seedOwner()
    const target = await createJustification({ ...SUPA_JUST, authorUserId: "user-sup" })
    await voidJustificationById(target.id, "user-sup")

    const repoVoided = await listVoidedForTaskPerson(TASK, PERSON, DAY, DAY)
    assert.equal(repoVoided.length, 1)
    assert.equal(repoVoided[0].authorName, "sup")

    const result = await getBacheWindowsCore(TASK, "", DAY, DAY, { userId: "user-sup", role: "supervisor" }, PERSON)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.windows.length, 1)
    const window = result.data.windows[0]
    assert.equal(window.justification, null)
    assert.equal(window.voidedJustifications.length, 1)
    assert.equal(window.voidedJustifications[0].id, target.id)
    assert.equal(window.voidedJustifications[0].motive, SUPA_JUST.motive)
    assert.equal(window.voidedJustifications[0].authorName, "sup")
    assert.ok(window.voidedJustifications[0].voidedAt)
    assert.equal(window.canJustify, true)
    assert.equal(window.canVoid, false)
  })

  it("activa + anulada vieja conviven sin mezclarse (también para la PM)", async () => {
    await seedOwner()
    const old = await createJustification({ ...SUPA_JUST, motive: "Vieja", authorUserId: "user-sup" })
    await voidJustificationById(old.id, "user-sup")
    const current = await createJustification({ ...SUPA_JUST, motive: "Actual", authorUserId: "user-sup" })

    const result = await getBacheWindowsCore(TASK, "", DAY, DAY, { userId: "user-sup", role: "supervisor" }, PERSON)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.windows[0].justification?.id, current.id)
    assert.equal(result.data.windows[0].justification?.motive, "Actual")
    assert.equal(result.data.windows[0].voidedJustifications.length, 1)
    assert.equal(result.data.windows[0].voidedJustifications[0].id, old.id)
    assert.equal(result.data.windows[0].voidedJustifications[0].motive, "Vieja")

    const asReader = await getBacheWindowsCore(TASK, "", DAY, DAY, null, PERSON)
    assert.equal(asReader.ok, true)
    if (!asReader.ok) return
    assert.equal(asReader.data.windows[0].justification?.motive, "Actual")
    assert.equal(asReader.data.windows[0].voidedJustifications.length, 1)
    assert.equal(asReader.data.windows[0].voidedJustifications[0].motive, "Vieja")
  })
})
