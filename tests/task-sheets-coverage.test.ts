/**
 * Cobertura cross-task/cross-source en el WRITER de planilla (2026-09-16, hacia
 * adelante): un hueco en el que la persona trabajaba en OTRA tarea de planilla o
 * en una iniciativa de plataforma NO es inactividad. Se aplica ANTES del
 * permitido flexible (mismo orden que `aggregateBachesOverview`), así que un
 * tramo cubierto tampoco consume el permitido — y queda listado con sus nombres
 * (`coveredBy`) para que la UI lo rotule "Cambio de iniciativa".
 *
 * Estos tests son la red de seguridad del camino que consumen las superficies
 * (stat persistido `task_daily_stats` + `gapDetails` del payload derivado), que
 * es lo que muestran las cards del dashboard PM y el detalle de planilla.
 *
 * Detalle del harness: el writer NO crea el payload derivado (el primer render
 * lo puebla completo); el writer solo MERGEA las fechas afectadas sobre uno
 * existente. Por eso cada test hace un render ANTES de re-sincronizar, igual que
 * el flujo real (alguien abrió la planilla y después corrió el sync).
 *
 * Patrón node:test + temp-file libsql (tests/helpers/db.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, listStatsByDates, replaceTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import {
  getTaskSheetView,
  invalidateTaskSheetDerivedCache,
  parseSheetDerivedPayload,
  recomputeTaskSheetDates,
} from "@/lib/services/task-sheets"
import type { Task } from "@/lib/domain"
import { query } from "@/lib/db/query"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const SHEET_URL = "https://docs.google.com/spreadsheets/d/coverage-072/edit?gid=0"
const DAY = "2026-08-25"
const NEXT_DAY = "2026-08-26"
const SYNC_STAMP = "2026-09-16T10:00:00.000Z"
const viewer = { id: "user-admin", role: "pm" as const }

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [id, username, "hash", "supervisor", "M6", new Date().toISOString()],
  })
}

/** Miembro del roster. El alta auto-vincula la persona global (people.id). */
async function seedMember(userId: string, name: string): Promise<string> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

/** Tarea con filas [desde, hasta] del día. Filas cortas (5'): sin intra-baches. */
async function seedTask(
  userId: string,
  title: string,
  memberId: string,
  spans: Array<[string, string]>,
): Promise<Task> {
  const task = await insertTask(userId, { title, sheetUrl: `${SHEET_URL}-${title}` })
  await replaceTaskSheetMembers(task.id, [{ memberId, sheetUser: "ana.perez" }])
  await insertSheetRows(
    task.id,
    spans.map(([from, to], index) => ({
      memberId,
      date: DAY,
      result: "done",
      timestampStart: `${DAY} ${from}:00`,
      timestampEnd: `${DAY} ${to}:00`,
      elapsedSeconds: 60,
      sortOrder: index + 1,
    })),
  )
  return task
}

/** Puebla el payload derivado (primer render) antes de re-sincronizar. */
async function primePayload(taskId: string): Promise<void> {
  invalidateTaskSheetDerivedCache(taskId)
  await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
}

/** Entrega de plataforma (ART = UTC-3) que cubre [from, to] del día local. */
async function seedDelivery(personId: string, from: string, to: string, initiative: string): Promise<void> {
  const [h, m] = from.split(":").map(Number)
  const [h2, m2] = to.split(":").map(Number)
  await upsertInitiative({ schemaId: "s-tiktok", name: initiative })
  await upsertDelivery({
    eventId: 1,
    schemaId: "s-tiktok",
    taskId: "t1",
    rpcUsername: personId,
    rpcFullName: personId,
    // submitted_at en UTC: fin del tramo local + 3h.
    submittedAt: new Date(Date.UTC(2026, 7, 25, h2 + 3, m2)).toISOString(),
    durationSeconds: (h2 * 60 + m2 - (h * 60 + m)) * 60,
  })
}

