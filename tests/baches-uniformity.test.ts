/**
 * Uniformidad de baches entre vistas (S1/S2/S3, 2026-09-16):
 * el mismo (persona, tarea, fecha) muestra los mismos segundos/conteos en el
 * top-10 PM, el diálogo del miembro, el header de la timeline, el detalle de
 * planilla y el overview.
 *
 * - S1 (planilla): el header sumaba el stat neteado por el writer mientras las
 *   cards servían huecos recalculados sin cobertura ni flex, y los stats podían
 *   quedar viejos (filas que entraron sin recompute). Ahora el render marca
 *   cobertura + flex con el mismo pipeline del writer, consume el flex en
 *   orden cronológico (igual que el overview) y sanea stats viejos best-effort.
 * - S2 (diálogo): la espera ≥10 min colgaba de su fila anterior; si esa tarea
 *   era corta la fila se filtraba y el bache quedaba sin detalle aunque la
 *   timeline lo pintara rojo. Ahora el diálogo conserva la fila ancla
 *   (opt-in, sin tocar el contrato histórico del filtro).
 * - S3 (top-10 PM Supabase): agregaba huecos sin cobertura ni flex (234' con
 *   208' cubiertos) mientras el detalle los excluía (26'). Ahora netea igual
 *   que el overview y que el diálogo.
 *
 * Patrón node:test + temp-file libsql (tests/helpers/db.ts). Nunca toca
 * data/tracker.db (prod).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import {
  insertSheetRows,
  listStatsByDates,
  replaceTaskSheetMembers,
} from "@/lib/db/repos/task-sheets"
import { upsertDelivery, upsertInitiative, type DeliveryInput } from "@/lib/db/repos/initiatives"
import {
  getTaskSheetView,
  invalidateTaskSheetDerivedCache,
  recomputeTaskSheetDates,
} from "@/lib/services/task-sheets"
import { getPmBachesOverview } from "@/lib/services/baches-overview"
import { getPmDashboard } from "@/lib/services/pm-dashboard"
import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { buildDayTimeline, getDayTimelineSeverity } from "@/lib/domain/seguimiento"
import { BACHE_MIN_SECONDS } from "@/lib/domain/baches"
import { isBacheDuration, toTaskViews } from "@/components/feature/seguimiento/member-dialog"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const DAY = "2026-09-10"
const SHEET_URL = "https://docs.google.com/spreadsheets/d/uniformity/edit?gid=0"
const viewer = { id: "user-admin", role: "pm" as const }

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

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

async function seedPerson(id: string, displayName: string, email: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString(), email],
  })
}

type SheetSpan = { from: string; to: string }

async function seedSheetTask(
  userId: string,
  title: string,
  memberId: string,
  spans: SheetSpan[],
  date = DAY,
): Promise<string> {
  const task = await insertTask(userId, { title, sheetUrl: `${SHEET_URL}-${title}` })
  await replaceTaskSheetMembers(task.id, [{ memberId, sheetUser: "ana.perez" }])
  await insertSheetRows(
    task.id,
    spans.map((span, index) => ({
      memberId,
      date,
      result: "done",
      timestampStart: `${date} ${span.from}`,
      timestampEnd: `${date} ${span.to}`,
      elapsedSeconds: 60,
      sortOrder: index + 1,
    })),
  )
  return task.id
}

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(monthDay: number, hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, monthDay, hour + 3, minute, second)).toISOString()
}

function delivery(
  eventId: number,
  schemaId: string,
  taskId: string,
  rpcUsername: string,
  endH: number,
  endM: number,
  durationSeconds: number,
  monthDay = 10,
): DeliveryInput {
  return {
    eventId,
    schemaId,
    taskId,
    rpcUsername,
    rpcFullName: rpcUsername,
    submittedAt: artIso(monthDay, endH, endM),
    durationSeconds,
  }
}

describe("S1 — el writer usa breaks fijos (sin permitido flexible)", () => {
  it("inter + intra suman netos fijos (sin consumo por orden)", async () => {
    await seedUser("u-sup", "sup", "C1")
    const memberId = await seedMember("u-sup", "Eduardo Cardoso")
    const taskId = await seedSheetTask("u-sup", "Planilla Fija", memberId, [
      // Cortas de contexto (sin huecos ≥10 min entre ellas).
      { from: "12:20:00", to: "12:22:00" },
      // Intra 12:29:53→12:45:22: remanente 929 − 120 (M) = 809.
      { from: "12:29:53", to: "12:45:22" },
      // Inter 12:45:22→14:28:08 (1966 s netos, con almuerzo).
      { from: "14:28:08", to: "14:28:36" },
      { from: "14:30:00", to: "14:31:00" },
    ])
    const task = (await import("@/lib/db/repos/tasks")).getTaskById
    const full = await task(taskId)
    assert.ok(full)
    await recomputeTaskSheetDates(full, [DAY])

    const stats = (await listStatsByDates(taskId, [DAY])).filter(
      (stat) => stat.memberId === memberId && stat.result === "done",
    )
    assert.equal(stats.length, 1)
    // Fijo: 1966 + (929 − 120) = 2775 (sin permitido flexible; el intra aporta
    // el REMANENTE net − M del modelo 2026-09-30).
    assert.equal(stats[0].totalGapSeconds, 2775)
    assert.equal(stats[0].gapCount, 2)
    assert.equal(stats[0].maxGapSeconds, 1966)
  })
})

describe("S1 — fallback con cobertura marcada + saneado de stats viejos", () => {
  it("header y cards consistentes: gris lo cubierto, neto lo pendiente, sin 0m sobre huecos accionables", async () => {
    await seedUser("u-sup", "sup", "C1")
    const memberId = await seedMember("u-sup", "Ana Perez")
    const taskA = await seedSheetTask("u-sup", "Planilla A", memberId, [
      { from: "09:00:00", to: "09:05:00" },
      { from: "10:00:00", to: "10:05:00" },
    ])
    // Otra tarea cubre el hueco 09:05→10:00 con una fila corta en el medio.
    await seedSheetTask("u-sup", "Planilla B", memberId, [{ from: "09:30:00", to: "09:35:00" }])

    const { getTaskById } = await import("@/lib/db/repos/tasks")
    const fullA = await getTaskById(taskA)
    assert.ok(fullA)
    await recomputeTaskSheetDates(fullA, [DAY], { syncStamp: "2026-09-16T10:00:00.000Z" })
    // Stat fresco del writer: el cubierto no suma.
    const before = (await listStatsByDates(taskA, [DAY])).filter(
      (stat) => stat.memberId === memberId && stat.result === "done",
    )
    assert.equal(before[0].totalGapSeconds ?? 0, 0)
    assert.equal(before[0].gapCount ?? 0, 0)

    // Filas tardías que entran SIN recompute (stats viejos): nuevo hueco neto
    // 10:05→10:30 (1500 s, fuera de franjas flex).
    await insertSheetRows(taskA, [
      {
        memberId,
        date: DAY,
        result: "done",
        timestampStart: `${DAY} 10:30:00`,
        timestampEnd: `${DAY} 10:35:00`,
        elapsedSeconds: 60,
        sortOrder: 99,
      },
    ])
    invalidateTaskSheetDerivedCache(taskA)

    // Sin payload: el render va por el fallback (recalcula desde las filas).
    const view = await getTaskSheetView(viewer, taskA, undefined, { unscoped: true })
    const details = view.gapDetails.get(memberId)?.get(DAY) ?? []
    assert.equal(details.length, 2)
    const covered = details.find((gap) => gap.from === `${DAY} 09:05:00`)
    assert.ok(covered, "el hueco cubierto se sirve")
    assert.deepEqual(covered.coveredBy, ["Planilla B"])
    const pending = details.find((gap) => gap.from === `${DAY} 10:05:00`)
    assert.ok(pending, "el hueco tardío se sirve")
    assert.equal(pending.seconds, 1500)
    assert.deepEqual(pending.coveredBy ?? [], [])

    // El header suma lo mismo que las cards pintan (saneado best-effort: el
    // stat persistido se re-sincronizó en el render).
    const stat = view.gaps.get(memberId)?.get(DAY)
    assert.ok(stat, "hay stat servido para el día")
    assert.equal(stat.totalGapSeconds, 1500)
    assert.equal(stat.gapCount, 1)
    const persisted = (await listStatsByDates(taskA, [DAY])).filter(
      (s) => s.memberId === memberId && s.result === "done",
    )
    assert.equal(persisted[0].totalGapSeconds, 1500)
    assert.equal(persisted[0].gapCount, 1)
  })
})

describe("S1 — diálogo de planilla filtra cobertura como el overview", () => {
  it("hueco cubierto por otra tarea: cero ventanas + switch visible", async () => {
    await seedUser("u-sup", "sup", "C1")
    const memberId = await seedMember("u-sup", "Ana Perez")
    const taskA = await seedSheetTask("u-sup", "Planilla A", memberId, [
      { from: "09:00:00", to: "09:05:00" },
      { from: "10:00:00", to: "10:05:00" },
    ])
    await seedSheetTask("u-sup", "Planilla B", memberId, [{ from: "09:30:00", to: "09:35:00" }])

    const dialog = await getBacheWindowsCore(taskA, memberId, DAY, DAY)
    assert.equal(dialog.ok, true)
    if (!dialog.ok) return
    // Prorrateo: la cobertura de Planilla B (09:30–09:35) deja 50′ de bache.
    assert.equal(dialog.data.windows.length, 1)
    assert.equal(dialog.data.windows[0]?.minutes, 50)
    assert.deepEqual(dialog.data.switches, [
      { date: DAY, from: "09:30", to: "09:35", seconds: 300, coveredBy: ["Planilla B"] },
    ])
    assert.equal(dialog.data.totalMinutes, 50)
  })
})

describe("S3 — top-10 PM Supabase netea cobertura y flex como el detalle", () => {
  async function seedValentin(): Promise<void> {
    await seedUser("u-val", "val", "Celula 4")
    await seedPerson("valentin.fazio", "Valentin Fazio", "valentin.fazio@grupokelsoft.com")
    await seedMember("u-val", "Valentin Fazio")
    await upsertInitiative({ schemaId: "s-search", name: "Search 1P Legacy" })
    await upsertInitiative({ schemaId: "s-tag", name: "Tag 1p Legacy" })
    // Search: hueco contado 09:25→12:54 (209') + 12:55→14:27 neto 22' + 14:28→14:39 (11').
    await upsertDelivery(delivery(1, "s-search", "q1", "valentin.fazio", 9, 25, 60))
    await upsertDelivery(delivery(2, "s-search", "q2", "valentin.fazio", 12, 55, 60))
    await upsertDelivery(delivery(3, "s-search", "q3", "valentin.fazio", 14, 28, 60))
    await upsertDelivery(delivery(4, "s-search", "q4", "valentin.fazio", 14, 40, 60))
    // Tag: trabajo denso 09:26→12:55 (tareas de 1' cada 5', sin baches propios)
    // que cubre el hueco grande de Search.
    let eventId = 100
    for (let total = 9 * 60 + 26; total <= 12 * 60 + 51; total += 5) {
      const h = Math.floor(total / 60)
      const m = total % 60
      await upsertDelivery(delivery(eventId++, "s-tag", `w-${total}`, "valentin.fazio", h, m, 60))
    }
    await upsertDelivery(delivery(eventId, "s-tag", "w-end", "valentin.fazio", 12, 55, 60))
  }

  it("top-10, overview y diálogo dan 188' netos (no 242' crudos)", async () => {
    await seedValentin()

    const pm = await getPmDashboard({ desde: DAY, hasta: DAY, celula: null })
    const top = pm.topBaches.find((entry) => entry.taskId === "supabase:s-search")
    assert.ok(top, "el top-10 trae la fila de Search 1P Legacy")
    assert.equal(top.personName, "Valentin Fazio")
    assert.equal(top.celula, "Celula 4")
    // Prorrateo: el trabajo de Tag (1′ cada 5′) solo cubre 39′ reales; el resto
    // del hueco grande sigue siendo bache. Los dos huecos chicos se mantienen.
    assert.equal(top.minutes, 188)
    assert.equal(top.unjustifiedMinutes, 188)

    const groups = await getPmBachesOverview(DAY, DAY)
    const person = groups.flatMap((g) => g.persons).find((p) => p.key === "valentin.fazio")
    assert.ok(person)
    const entry = person.tasks.find((t) => t.taskId === "supabase:s-search")
    assert.ok(entry)
    assert.equal(entry.baches.length, 4)
    assert.equal(entry.netSeconds, 188 * 60)
    assert.equal(entry.netCount, 4)
    // Un switch por ventana padre con la suma real de sus tramos cubiertos.
    assert.equal(entry.switches.length, 2)
    assert.equal(entry.switchSeconds, 39 * 60)
    assert.deepEqual(entry.switches[0].coveredBy, ["Tag 1p Legacy"])
    assert.deepEqual(entry.switches[1].coveredBy, ["Tag 1p Legacy"])

    const dialog = await getBacheWindowsCore("supabase:s-search", "", DAY, DAY, null, "valentin.fazio")
    assert.equal(dialog.ok, true)
    if (!dialog.ok) return
    assert.equal(dialog.data.windows.length, 4)
    assert.equal(dialog.data.totalMinutes, 188)
    assert.equal(dialog.data.switches.length, 2)
  })
})

describe("S2 — el diálogo conserva el ancla del bache huérfano (opt-in)", () => {
  const S2DAY = "2026-09-10"

  function s2row(taskId: string, endH: number, endM: number, durationSeconds: number): InitiativeDeliveryRow {
    return {
      task_id: taskId,
      submitted_at: artIso(10, endH, endM),
      duration_seconds: durationSeconds,
      attempt_number: 1,
      schema_id: "s-search",
      initiative_name: "Search 1P Legacy",
    } as InitiativeDeliveryRow
  }

  // Tarea corta 11:54:40→11:56 (80 s) + siguiente 12:47→12:48: espera neta
  // 11:56→12:47 (51', roja) colgada de la fila corta.
  const rows = [s2row("t-short", 11, 56, 80), s2row("t-next", 12, 48, 60)]

  it("contrato histórico intacto: por default la corta sigue oculta", () => {
    assert.deepEqual(toTaskViews(rows, S2DAY), [])
  })

  it("con anclas: la espera roja sobrevive con su fila portadora (no-bache)", () => {
    const views = toTaskViews(rows, S2DAY, [], { includeAnchors: true })
    assert.equal(views.length, 1)
    const anchor = views[0]
    assert.ok(anchor)
    // La fila NO es bache (corta) pero su espera SÍ (51' ≥ 10 min).
    assert.ok(anchor.durationSeconds < BACHE_MIN_SECONDS)
    assert.equal(isBacheDuration(anchor.durationSeconds), false)
    assert.ok(anchor.gapAfterSeconds >= BACHE_MIN_SECONDS)
    assert.ok(Math.abs(anchor.gapAfterSeconds - 51 * 60) <= 10)
    assert.equal(anchor.gapAfterFromHM, "11:56")
    assert.equal(anchor.gapAfterToHM, "12:47")
  })

  it("cada segmento rojo de la timeline tiene su detalle en el diálogo (A3)", () => {
    const timeline = buildDayTimeline(rows)
    const red = timeline.gaps.filter((gap) => getDayTimelineSeverity(gap.seconds) === "descanso-largo")
    assert.equal(red.length, 1)
    const views = toTaskViews(rows, S2DAY, [], { includeAnchors: true })
    // El hueco rojo coincide con el gapAfter del ancla (tolerancia de truncado
    // a minuto entre ambas superficies).
    const explained = views.some(
      (view) => Math.abs(view.gapAfterSeconds - red[0].seconds) <= 120,
    )
    assert.equal(explained, true)
  })
})
