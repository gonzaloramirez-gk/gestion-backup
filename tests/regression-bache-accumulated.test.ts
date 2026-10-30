/**
 * Regresiones (verificador independiente) - notificaciones de bache 2026-10-30.
 *
 * S2: gate de Slack a 15 min exactos en los DOS detectores (planilla y
 *     plataforma), inter e intra: 899 s no manda DM, 900 s si.
 * S3: acumulado del dia a los 40 min - borde 2399/2400, suma de varias
 *     iniciativas, mismo numero que /members/baches.
 * S4: el disparador es person.netSeconds del overview canonico (justificados
 *     y switches descontados), no una suma paralela.
 * S5: una sola alerta y un solo DM por persona/dia en re-corridas.
 * Routing: supervisor(es) de la celula + PM in-app; Slack solo con slack_email.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { resetDb, testDb } from "./helpers/db"
import { todayISO } from "@/lib/domain/date"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertMember } from "@/lib/db/repos/members"
import { insertSheetRows, listAllSheetRows } from "@/lib/db/repos/task-sheets"
import { detectSheetGaps } from "@/lib/services/task-sheets"
import { detectSupabaseLongGaps } from "@/lib/services/seguimiento"
import { getSupervisorBachesOverview, loadBachesOverview } from "@/lib/services/baches-overview"
import { detectAccumulatedBache } from "@/lib/services/bache-accumulated"
import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { createGapJustificationCore } from "@/lib/actions/gap-justifications-core"

let db: Client

const realFetch = globalThis.fetch
beforeEach(async () => {
  globalThis.fetch = realFetch
  delete process.env.SLACK_BOT_TOKEN
  delete process.env.NOTIFICATIONS_ENABLED
  await resetDb()
  db = await testDb()
})

type SlackCall = { url: string; body: string }
function stubSlack(): SlackCall[] {
  const calls: SlackCall[] = []
  globalThis.fetch = (async (url: unknown, init?: unknown) => {
    const u = String(url)
    calls.push({ url: u, body: String(((init ?? {}) as RequestInit).body ?? "") })
    const payload = u.includes("users.lookupByEmail") ? { ok: true, user: { id: "U-sup" } } : { ok: true }
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } })
  }) as typeof fetch
  return calls
}
const posts = (calls: readonly SlackCall[]): Array<{ channel: string; text: string }> =>
  calls.filter((c) => c.url.endsWith("/chat.postMessage")).map((c) => JSON.parse(c.body) as { channel: string; text: string })
const lookups = (calls: readonly SlackCall[]): string[] =>
  calls
    .filter((c) => c.url.includes("users.lookupByEmail"))
    .map((c) => decodeURIComponent((c.body.split("email=")[1] ?? "").replace(/\+/g, " ")))

const TODAY = todayISO()
const at = (h: number, m = 0, sec = 0): string =>
  `${TODAY}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000Z`

async function seedSupervisor(id: string, celula: string | null, slackEmail: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, slack_email, created_at) VALUES (?, ?, 'hash', 'supervisor', ?, ?, ?)",
    args: [id, id, celula, slackEmail, new Date().toISOString()],
  })
}
async function seedCelulaA(slackEmail: string | null = "sup.a@grupokelsoft.com"): Promise<void> {
  await seedSupervisor("sup-a", "Celula A", slackEmail)
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES ('juan.munoz','juan.munoz','Juan Munoz',?,'juan.munoz@grupokelsoft.com')",
    args: [new Date().toISOString()],
  })
  const now = new Date().toISOString()
  await db.execute({
    sql: `INSERT INTO members (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
          VALUES ('m-juan','sup-a','Juan Munoz','','#0a84ff','active',?,NULL,30,NULL,?,?)`,
    args: [now, now, "juan.munoz"],
  })
  await upsertInitiative({ schemaId: "s1", name: "Init 1" })
}
let nextEventId = 1
async function deliver(submittedAt: string, schemaId = "s1"): Promise<void> {
  await upsertDelivery({
    eventId: nextEventId++,
    schemaId,
    taskId: `t-${nextEventId}`,
    rpcUsername: "juan.munoz",
    rpcFullName: "Juan Munoz",
    submittedAt,
    durationSeconds: 60,
  })
}
async function notifications(): Promise<Array<Record<string, unknown>>> {
  return (await db.execute("SELECT * FROM notifications ORDER BY created_at ASC")).rows as unknown as Array<Record<string, unknown>>
}
async function overviewNet(): Promise<number> {
  const groups = await loadBachesOverview(TODAY, TODAY, null)
  const person = groups.flatMap((g) => g.persons).find((p) => p.key === "juan.munoz")
  assert.ok(person, "la persona aparece en el overview de hoy")
  return person.netSeconds
}
async function seedRowTask(
  spans: Array<[string, string]>,
  toleranceSeconds = 120,
): Promise<{ taskId: string; task: Awaited<ReturnType<typeof insertTask>> }> {
  const task = await insertTask("user-m6", {
    title: "M6",
    sheetUrl: "https://docs.google.com/spreadsheets/d/x/edit",
    maxGapToleranceSeconds: toleranceSeconds,
  })
  const member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
  await insertSheetRows(
    task.id,
    spans.map(([start, end], index) => ({
      memberId: member.id,
      date: TODAY,
      result: "done",
      timestampStart: `${TODAY} ${start}`,
      timestampEnd: `${TODAY} ${end}`,
      elapsedSeconds: 300,
      sortOrder: index + 1,
    })),
  )
  return { taskId: task.id, task }
}

describe("S2 - planilla: 14:59 no manda DM, 15:00 si (inter e intra)", () => {
  it("INTER 899 s: in-app sin DM", async () => {
    await seedSupervisor("user-m6", "M6", "sup@grupokelsoft.com")
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    const { taskId, task } = await seedRowTask([["09:00:00", "09:05:00"], ["09:19:59", "09:24:59"]])
    const slack = stubSlack()
    await detectSheetGaps(task, await listAllSheetRows(taskId))
    assert.equal((await notifications()).length, 2, "in-app supervisor + PM")
    assert.equal(posts(slack).length, 0, "899 s no manda DM")
  })
  it("INTER 900 s: un DM", async () => {
    await seedSupervisor("user-m6", "M6", "sup@grupokelsoft.com")
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    const { taskId, task } = await seedRowTask([["09:00:00", "09:05:00"], ["09:20:00", "09:25:00"]])
    const slack = stubSlack()
    await detectSheetGaps(task, await listAllSheetRows(taskId))
    const sent = posts(slack)
    assert.equal(sent.length, 1, "900 s manda DM")
    assert.match(sent[0]!.text, /bache de 15 minutos entre tareas/)
  })
  it("INTRA remanente 899 s: in-app sin DM", async () => {
    await seedSupervisor("user-m6", "M6", "sup@grupokelsoft.com")
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    const { taskId, task } = await seedRowTask([["09:00:00", "09:16:59"]])
    const slack = stubSlack()
    await detectSheetGaps(task, await listAllSheetRows(taskId))
    const meta = JSON.parse(String((await notifications())[0]!.metadata)) as { seconds: number; kind: string }
    assert.equal(meta.seconds, 899)
    assert.equal(meta.kind, "intra")
    assert.equal(posts(slack).length, 0)
  })
  it("INTRA remanente 900 s: un DM con el copy intra", async () => {
    await seedSupervisor("user-m6", "M6", "sup@grupokelsoft.com")
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    const { taskId, task } = await seedRowTask([["09:00:00", "09:17:00"]])
    const slack = stubSlack()
    await detectSheetGaps(task, await listAllSheetRows(taskId))
    const sent = posts(slack)
    assert.equal(sent.length, 1)
    assert.match(sent[0]!.text, /bache de 15 minutos en una misma tarea/)
  })
})

describe("S2 - plataforma: 14:59 no manda DM, 15:00 si", () => {
  it("899 s: in-app sin DM", async () => {
    await seedCelulaA()
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    await deliver(at(12))
    await deliver(at(12, 15, 59))
    const slack = stubSlack()
    assert.equal(await detectSupabaseLongGaps(TODAY), 1)
    const meta = JSON.parse(String((await notifications())[0]!.metadata)) as { seconds: number }
    assert.equal(meta.seconds, 899)
    assert.equal(posts(slack).length, 0)
  })
  it("900 s: un DM", async () => {
    await seedCelulaA()
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    await deliver(at(12))
    await deliver(at(12, 16, 0))
    const slack = stubSlack()
    await detectSupabaseLongGaps(TODAY)
    const meta = JSON.parse(String((await notifications())[0]!.metadata)) as { seconds: number }
    assert.equal(meta.seconds, 900)
    const sent = posts(slack)
    assert.equal(sent.length, 1)
    assert.match(sent[0]!.text, /bache de 15 minutos entre tareas/)
  })
})

describe("S3/S4 - acumulado: borde y mismo numero que /members/baches", () => {
  it("2399 s no alerta", async () => {
    await seedCelulaA()
    await deliver(at(12))
    await deliver(at(12, 40, 59))
    assert.equal(await overviewNet(), 2399)
    assert.equal(await detectAccumulatedBache(TODAY), 0)
    assert.equal((await notifications()).length, 0)
  })
  it("2400 s alerta con el neto exacto de la vista", async () => {
    await seedCelulaA()
    await deliver(at(12))
    await deliver(at(12, 41, 0))
    const net = await overviewNet()
    assert.equal(net, 2400)
    const scoped = await getSupervisorBachesOverview("sup-a", TODAY, TODAY)
    const person = scoped.groups.flatMap((g) => g.persons).find((p) => p.key === "juan.munoz")
    assert.ok(person, "la persona aparece en /members/baches")
    assert.equal(person.netSeconds, net, "mismo numero que /members/baches")
    assert.equal(await detectAccumulatedBache(TODAY), 1)
    const rows = await notifications()
    assert.equal(rows.length, 2, "supervisor + PM")
    const meta = JSON.parse(String(rows[0]!.metadata)) as { seconds: number }
    assert.equal(meta.seconds, net)
  })
  it("suma de dos iniciativas: cada una < 40 min, el total dispara y el desglose trae las dos", async () => {
    await seedCelulaA()
    await upsertInitiative({ schemaId: "s2", name: "Init 2" })
    await deliver(at(12))
    await deliver(at(12, 31))
    await deliver(at(14), "s2")
    await deliver(at(14, 31), "s2")
    const groups = await loadBachesOverview(TODAY, TODAY, null)
    const person = groups.flatMap((g) => g.persons).find((p) => p.key === "juan.munoz")!
    assert.ok(person.netSeconds >= 2400, `total del dia ${person.netSeconds}`)
    const perInitiative = person.tasks.filter((t) => t.netSeconds > 0).map((t) => t.netSeconds)
    assert.equal(perInitiative.length, 2)
    assert.ok(perInitiative.every((value) => value < 2400), "ninguna iniciativa sola llega a 40 min")
    assert.equal(await detectAccumulatedBache(TODAY), 1)
    const meta = JSON.parse(String((await notifications())[0]!.metadata)) as {
      seconds: number
      byInitiative: Array<{ initiative: string; seconds: number }>
    }
    assert.equal(meta.seconds, person.netSeconds)
    assert.deepEqual(meta.byInitiative.map((bucket) => bucket.initiative).sort(), ["Init 1", "Init 2"])
  })
  it("justificados descontados: 3540 s crudos con 20 min justificados dan net 2340 y no alertan", async () => {
    await seedCelulaA()
    await deliver(at(12))
    await deliver(at(13))
    const windows = await getBacheWindowsCore("supabase:s1", "", TODAY, TODAY, { userId: "sup-a", role: "supervisor" }, "juan.munoz")
    assert.equal(windows.ok, true)
    if (!windows.ok) return
    const win = windows.data.windows[0]!
    const created = await createGapJustificationCore("sup-a", {
      taskId: "supabase:s1",
      memberId: "",
      personId: "juan.munoz",
      gapDate: TODAY,
      windowFrom: win.from,
      windowTo: win.to,
      minutes: 20,
      motive: "Soporte en otra iniciativa",
    })
    assert.equal(created.ok, true, created.ok ? "" : created.error)
    assert.equal(await overviewNet(), 2340)
    assert.equal(await detectAccumulatedBache(TODAY), 0)
    assert.equal((await notifications()).length, 0)
  })
  it("tramo cubierto por cambio de iniciativa no suma", async () => {
    await seedCelulaA()
    await deliver(at(12))
    await deliver(at(13))
    assert.equal(await overviewNet(), 3540, "control: sin cobertura son 3540 s")
    await db.execute({
      sql: `INSERT INTO tasks (id, created_by, title, description, priority, status, due_date, completed_at, sheet_url, last_synced_at, last_sync_error, gap_threshold_seconds, created_at)
            VALUES ('task-m6','sup-a','M6',NULL,'medium','queued',NULL,NULL,NULL,NULL,NULL,120,?)`,
      args: [new Date().toISOString()],
    })
    for (let i = 0; i < 15; i += 1) {
      const hh = (min: number): string => `${String(Math.floor(min / 60) + 9).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}:00`
      await db.execute({
        sql: `INSERT INTO task_sheet_rows (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order)
              VALUES ('task-m6','m-juan',?,'done',?,?,120,?)`,
        args: [TODAY, `${TODAY} ${hh(30 + i * 2)}`, `${TODAY} ${hh(32 + i * 2)}`, i + 1],
      })
    }
    const net = await overviewNet()
    assert.ok(net > 0 && net < 2400, `el tramo cubierto no suma (net ${net})`)
    assert.equal(await detectAccumulatedBache(TODAY), 0)
    assert.equal((await notifications()).length, 0)
  })
})

describe("S5 - re-corridas del worker", () => {
  it("la segunda corrida devuelve 0 y no duplica filas ni DMs", async () => {
    await seedCelulaA()
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    await deliver(at(12))
    await deliver(at(12, 41, 0))
    const slack = stubSlack()
    assert.equal(await detectAccumulatedBache(TODAY), 1)
    assert.equal(await detectAccumulatedBache(TODAY), 0)
    assert.equal((await notifications()).length, 2, "2 filas in-app, no 4")
    assert.equal(posts(slack).length, 1, "1 DM, no 2")
  })
})

describe("routing - celula + PM in-app; Slack solo con slack_email", () => {
  it("dos supervisores en la celula, uno sin email cargado", async () => {
    await seedCelulaA()
    await seedSupervisor("sup-b", "Celula A", null)
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    await deliver(at(12))
    await deliver(at(12, 41, 0))
    const slack = stubSlack()
    assert.equal(await detectAccumulatedBache(TODAY), 1)
    const rows = await notifications()
    assert.deepEqual(rows.map((row) => row.recipient_user_id).filter(Boolean).sort(), ["sup-a", "sup-b"])
    assert.deepEqual(rows.map((row) => row.recipient_role).filter(Boolean), ["pm"])
    assert.deepEqual(lookups(slack), ["sup.a@grupokelsoft.com"], "DM solo al supervisor con slack_email")
    assert.match(posts(slack)[0]!.text, /acumul[oó] 40 minutos de bache hoy/)
  })

  it("la PM con email cargado recibe in-app pero NUNCA mail", async () => {
    await seedCelulaA()
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, slack_email, created_at) VALUES ('pm-1','pm@grupokelsoft.com','hash','pm','Celula A','pm@grupokelsoft.com',?)",
      args: [new Date().toISOString()],
    })
    process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
    await deliver(at(12))
    await deliver(at(12, 41, 0))
    const slack = stubSlack()

    assert.equal(await detectAccumulatedBache(TODAY), 1)

    const rows = await notifications()
    assert.ok(
      rows.some((row) => row.recipient_role === "pm"),
      "la PM recibe el aviso in-app por rol",
    )
    assert.deepEqual(
      lookups(slack),
      ["sup.a@grupokelsoft.com"],
      "el mail sale SOLO a supervisores con email; la PM no recibe DM",
    )
  })
})