/** Stat "done" persistido de (tarea, miembro, día). */
async function doneStat(taskId: string, memberId: string): Promise<{ totalGapSeconds: number; gapCount: number }> {
  const stats = (await listStatsByDates(taskId, [DAY])).filter(
    (stat) => stat.memberId === memberId && stat.result === "done",
  )
  assert.equal(stats.length, 1, `debe haber un solo stat done · ${JSON.stringify(stats)}`)
  return { totalGapSeconds: stats[0].totalGapSeconds ?? 0, gapCount: stats[0].gapCount ?? 0 }
}

type StoredGap = { from: string; to: string; seconds: number; coveredBy?: string[] }

async function storedGapDetails(taskId: string): Promise<StoredGap[]> {
  const rows = await query<{ payload: string }>("SELECT payload FROM task_sheet_derived WHERE task_id = ?", [taskId])
  const payload = rows[0] ? parseSheetDerivedPayload(rows[0].payload) : null
  assert.ok(payload, "el writer debe haber persistido el payload derivado")
  return payload.gapDetails.filter((entry) => entry.date === DAY).flatMap((entry) => entry.gaps) as StoredGap[]
}

/**
 * Jornada de un solo hueco (09:00–09:05 / 10:00–10:05): 55' (3300s) entre las
 * dos filas, fuera de las ventanas del permitido flexible.
 */
const SINGLE_GAP_SPANS: Array<[string, string]> = [
  ["09:00", "09:05"],
  ["10:00", "10:05"],
]

