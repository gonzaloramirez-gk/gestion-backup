/**
 * Sheet signal detectors — spec auto-notifications (Fase 1).
 *
 * Cubre: computeSheetGaps (umbral FIJO 600s = 10 min, gracia de almuerzo),
 * computeIntraTaskGaps (remanente `net − M` ≥ 10 min), watermark estable entre
 * syncs (dedupe), routing por célula (owner supervisor + PM, fallback
 * member.userId), los DOS canales (in-app 10 min / Slack 20 min, inter e
 * intra) y detectSyncError (solo transición ok→error).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { computeIntraTaskGaps, computeSheetGaps, detectSheetGaps, detectSyncError } from "@/lib/services/task-sheets"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, listAllSheetRows } from "@/lib/db/repos/task-sheets"
import type { TaskSheetRow } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"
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

function row(memberId: string, date: string, start: string, end: string, sortOrder: number): TaskSheetRow {
  return {
    id: sortOrder,
    taskId: "task-x",
    memberId,
    date,
    result: "done",
    timestampStart: start,
    timestampEnd: end,
    elapsedSeconds: 60,
    sortOrder,
  }
}

async function countNotifications(): Promise<number> {
  const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })
  return Number((rows.rows[0] as unknown as { n: number }).n)
}

describe("computeIntraTaskGaps — remanente (net − M) de UNA fila ≥ 10 min", () => {
  const date = "2026-08-10"

  it("tarea de 40 min → señal con el REMANENTE (net − M = 2400 − 180)", () => {
    const signals = computeIntraTaskGaps([
      row("m1", date, "2026-08-10 10:00:00", "2026-08-10 10:40:00", 1),
    ])
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 40 * 60 - 180, "bache = net − M (el remanente)")
    assert.equal(signals[0].from, "2026-08-10 10:00:00")
    assert.equal(signals[0].to, "2026-08-10 10:40:00")
    assert.equal(signals[0].kind, "intra")
  })

  it("tarea de 12 min (remanente 540 < 600 = CORTITO) → sin señal", () => {
    // Re-anclado 2026-09-30: el umbral de alerta intra es ahora el MISMO que el
    // del inter (NOTIFICATION_GAP_THRESHOLD_SECONDS = 600) y coincide con el
    // piso de bache del modelo, así que la única rama sin señal es el CORTITO.
    // Aritmética (M = 180 default): net 12 min = 720 s → remanente 720 − 180 =
    // 540 < 600 → cortito (va a los buckets de exceso, nunca alerta).
    const signals = computeIntraTaskGaps([
      row("m1", date, "2026-08-10 10:00:00", "2026-08-10 10:12:00", 1),
    ])
    assert.equal(signals.length, 0, "cortito: NO es bache del modelo (540 < 600) → no alerta")
  })

  it("tarea larga que pisa el almuerzo → remanente del tramo efectivo", () => {
    // 12:30 → 13:30 = 60 min brutos; la gracia de almuerzo (12:55–14:05) se
    // lleva 35 → 25 min efectivos; remanente = 1500 − 180 = 1320 s.
    const signals = computeIntraTaskGaps([
      row("m1", date, "2026-08-10 12:30:00", "2026-08-10 13:30:00", 1),
    ])
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 25 * 60 - 180)
  })

  it("cobertura cross-fuente dentro de la ventana → cambio de iniciativa, no bache", () => {
    const signals = computeIntraTaskGaps(
      [row("m1", date, "2026-08-10 10:00:00", "2026-08-10 10:40:00", 1)],
      new Map(),
      new Map([["m1|2026-08-10", [{ startSec: 10 * 3600, endSec: 10 * 3600 + 40 * 60 }]]]),
    )
    assert.equal(signals.length, 0)
  })

  it("filas sin timestamps completos → ignoradas", () => {
    const signals = computeIntraTaskGaps([
      { ...row("m1", date, "2026-08-10 10:00:00", "2026-08-10 10:40:00", 1), timestampEnd: null },
    ])
    assert.equal(signals.length, 0)
  })

  it("mismo lote con distintos FINES = filas distintas → una señal por fila (modelo 2026-09-30)", () => {
    // El modelo dedupea por span EXACTO (product-aware): mismo inicio y
    // distinto fin son filas distintas del lote, cada una con su remanente.
    const signals = computeIntraTaskGaps([
      row("m1", date, "2026-08-10 10:01:00", "2026-08-10 10:20:00", 1),
      row("m1", date, "2026-08-10 10:01:00", "2026-08-10 10:21:00", 2),
      row("m1", date, "2026-08-10 10:01:00", "2026-08-10 10:23:00", 3),
    ])
    assert.equal(signals.length, 3)
    assert.deepEqual(
      signals.map((s) => s.seconds),
      [19 * 60 - 180, 20 * 60 - 180, 22 * 60 - 180],
    )
  })

  it("dos pausas separadas (sin solape) → dos señales", () => {
    const signals = computeIntraTaskGaps([
      row("m1", date, "2026-08-10 10:00:00", "2026-08-10 10:20:00", 1),
      row("m1", date, "2026-08-10 10:40:00", "2026-08-10 11:10:00", 2),
    ])
    assert.equal(signals.length, 2)
  })
})

describe("computeSheetGaps — umbral FIJO y gracia de almuerzo", () => {
  const date = "2026-08-10"

  it("gap de 40 min (>600s) → señal", () => {
    const signals = computeSheetGaps([
      row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
      row("m1", date, "2026-08-10 09:45:00", "2026-08-10 09:50:00", 2),
    ])
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 40 * 60)
    assert.equal(signals[0].from, "2026-08-10 09:05:00")
    assert.equal(signals[0].to, "2026-08-10 09:45:00")
    assert.equal(signals[0].kind, "inter")
  })

  it("gap de 9 min (<600s) → sin señal", () => {
    // Re-anclado 2026-09-30: el umbral in-app bajó de 15 min a 10 min, así que
    // el borde silencioso es 600 s. Aritmética: 09:05 → 09:14 = 540 s < 600.
    const signals = computeSheetGaps([
      row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
      row("m1", date, "2026-08-10 09:14:00", "2026-08-10 09:19:00", 2),
    ])
    assert.equal(signals.length, 0)
  })

  it("gap de 10 min (== 600s) → señal (borde exacto del nuevo umbral)", () => {
    const signals = computeSheetGaps([
      row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
      row("m1", date, "2026-08-10 09:15:00", "2026-08-10 09:20:00", 2),
    ])
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 10 * 60)
  })

  it("gap dentro de la gracia de almuerzo (12:55–14:05) → sin señal", () => {
    const signals = computeSheetGaps([
      row("m1", date, "2026-08-10 12:50:00", "2026-08-10 12:55:00", 1),
      row("m1", date, "2026-08-10 14:05:00", "2026-08-10 14:10:00", 2),
    ])
    assert.equal(signals.length, 0)
  })

  it("filas sin timestamps no generan señales (robusto)", () => {
    const signals = computeSheetGaps([
      { ...row("m1", date, "", "", 1), timestampStart: null, timestampEnd: null },
      { ...row("m1", date, "", "", 2), timestampStart: null, timestampEnd: null },
    ])
    assert.equal(signals.length, 0)
  })

  it("reunión dentro del gap reduce el tiempo muerto (ya no es señal)", () => {
    // Gap bruto 09:05→09:45 (40 min = 2400 s). Reunión 09:10–09:42 (32 min =
    // 1920 s) → efectivo 2400 − 1920 = 480 s = 8 min < 600 (10 min, el nuevo
    // umbral in-app) → sin señal. Re-anclado 2026-09-30: con el umbral viejo de
    // 900 s la reunión de 30 min ya alcanzaba; con el de 600 s hace falta que
    // el efectivo quede por debajo del piso de bache del modelo.
    const busy = new Map([[`m1|${date}`, [{ startSec: 9 * 3600 + 10 * 60, endSec: 9 * 3600 + 42 * 60 }]]])
    const signals = computeSheetGaps(
      [
        row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
        row("m1", date, "2026-08-10 09:45:00", "2026-08-10 09:50:00", 2),
      ],
      busy,
    )
    assert.equal(signals.length, 0)
  })

  it("reunión que cubre TODO el gap → gap 0", () => {
    const busy = new Map([[`m1|${date}`, [{ startSec: 9 * 3600, endSec: 10 * 3600 }]]])
    const signals = computeSheetGaps(
      [
        row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
        row("m1", date, "2026-08-10 09:45:00", "2026-08-10 09:50:00", 2),
      ],
      busy,
    )
    assert.equal(signals.length, 0)
  })

  it("reunión fuera del gap no lo modifica (sigue siendo señal)", () => {
    // Reunión 11:00–11:30, lejos del gap 09:05–09:45 → efectivo sigue 40 min.
    const busy = new Map([[`m1|${date}`, [{ startSec: 11 * 3600, endSec: 11 * 3600 + 30 * 60 }]]])
    const signals = computeSheetGaps(
      [
        row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
        row("m1", date, "2026-08-10 09:45:00", "2026-08-10 09:50:00", 2),
      ],
      busy,
    )
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 40 * 60)
  })

  it("solapamiento parcial: reunión de 10 min en gap de 40 → efectivo 30 min", () => {
    const busy = new Map([[`m1|${date}`, [{ startSec: 9 * 3600 + 15 * 60, endSec: 9 * 3600 + 25 * 60 }]]])
    const signals = computeSheetGaps(
      [
        row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
        row("m1", date, "2026-08-10 09:45:00", "2026-08-10 09:50:00", 2),
      ],
      busy,
    )
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 30 * 60)
  })
})

describe("detectSheetGaps — routing por célula + watermark estable", () => {
  const today = todayISO()
  it("notifica al supervisor dueño de la célula + PM, con payload de gap", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: "https://docs.google.com/spreadsheets/d/x/edit" })
    await insertSheetRows(task.id, [
      { memberId: member.id, date: today, result: "done", timestampStart: "2026-08-10 09:00:00", timestampEnd: "2026-08-10 09:05:00", elapsedSeconds: 300, sortOrder: 1 },
      { memberId: member.id, date: today, result: "done", timestampStart: "2026-08-10 09:50:00", timestampEnd: "2026-08-10 09:55:00", elapsedSeconds: 300, sortOrder: 2 },
    ])

    await detectSheetGaps(task, await listAllSheetRows(task.id))

    const rows = (await db.execute({ sql: "SELECT * FROM notifications ORDER BY created_at ASC" })).rows as unknown as Array<{ recipient_user_id: string | null; recipient_role: string | null; metadata: string }>
    assert.equal(rows.length, 2)
    assert.equal(rows[0].recipient_user_id, "user-m6")
    assert.equal(rows[1].recipient_role, "pm")
    const metadata = JSON.parse(rows[0].metadata) as { taskTitle: string; memberName: string; seconds: number; celula: string | null }
    assert.equal(metadata.taskTitle, "T1")
    assert.equal(metadata.memberName, "Juan Perez")
    assert.equal(metadata.seconds, 45 * 60)
    assert.equal(metadata.celula, "M6")
  })

  it("watermark estable: un segundo sync (mismas rows) no re-notifica", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: "https://docs.google.com/spreadsheets/d/x/edit" })
    const rows = [
      { memberId: member.id, date: today, result: "done" as const, timestampStart: "2026-08-10 09:00:00", timestampEnd: "2026-08-10 09:05:00", elapsedSeconds: 300, sortOrder: 1 },
      { memberId: member.id, date: today, result: "done" as const, timestampStart: "2026-08-10 09:50:00", timestampEnd: "2026-08-10 09:55:00", elapsedSeconds: 300, sortOrder: 2 },
    ]
    await insertSheetRows(task.id, rows)

    const allRows = await listAllSheetRows(task.id)
    await detectSheetGaps(task, allRows)
    await detectSheetGaps(task, allRows)
    assert.equal(await countNotifications(), 2)
  })

  it("sin supervisor en la célula → fallback al owner del member", async () => {
    // Miembro sin celula asignada en users (celula null) → no hay supervisors
    // → fallback member.userId.
    await seedUser("user-owner", "owner", null)
    const member = await insertMember("user-owner", { name: "Maria", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-owner", { title: "T1", sheetUrl: "https://docs.google.com/spreadsheets/d/x/edit" })
    await insertSheetRows(task.id, [
      { memberId: member.id, date: today, result: "done", timestampStart: "2026-08-10 09:00:00", timestampEnd: "2026-08-10 09:05:00", elapsedSeconds: 300, sortOrder: 1 },
      { memberId: member.id, date: today, result: "done", timestampStart: "2026-08-10 09:50:00", timestampEnd: "2026-08-10 09:55:00", elapsedSeconds: 300, sortOrder: 2 },
    ])

    await detectSheetGaps(task, await listAllSheetRows(task.id))

    const rows = (await db.execute({ sql: "SELECT recipient_user_id, recipient_role FROM notifications ORDER BY created_at ASC" })).rows as unknown as Array<{ recipient_user_id: string | null; recipient_role: string | null }>
    assert.equal(rows[0].recipient_user_id, "user-owner")
    assert.equal(rows[1].recipient_role, "pm")
  })
})

// ---------------------------------------------------------------------------
// Canales y umbrales: in-app a los 10 min, Slack a los 15.
// Inter e intra usan los MISMOS umbrales; una ventana nunca notifica dos veces
// por el mismo canal (watermark in-app; Slack solo cuando el in-app creó fila).
// ---------------------------------------------------------------------------

type SlackCall = { url: string; body: string }

/** Stub global de fetch para Slack (lookup + post). Sin red real. */
function stubSlack(): SlackCall[] {
  const calls: SlackCall[] = []
  globalThis.fetch = (async (url: unknown, init?: unknown) => {
    const u = String(url)
    const body = String(((init ?? {}) as RequestInit).body ?? "")
    calls.push({ url: u, body })
    const payload = u.endsWith("/users.lookupByEmail") ? { ok: true, user: { id: "U-sup" } } : { ok: true }
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } })
  }) as typeof fetch
  return calls
}

