/**
 * Justificación de baches (spec V1 2026-09-10).
 *
 * Cubre: repo (create/void/list/history, link inválido rechazado, void
 * idempotente), permiso autoritativo (autor ajeno rechazado, PM
 * read-only en escritura), anclaje ventana ↔ justificación en el diálogo
 * (misma tupla task/member/fecha/desde/hasta) y split
 * justified/unjustified del dashboard (la anulada no resta).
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
  gapJustificationKey,
  getActiveForRange,
  listHistoryGrouped,
  listVoidedForTaskMember,
  voidJustificationById,
} from "@/lib/db/repos/gap-justifications"
import { normalizeGapHM } from "@/lib/domain/gap-justification-keys"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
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

async function seedMember(id: string, userId: string, personId: string | null, name: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
    args: [id, userId, personId, name],
  })
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

async function seedTask(id: string, title: string, createdBy: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO tasks (id, created_by, title, description, priority, status, due_date, completed_at, sheet_url, last_synced_at, last_sync_error, gap_threshold_seconds, created_at) VALUES (?, ?, ?, NULL, 'medium', 'queued', NULL, NULL, NULL, NULL, NULL, 120, ?)",
    args: [id, createdBy, title, new Date().toISOString()],
  })
}

async function seedDailyStat(taskId: string, memberId: string, date: string, gapSeconds: number): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, min_elapsed_seconds, max_elapsed_seconds, rows_with_elapsed, total_gap_seconds, max_gap_seconds, gap_count, coverage_start, coverage_end) VALUES (?, ?, ?, 'done', 2, NULL, NULL, NULL, 0, ?, 0, 0, NULL, NULL)",
    args: [taskId, memberId, date, gapSeconds],
  })
}

const JUST = {
  taskId: "task-a",
  memberId: "member-juan",
  gapDate: "2026-09-08",
  windowFrom: "10:14",
  windowTo: "10:30",
  minutes: 16,
  motive: "1:1 con gerencia no agendado",
}
const AUTHOR = "user-sup"

// ---------------------------------------------------------------------------
// Repo
// ---------------------------------------------------------------------------

describe("gap-justifications repo", () => {
  it("create guarda activa con motivo y link; getActiveForRange la devuelve", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    const created = await createJustification({ ...JUST, authorUserId: AUTHOR, link: "https://docs.test/minuta" })

    assert.equal(created.status, "active")
    assert.equal(created.motive, JUST.motive)
    assert.equal(created.link, "https://docs.test/minuta")
    assert.equal(created.voidedAt, null)

    const active = await getActiveForRange("2026-09-01", "2026-09-30")
    assert.equal(active.length, 1)
    assert.equal(active[0].id, created.id)
  })

  it("link con otro protocolo se rechaza en español", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await assert.rejects(
      () => createJustification({ ...JUST, authorUserId: AUTHOR, link: "ftp://archivos.test/x" }),
      /http/,
    )
    assert.equal((await getActiveForRange("2026-09-01", "2026-09-30")).length, 0)
  })

  it("motivo vacío se rechaza", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await assert.rejects(() => createJustification({ ...JUST, authorUserId: AUTHOR, motive: "   " }), /motivo/i)
  })

  it("void marca anulada; segundo void es idempotente (sin error ni escritura)", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    const created = await createJustification({ ...JUST, authorUserId: AUTHOR })

    const voided = await voidJustificationById(created.id, "user-sup")
    assert.equal(voided.status, "voided")
    assert.ok(voided.voidedAt)

    const again = await voidJustificationById(created.id, "user-sup")
    assert.equal(again.status, "voided")

    // La anulada ya no resta: no figura en activas.
    assert.equal((await getActiveForRange("2026-09-01", "2026-09-30")).length, 0)
  })

  it("void de autor ajeno se rechaza; id inexistente también", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedUser("user-otro", "otro", "supervisor", "M6")
    const created = await createJustification({ ...JUST, authorUserId: AUTHOR })

    await assert.rejects(() => voidJustificationById(created.id, "user-otro"), /autor/i)
    await assert.rejects(() => voidJustificationById("no-existe", "user-sup"), /no existe/i)
  })

  it("listHistoryGrouped agrupa supervisor → usuario e incluye anuladas marcadas", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-juan", "user-sup", "juan.perez", "Juan Perez")
    await seedTask("task-a", "Tarea A", "user-sup")
    const created = await createJustification({ ...JUST, authorUserId: AUTHOR })
    await voidJustificationById(created.id, "user-sup")

    const groups = await listHistoryGrouped("2026-09-01", "2026-09-30")
    assert.equal(groups.length, 1)
    assert.equal(groups[0].supervisorName, "sup")
    assert.equal(groups[0].users.length, 1)
    assert.equal(groups[0].users[0].memberName, "Juan Perez")
    const entry = groups[0].users[0].justifications[0]
    assert.equal(entry.status, "voided")
    assert.equal(entry.taskTitle, "Tarea A")
    assert.equal(entry.motive, JUST.motive)
    assert.equal(entry.celula, "M6")
  })
})

// ---------------------------------------------------------------------------
// Permiso autoritativo (core)
// ---------------------------------------------------------------------------

describe("gap-justifications permiso", () => {
  it("la PM es read-only: crear y anular se rechazan sin efecto en BD", async () => {
    await seedUser("user-pm", "pm", "pm", null)
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedMember("member-juan", "user-sup", null, "Juan Perez")

    const createResult = await createGapJustificationCore("user-pm", JUST)
    assert.equal(createResult.ok, false)

    const created = await createJustification({ ...JUST, authorUserId: AUTHOR })
    const voidResult = await voidGapJustificationCore("user-pm", created.id)
    assert.equal(voidResult.ok, false)
    // Sin efecto: sigue activa.
    assert.equal((await getActiveForRange("2026-09-01", "2026-09-30")).length, 1)
  })

  it("supervisor de otra célula se rechaza; el dueño crea y solo el autor anula", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedUser("user-m9", "otro", "supervisor", "M9")
    await seedMember("member-juan", "user-sup", null, "Juan Perez")

    const foreign = await createGapJustificationCore("user-m9", JUST)
    assert.equal(foreign.ok, false)

    const own = await createGapJustificationCore("user-sup", JUST)
    assert.equal(own.ok, true)

    if (own.ok) {
      // Mismo dueño de célula pero NO autor → rechazado.
      await seedUser("user-m6b", "colega", "supervisor", "M6")
      const voidForeign = await voidGapJustificationCore("user-m6b", own.data.id)
      assert.equal(voidForeign.ok, false)

      const voidOwn = await voidGapJustificationCore("user-sup", own.data.id)
      assert.equal(voidOwn.ok, true)
    }
  })
})

// ---------------------------------------------------------------------------
// Join: diálogo + split del dashboard
// ---------------------------------------------------------------------------

describe("gap-justifications join coverage", () => {
  it("la ventana justificada trae motivo y canVoid del autor; sin sesión es lectura", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    const member = await insertMember("user-sup", {
      name: "Ivan Gomez",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-sup", { title: "1688" })
    const date = "2026-09-08"
    await insertSheetRows(task.id, [
      { memberId: member.id, date, result: "done", timestampStart: `${date} 10:00:00`, timestampEnd: `${date} 10:14:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId: member.id, date, result: "done", timestampStart: `${date} 10:30:00`, timestampEnd: `${date} 10:40:00`, elapsedSeconds: 60, sortOrder: 2 },
    ])
    await createJustification({
      taskId: task.id,
      memberId: member.id,
      gapDate: date,
      windowFrom: "10:14",
      windowTo: "10:30",
      minutes: 16,
      motive: "Planilla fuera del tracker",
      authorUserId: "user-sup",
    })

    const asAuthor = await getBacheWindowsCore(task.id, member.id, date, date, {
      userId: "user-sup",
      role: "supervisor",
    })
    assert.equal(asAuthor.ok, true)
    if (!asAuthor.ok) return
    // Re-anclado 2026-09-30 (baches-overtime-in-tarea): la fila 10:00→10:14
    // (840 s netos, M = 120 default) tiene remanente 720 ≥ 600 → es un bache
    // INTRA y el modal ahora lo lista junto al hueco INTER justificado.
    assert.equal(asAuthor.data.windows.length, 2, "intra (remanente de la fila) + inter (hueco)")
    const window = asAuthor.data.windows.find((w) => w.from === "10:14" && w.to === "10:30")
    assert.ok(window, "la ventana del hueco inter justificado")
    assert.equal(window.justification?.motive, "Planilla fuera del tracker")
    assert.equal(window.canVoid, true)
    assert.equal(window.canJustify, false)
    assert.ok(
      asAuthor.data.windows.some((w) => w.from === "10:00" && w.to === "10:14" && w.kind === "self"),
      "la ventana intra del remanente viaja con kind self",
    )

    // Sin sesión (PM sin justificar): ve el motivo, sin acciones.
    const asReader = await getBacheWindowsCore(task.id, member.id, date, date, null)
    assert.equal(asReader.ok, true)
    if (!asReader.ok) return
    const readerWindow = asReader.data.windows.find((w) => w.from === "10:14" && w.to === "10:30")
    assert.ok(readerWindow)
    assert.equal(readerWindow.justification?.motive, "Planilla fuera del tracker")
    assert.equal(readerWindow.canVoid, false)
    assert.equal(readerWindow.canJustify, false)
  })

  it("el dashboard resta lo justificado del split; la anulada no resta", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-juan", "user-sup", "juan.perez", "Juan Perez")
    await seedTask("task-a", "Tarea A", "user-sup")
    await seedDailyStat("task-a", "member-juan", "2026-09-08", 2400)
    // Filas reales del hueco 09:50→10:30 (40 min): la capa canónica recalcula
    // en vivo desde `task_sheet_rows`, y la justificación ancla por ventana.
    // Filas ≤ M (120 s) para que el modelo overtime no sume intra.
    await insertSheetRows("task-a", [
      { memberId: "member-juan", date: "2026-09-08", result: "done", timestampStart: "2026-09-08 09:48:00", timestampEnd: "2026-09-08 09:50:00", elapsedSeconds: 120, sortOrder: 1 },
      { memberId: "member-juan", date: "2026-09-08", result: "done", timestampStart: "2026-09-08 10:30:00", timestampEnd: "2026-09-08 10:32:00", elapsedSeconds: 120, sortOrder: 2 },
    ])
    const created = await createJustification({ ...JUST, windowFrom: "09:50", windowTo: "10:30", authorUserId: AUTHOR })

    const justified = await getPmDashboard({ desde: "2026-09-08", hasta: "2026-09-08", celula: null })
    const row = justified.topBaches.find((b) => b.taskId === "task-a")
    assert.ok(row)
    // Totales crudos intactos; el split resta lo justificado.
    assert.equal(row?.minutes, 40)
    assert.equal(row?.justifiedMinutes, 16)
    assert.equal(row?.unjustifiedMinutes, 24)
    const insight = justified.gapInsights.find((g) => g.taskId === "task-a")
    assert.equal(insight?.leaders[0]?.justifiedMinutes, 16)
    assert.equal(insight?.leaders[0]?.unjustifiedMinutes, 24)

    await voidJustificationById(created.id, "user-sup")
    const reverted = await getPmDashboard({ desde: "2026-09-08", hasta: "2026-09-08", celula: null })
    const rowAfter = reverted.topBaches.find((b) => b.taskId === "task-a")
    assert.equal(rowAfter?.justifiedMinutes, 0)
    assert.equal(rowAfter?.unjustifiedMinutes, 40)
  })
})

// ---------------------------------------------------------------------------
// Anuladas en el diálogo (misma ventana, sin mezclarse)
// ---------------------------------------------------------------------------

describe("gap-justifications voided en el diálogo (sheets)", () => {
  async function seedWindow(): Promise<{ taskId: string; memberId: string; date: string }> {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    const member = await insertMember("user-sup", {
      name: "Ivan Gomez",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-sup", { title: "1688" })
    const date = "2026-09-08"
    await insertSheetRows(task.id, [
      { memberId: member.id, date, result: "done", timestampStart: `${date} 10:00:00`, timestampEnd: `${date} 10:14:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId: member.id, date, result: "done", timestampStart: `${date} 10:30:00`, timestampEnd: `${date} 10:40:00`, elapsedSeconds: 60, sortOrder: 2 },
    ])
    return { taskId: task.id, memberId: member.id, date }
  }

  it("la carga de ventanas trae las anuladas de esa ventana (y no las de otra)", async () => {
    const { taskId, memberId, date } = await seedWindow()
    const target = await createJustification({
      taskId,
      memberId,
      gapDate: date,
      windowFrom: "10:14",
      windowTo: "10:30",
      minutes: 16,
      motive: "Vieja",
      link: "https://docs.test/vieja",
      authorUserId: "user-sup",
    })
    await voidJustificationById(target.id, "user-sup")
    // Anulada de OTRA ventana del mismo (task, member): no debe anclarse a esta.
    const other = await createJustification({
      taskId,
      memberId,
      gapDate: date,
      windowFrom: "11:00",
      windowTo: "11:20",
      minutes: 20,
      motive: "Otra ventana",
      authorUserId: "user-sup",
    })
    await voidJustificationById(other.id, "user-sup")

    // Repo: mismo alcance task/member + rango, solo anuladas.
    const repoVoided = await listVoidedForTaskMember(taskId, memberId, date, date)
    assert.equal(repoVoided.length, 2)

    const result = await getBacheWindowsCore(taskId, memberId, date, date, {
      userId: "user-sup",
      role: "supervisor",
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    // Re-anclado 2026-09-30 (baches-overtime-in-tarea): mismo fixture que el
    // test anterior — el modal ahora lista TAMBIÉN la ventana intra de la fila
    // 10:00→10:14 (remanente 720 ≥ 600). Las anuladas de la ventana inter no se
    // mezclan con ella.
    assert.equal(result.data.windows.length, 2)
    const window = result.data.windows.find((w) => w.from === "10:14" && w.to === "10:30")
    assert.ok(window, "la ventana del hueco inter")
    assert.equal(window.justification, null)
    assert.equal(window.voidedJustifications.length, 1)
    assert.equal(window.voidedJustifications[0].id, target.id)
    assert.equal(window.voidedJustifications[0].motive, "Vieja")
    assert.equal(window.voidedJustifications[0].link, "https://docs.test/vieja")
    assert.equal(window.voidedJustifications[0].authorName, "sup")
    assert.ok(window.voidedJustifications[0].voidedAt)
    // Sin activa, el dueño puede re-justificar; no hay nada que anular.
    assert.equal(window.canJustify, true)
    assert.equal(window.canVoid, false)
    const intraWindow = result.data.windows.find((w) => w.from === "10:00" && w.to === "10:14")
    assert.ok(intraWindow, "la ventana intra del remanente")
    assert.equal(intraWindow.voidedJustifications.length, 0, "las anuladas de otra ventana no se anclan acá")
    // Totales: 16′ (inter) + 12′ (intra, 720 s) = 28′.
    assert.equal(result.data.totalMinutes, 28)
  })

  it("una ventana con activa + anuladas viejas muestra ambas sin mezclarse", async () => {
    const { taskId, memberId, date } = await seedWindow()
    const old = await createJustification({
      taskId,
      memberId,
      gapDate: date,
      windowFrom: "10:14",
      windowTo: "10:30",
      minutes: 16,
      motive: "Vieja",
      authorUserId: "user-sup",
    })
    await voidJustificationById(old.id, "user-sup")
    const current = await createJustification({
      taskId,
      memberId,
      gapDate: date,
      windowFrom: "10:14",
      windowTo: "10:30",
      minutes: 16,
      motive: "Actual",
      authorUserId: "user-sup",
    })

    const result = await getBacheWindowsCore(taskId, memberId, date, date, {
      userId: "user-sup",
      role: "supervisor",
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    const window = result.data.windows[0]
    assert.equal(window.justification?.id, current.id)
    assert.equal(window.justification?.motive, "Actual")
    assert.equal(window.voidedJustifications.length, 1)
    assert.equal(window.voidedJustifications[0].id, old.id)
    assert.equal(window.voidedJustifications[0].motive, "Vieja")
    assert.equal(window.canJustify, false)
    assert.equal(window.canVoid, true)

    // La PM también ve ambas (trazo informativo, sin acciones).
    const asReader = await getBacheWindowsCore(taskId, memberId, date, date, null)
    assert.equal(asReader.ok, true)
    if (!asReader.ok) return
    assert.equal(asReader.data.windows[0].justification?.motive, "Actual")
    assert.equal(asReader.data.windows[0].voidedJustifications.length, 1)
    assert.equal(asReader.data.windows[0].voidedJustifications[0].motive, "Vieja")
    assert.equal(asReader.data.windows[0].canJustify, false)
    assert.equal(asReader.data.windows[0].canVoid, false)
  })

  it("la normalización de keys se reusa (ISO vs HH:MM)", async () => {
    assert.equal(normalizeGapHM("2026-09-08 10:14:00"), "10:14")
    assert.equal(normalizeGapHM("2026-09-08T10:14:00.000Z"), "10:14")
    const viaISO = gapJustificationKey(
      "task-a",
      "member-juan",
      "2026-09-08",
      normalizeGapHM("2026-09-08 10:14:00"),
      normalizeGapHM("2026-09-08 10:30:00"),
    )
    const viaHM = gapJustificationKey("task-a", "member-juan", "2026-09-08", "10:14", "10:30")
    assert.equal(viaISO, viaHM)
  })
})