describe("writer de planilla — cobertura externa del hueco", () => {
  it("sin cobertura: el hueco entra al stat y al detalle (línea base)", async () => {
    await seedUser("user-sup", "sup")
    const memberId = await seedMember("user-sup", "Ana Perez")
    const task = await seedTask("user-sup", "Planilla Base", memberId, SINGLE_GAP_SPANS)
    await primePayload(task.id)
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })

    assert.deepEqual(await doneStat(task.id, memberId), { totalGapSeconds: 3300, gapCount: 1 })
    assert.deepEqual(await storedGapDetails(task.id), [
      { from: `${DAY} 09:05:00`, to: `${DAY} 10:00:00`, seconds: 3300 },
    ])
  })

  it("hueco cubierto por OTRA tarea de planilla: fuera del stat y marcado en el detalle", async () => {
    await seedUser("user-sup", "sup")
    const memberId = await seedMember("user-sup", "Ana Perez")
    const task = await seedTask("user-sup", "Planilla Base", memberId, SINGLE_GAP_SPANS)
    await primePayload(task.id)
    // Tramo 09:20→09:40 dentro del hueco 09:05→10:00 (solape de interiores).
    await seedTask("user-sup", "Planilla Otra", memberId, [["09:20", "09:40"]])
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })

    assert.deepEqual(await doneStat(task.id, memberId), { totalGapSeconds: 0, gapCount: 0 })
    const details = await storedGapDetails(task.id)
    assert.equal(details.length, 1, "el tramo cubierto sigue LISTADO (para rotularlo)")
    assert.deepEqual(details[0], {
      from: `${DAY} 09:05:00`,
      to: `${DAY} 10:00:00`,
      seconds: 3300,
      coveredBy: ["Planilla Otra"],
    })
  })

  it("hueco cubierto por plataforma (Supabase): mismo criterio, nombre de la iniciativa", async () => {
    await seedUser("user-sup", "sup")
    const memberId = await seedMember("user-sup", "Ana Perez")
    const task = await seedTask("user-sup", "Planilla Base", memberId, SINGLE_GAP_SPANS)
    await primePayload(task.id)
    // El alta del miembro ya vincula la persona global (people.id = username RPC).
    const [member] = await query<{ person_id: string }>("SELECT person_id FROM members WHERE id = ?", [memberId])
    assert.equal(member.person_id, "ana.perez")
    await seedDelivery("ana.perez", "09:20", "09:40", "TikTok Mexico")
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })

    assert.deepEqual(await doneStat(task.id, memberId), { totalGapSeconds: 0, gapCount: 0 })
    assert.deepEqual((await storedGapDetails(task.id))[0]?.coveredBy, ["TikTok Mexico"])
  })

  it("IDLE-SPAN de plataforma no cubre: un bloque sin heartbeats que se come el almuerzo es inactividad", async () => {
    await seedUser("user-sup", "sup")
    const memberId = await seedMember("user-sup", "Ana Perez")
    const task = await seedTask("user-sup", "Planilla Base", memberId, SINGLE_GAP_SPANS)
    await primePayload(task.id)
    // Un solo bloque 08:55→14:30 (5h35 sin heartbeats): cubre el almuerzo
    // (12:55-14:05) ⇒ `isIdleSpan` ⇒ el overview NO lo usa como trabajo, así que
    // el writer tampoco (si no, el front mostraría el bache y el stat diría 0).
    await seedDelivery("ana.perez", "08:55", "14:30", "Search New Selection Legacy")
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })

    assert.deepEqual(await doneStat(task.id, memberId), { totalGapSeconds: 3300, gapCount: 1 })
    assert.equal((await storedGapDetails(task.id))[0]?.coveredBy, undefined)
  })

  it("bloque largo de plataforma que NO se come el almuerzo sí cubre (no es idle)", async () => {
    await seedUser("user-sup", "sup")
    const memberId = await seedMember("user-sup", "Ana Perez")
    const task = await seedTask("user-sup", "Planilla Base", memberId, SINGLE_GAP_SPANS)
    await primePayload(task.id)
    // 08:55→12:30 (3h35): termina antes del almuerzo ⇒ trabajo real que cubre.
    await seedDelivery("ana.perez", "08:55", "12:30", "Search New Selection Legacy")
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })

    assert.deepEqual(await doneStat(task.id, memberId), { totalGapSeconds: 0, gapCount: 0 })
    assert.deepEqual((await storedGapDetails(task.id))[0]?.coveredBy, ["Search New Selection Legacy"])
  })

  it("cubierto por planilla Y plataforma a la vez: nombres deduplicados, en orden", async () => {
    await seedUser("user-sup", "sup")
    const memberId = await seedMember("user-sup", "Ana Perez")
    const task = await seedTask("user-sup", "Planilla Base", memberId, SINGLE_GAP_SPANS)
    await primePayload(task.id)
    await seedTask("user-sup", "Planilla Otra", memberId, [["09:20", "09:40"]])
    await seedDelivery("ana.perez", "09:45", "09:55", "TikTok Mexico")
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })

    assert.deepEqual((await storedGapDetails(task.id))[0]?.coveredBy, ["Planilla Otra", "TikTok Mexico"])
  })

  it("el borde no cubre: un tramo que solo TOPA el hueco no lo descarta", async () => {
    await seedUser("user-sup", "sup")
    const memberId = await seedMember("user-sup", "Ana Perez")
    const task = await seedTask("user-sup", "Planilla Base", memberId, SINGLE_GAP_SPANS)
    await primePayload(task.id)
    // 10:00→10:05 arranca justo cuando termina el hueco (borde, sin interiores).
    await seedTask("user-sup", "Planilla Otra", memberId, [["10:00", "10:05"]])
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })

    assert.deepEqual(await doneStat(task.id, memberId), { totalGapSeconds: 3300, gapCount: 1 })
    assert.equal((await storedGapDetails(task.id))[0]?.coveredBy, undefined)
  })

  it("la vista sirve el mismo derivado que el stat persistido, con coveredBy", async () => {
    await seedUser("user-sup", "sup")
    const memberId = await seedMember("user-sup", "Ana Perez")
    const task = await seedTask("user-sup", "Planilla Base", memberId, SINGLE_GAP_SPANS)
    await primePayload(task.id)
    await seedTask("user-sup", "Planilla Otra", memberId, [["09:20", "09:40"]])
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })

    invalidateTaskSheetDerivedCache(task.id)
    const view = await getTaskSheetView(viewer, task.id, undefined, { unscoped: true })
    const gaps = view.gaps.get(memberId)?.get(DAY)
    // El stat sigue existiendo (la jornada tiene cobertura) pero sin baches: el
    // writer omite los campos en 0, así que se leen con `?? 0`.
    assert.equal(gaps?.totalGapSeconds ?? 0, 0)
    assert.equal(gaps?.gapCount ?? 0, 0)
    assert.deepEqual((view.gapDetails.get(memberId)?.get(DAY) ?? [])[0]?.coveredBy, ["Planilla Otra"])
  })

  it("hacia adelante: una fecha NO afectada conserva la matemática que ya tenía", async () => {
    await seedUser("user-sup", "sup")
    const memberId = await seedMember("user-sup", "Ana Perez")
    const task = await seedTask("user-sup", "Planilla Base", memberId, SINGLE_GAP_SPANS)
    await primePayload(task.id)
    // Primero se persiste el día completo SIN cobertura.
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })
    assert.deepEqual(await doneStat(task.id, memberId), { totalGapSeconds: 3300, gapCount: 1 })

    // Aparece la cobertura y se re-sincroniza SOLO otra fecha: el stat del día
    // histórico no se reescribe (se corrige hacia adelante, no se rescata pasado).
    await seedTask("user-sup", "Planilla Otra", memberId, [["09:20", "09:40"]])
    await recomputeTaskSheetDates(task, [NEXT_DAY], { syncStamp: "2026-09-16T11:00:00.000Z" })
    assert.deepEqual(await doneStat(task.id, memberId), { totalGapSeconds: 3300, gapCount: 1 })
  })

  it("un tramo cubierto NO consume el permitido flexible (cubre → flex, en ese orden)", async () => {
    await seedUser("user-sup", "sup")
    const memberId = await seedMember("user-sup", "Ana Perez")
    // Huecos: 11:00→11:20 (1200s, solapa la ventana 11:00-13:00) y
    // 11:25→14:00 (9300s crudos; el almuerzo 12:55-14:00 no cuenta → 5400s) y
    // 14:05→14:30 (1500s, fuera de las ventanas).
    const task = await seedTask("user-sup", "Planilla Ventana", memberId, [
      ["10:55", "11:00"],
      ["11:20", "11:25"],
      ["14:00", "14:05"],
      ["14:30", "14:35"],
    ])
    await primePayload(task.id)
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })
    // Piso (sin cobertura): 1200 + 5400 + 1500 = 8100, menos los 900 del
    // permitido flexible que consume el primer hueco elegible de la ventana.
    assert.deepEqual(await doneStat(task.id, memberId), { totalGapSeconds: 7200, gapCount: 3 })

    // Cobertura sobre los DOS huecos de la ventana: 11:10→11:15 y 12:00→13:00.
    await seedTask("user-sup", "Planilla Otra", memberId, [
      ["11:10", "11:15"],
      ["12:00", "13:00"],
    ])
    await recomputeTaskSheetDates(task, [DAY], { syncStamp: SYNC_STAMP })

    // Solo sobrevive el hueco de la tarde, y el permitido flexible NO se gastó
    // en los tramos cubiertos (si se gastara, esto daría 1500 − 900 = 600).
    assert.deepEqual(await doneStat(task.id, memberId), { totalGapSeconds: 1500, gapCount: 1 })
    const covered = (await storedGapDetails(task.id)).filter((gap) => gap.coveredBy)
    assert.equal(covered.length, 2)
    assert.deepEqual(
      covered.map((gap) => gap.coveredBy),
      [["Planilla Otra"], ["Planilla Otra"]],
    )
  })
})