function slackPosts(calls: readonly SlackCall[]): Array<{ channel: string; text: string }> {
  return calls
    .filter((c) => c.url.endsWith("/chat.postMessage"))
    .map((c) => JSON.parse(c.body) as { channel: string; text: string })
}

/** Emails resueltos con users.lookupByEmail (a quién se le intentó mandar DM). */
function slackLookups(calls: readonly SlackCall[]): string[] {
  return calls
    .filter((c) => c.url.endsWith("/users.lookupByEmail"))
    .map((c) => decodeURIComponent((c.body.split("email=")[1] ?? "").replace(/\+/g, " ")))
}

async function seedSupervisorWithSlack(id: string, username: string, celula: string, slackEmail: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, slack_email, created_at) VALUES (?, ?, 'hash', 'supervisor', ?, ?, ?)",
    args: [id, username, celula, slackEmail, new Date().toISOString()],
  })
}

describe("canales inter/intra: in-app 10 min, Slack 15 min", () => {
  const today = todayISO()

  async function seedRowTask(
    spans: Array<[string, string]>,
    toleranceSeconds?: number,
  ): Promise<{ taskId: string; task: Awaited<ReturnType<typeof insertTask>> }> {
    const task = await insertTask("user-m6", {
      title: "M6",
      sheetUrl: "https://docs.google.com/spreadsheets/d/x/edit",
      ...(toleranceSeconds !== undefined ? { maxGapToleranceSeconds: toleranceSeconds } : null),
    })
    const member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    await insertSheetRows(
      task.id,
      spans.map(([start, end], index) => ({
        memberId: member.id,
        date: today,
        result: "done",
        timestampStart: `${today} ${start}`,
        timestampEnd: `${today} ${end}`,
        elapsedSeconds: 300,
        sortOrder: index + 1,
      })),
    )
    return { taskId: task.id, task }
  }

  it("INTRA de 10 min exactos (remanente 600 con M=120): in-app, SIN Slack", async () => {
    await seedSupervisorWithSlack("user-m6", "m6", "M6", "sup@grupokelsoft.com")
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    // Una sola fila 10:00→10:12 = 720 s netos; M = 120 (insertTask default)
    // → remanente 720 − 120 = 600 = 10 min = borde EXACTO del umbral in-app y
    // por debajo del Slack (15 min = 900).
    const { taskId, task } = await seedRowTask([["10:00:00", "10:12:00"]], 120)
    const slack = stubSlack()

    await detectSheetGaps(task, await listAllSheetRows(taskId))

    assert.equal(await countNotifications(), 2, "in-app: supervisor + PM")
    const meta = JSON.parse(
      String((await db.execute("SELECT metadata FROM notifications WHERE recipient_user_id = 'user-m6'")).rows[0]!.metadata),
    ) as { seconds: number; kind: string }
    assert.equal(meta.seconds, 600, "el valor es el remanente net − M")
    assert.equal(meta.kind, "intra")
    assert.equal(slackPosts(slack).length, 0, "10 min no manda DM (el piso de Slack es 15)")
  })

  it("INTRA de 20 min (remanente 1200): in-app + UN DM, una sola vez por canal", async () => {
    await seedSupervisorWithSlack("user-m6", "m6", "M6", "sup@grupokelsoft.com")
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    // 10:00→10:22 = 1320 s netos; remanente 1320 − 120 = 1200 = 20 min → Slack.
    const { taskId, task } = await seedRowTask([["10:00:00", "10:22:00"]], 120)
    const slack = stubSlack()

    await detectSheetGaps(task, await listAllSheetRows(taskId))

    assert.equal(await countNotifications(), 2, "in-app una vez por audiencia")
    const posts = slackPosts(slack)
    assert.equal(posts.length, 1, "un DM (dedupe por slack user id)")
    assert.match(posts[0]!.text, /bache de 20 minutos en una misma tarea/, "copy intra con la duración del remanente")

    // Re-sync: el watermark in-app ya existe → NADA se re-materializa ni
    // re-manda (misma ventana, una vez por canal).
    await detectSheetGaps(task, await listAllSheetRows(taskId))
    assert.equal(await countNotifications(), 2, "sin doble fire in-app")
    assert.equal(slackPosts(slack).length, 1, "sin doble DM")
  })

  it("INTER de 25 min: in-app + UN DM con el copy 'entre tareas'", async () => {
    await seedSupervisorWithSlack("user-m6", "m6", "M6", "sup@grupokelsoft.com")
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    // 09:00→09:05 y 09:30→09:35 → hueco 09:05→09:30 = 1500 s = 25 min.
    const { taskId, task } = await seedRowTask([["09:00:00", "09:05:00"], ["09:30:00", "09:35:00"]])
    const slack = stubSlack()

    await detectSheetGaps(task, await listAllSheetRows(taskId))

    assert.equal(await countNotifications(), 2, "in-app supervisor + PM")
    const posts = slackPosts(slack)
    assert.equal(posts.length, 1)
    assert.match(posts[0]!.text, /bache de 25 minutos entre tareas/, "copy inter")
  })

  it("INTER de 12 min: solo in-app (banda 10 < x < 15)", async () => {
    await seedSupervisorWithSlack("user-m6", "m6", "M6", "sup@grupokelsoft.com")
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    // 09:00→09:05 y 09:17→09:22 → hueco 720 s = 12 min.
    const { taskId, task } = await seedRowTask([["09:00:00", "09:05:00"], ["09:17:00", "09:22:00"]])
    const slack = stubSlack()

    await detectSheetGaps(task, await listAllSheetRows(taskId))

    assert.equal(await countNotifications(), 2, "alerta in-app")
    assert.equal(slackPosts(slack).length, 0, "sin DM por debajo de los 15 min")
  })

  it("INTER de 15 min exactos: in-app + DM (borde del umbral de Slack)", async () => {
    await seedSupervisorWithSlack("user-m6", "m6", "M6", "sup@grupokelsoft.com")
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    // 09:00→09:05 y 09:20→09:25 → hueco 900 s = 15 min exactos.
    const { taskId, task } = await seedRowTask([["09:00:00", "09:05:00"], ["09:20:00", "09:25:00"]])
    const slack = stubSlack()

    await detectSheetGaps(task, await listAllSheetRows(taskId))

    assert.equal(await countNotifications(), 2, "in-app supervisor + PM")
    const posts = slackPosts(slack)
    assert.equal(posts.length, 1, "el borde de 15 min ya manda DM")
    assert.match(posts[0]!.text, /bache de 15 minutos entre tareas/)
  })

  it("la PM de la célula no recibe DM aunque tenga email cargado", async () => {
    await seedSupervisorWithSlack("user-m6", "m6", "M6", "sup@grupokelsoft.com")
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, slack_email, created_at) VALUES ('pm-1','pm@grupokelsoft.com','hash','pm','M6','pm@grupokelsoft.com',?)",
      args: [new Date().toISOString()],
    })
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    const { taskId, task } = await seedRowTask([["09:00:00", "09:05:00"], ["09:20:00", "09:25:00"]])
    const slack = stubSlack()

    await detectSheetGaps(task, await listAllSheetRows(taskId))

    assert.equal(await countNotifications(), 2, "in-app: supervisor + rol PM")
    assert.deepEqual(
      slackLookups(slack),
      ["sup@grupokelsoft.com"],
      "el mail sale SOLO a supervisores con email; la PM no recibe DM",
    )
  })
})

describe("detectSyncError — solo transición ok→error", () => {
  it("previo vacío → notifica al creador + PM", async () => {
    await seedUser("user-m6", "m6", null)
    const task = await insertTask("user-m6", { title: "T1" })
    await detectSyncError(task, null, "boom")

    const rows = (await db.execute({ sql: "SELECT recipient_user_id, recipient_role, type FROM notifications ORDER BY created_at ASC" })).rows as unknown as Array<{ recipient_user_id: string | null; recipient_role: string | null; type: string }>
    assert.equal(rows.length, 2)
    assert.equal(rows[0].recipient_user_id, "user-m6")
    assert.equal(rows[1].recipient_role, "pm")
    assert.ok(rows.every((r) => r.type === "sync-error"))
  })

  it("ya en estado error (previo seteado) → no re-notifica", async () => {
    await seedUser("user-m6", "m6", null)
    const task = await insertTask("user-m6", { title: "T1" })
    await detectSyncError(task, null, "boom")
    await detectSyncError(task, "boom", "boom again")
    assert.equal(await countNotifications(), 2)
  })
})
