/**
 * Filas que SE TOCAN (`next.start === prev.finish`) — la regla del modelo es
 * `G = next.start − prev.finish` y `G <= M` es transición normal. La igualdad
 * da `G = 0`: no hay hueco entre dos filas pegadas, así que se ignora como
 * cualquier otro gap de ancho cero (decisión de producto 2026-09-30).
 *
 * DEFECTO que fija este archivo: la rama de lote de `gapBetweenRows` disparaba
 * con `curr.start <= prev.finish`, así que la IGUALDAD caía en el lote y medía
 * `prev.finish → curr.finish`, es decir el SPAN ENTERO de la fila actual. Con
 * los baches intra encima el header contaba ese remanente DOS veces (una como
 * inter + otra como intra `net − M`).
 *
 * Caso canónico (el 08:40→10:40 de `baches-intra-header` + su fila pegada):
 *   M = 180, sin pausas cruzadas (08:40–11:00 no toca break 11:00–11:15).
 *   fila A 08:40→10:40 : net 7200 → rem 7200 − 180 = 7020 → BACHE
 *   fila B 10:40→11:00 : net 1200 → rem 1200 − 180 = 1020 → BACHE
 *   INTER  G = 10:40 − 10:40 = 0 → IGNORADO
 *   header: bacheSeconds = 7020 + 1020 = 8040, seconds = 8040
 *   ANTES (lote): inter = 10:40→11:00 = 1200 (bache) + 1020 (bache intra) = 2220
 *                 más los 7020 de la fila A → 9240 s para un día de 8400 s.
 *
 * Y lo que NO cambia: el OVERLAP real (`curr.start < prev.finish`, el lote de
 * `tag_dataset` con el MISMO Timestamp_Init) conserva el `finish → finish`.
 *
 * DB-backed (temp-file libsql, `tests/helpers/db.ts`).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { getTaskById } from "@/lib/db/repos/tasks"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, replaceTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import {
  buildGapDetails,
  gapBetweenRows,
  getTaskMemberPauseNetForDates,
  getTaskSheetView,
  invalidateTaskSheetDerivedCache,
  recomputeTaskSheetDates,
} from "@/lib/services/task-sheets"
import { computeBacheWindows } from "@/lib/actions/pm-dashboard-core"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-30"
/** M6 = 180 (el M del modelo; el default de `insertTask` es 120). */
const M = 180
const viewer = { id: "user-touch", role: "supervisor" as const }

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

type Span = { from: string; to: string }
type Row = { memberId: string; date: string; timestampStart: string; timestampEnd: string }

let taskSeq = 0

async function seedUser(): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [viewer.id, "touch", "hash", "TOUCH", new Date().toISOString()],
  })
}

async function seedTask(memberId: string, spans: Span[], toleranceSeconds = M): Promise<string> {
  taskSeq += 1
  const task = await insertTask(viewer.id, {
    title: `Planilla Touch ${taskSeq}`,
    sheetUrl: `https://docs.google.com/spreadsheets/d/touch-${taskSeq}/edit?gid=0`,
    maxGapToleranceSeconds: toleranceSeconds,
  })
  await replaceTaskSheetMembers(task.id, [{ memberId, sheetUser: "ana.perez" }])
  await insertSheetRows(
    task.id,
    spans.map((span, index) => ({
      memberId,
      date: DAY,
      result: "done",
      timestampStart: `${DAY} ${span.from}`,
      timestampEnd: `${DAY} ${span.to}`,
      elapsedSeconds: 60,
      sortOrder: index + 1,
    })),
  )
  invalidateTaskSheetDerivedCache(task.id)
  return task.id
}

async function seedMember(): Promise<string> {
  const member = await insertMember(viewer.id, {
    name: "Ana Touch",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

/** Header de la vista scoped (1 día). */
async function viewTotals(taskId: string, memberId: string) {
  invalidateTaskSheetDerivedCache(taskId)
  const view = await getTaskSheetView(viewer, taskId, "TOUCH", { desde: DAY, hasta: DAY })
  return { view, totals: view.pauseTotals?.get(memberId)?.get(DAY) ?? null }
}

const row = (from: string, to: string, memberId = "m1"): Row => ({
  memberId,
  date: DAY,
  timestampStart: `${DAY} ${from}`,
  timestampEnd: `${DAY} ${to}`,
})

describe("gapBetweenRows: la comparación del lote es ESTRICTA (tocar ≠ solapar)", () => {
  it("filas que se tocan (10:40) → G = 0, no el span de la segunda fila", () => {
    // El modelo: G = next.start − prev.finish = 10:40 − 10:40 = 0 → ignorado.
    // Antes la rama de lote medía 10:40→11:00 = 1200 (el span ENTERO de la fila).
    assert.equal(
      gapBetweenRows(`${DAY} 10:40:00`, `${DAY} 10:40:00`, `${DAY} 11:00:00`),
      0,
      "contacto: G = 0",
    )
    assert.equal(
      gapBetweenRows(`${DAY} 10:40:00`, `${DAY} 10:40:00`, `${DAY} 11:00:00`),
      0,
      "coincide con la regla del modelo next.start − prev.finish",
    )
  })

  it("secuencial (G > 0) NO cambia: G = next.start − prev.finish", () => {
    assert.equal(
      gapBetweenRows(`${DAY} 10:00:00`, `${DAY} 10:20:00`, `${DAY} 10:30:00`),
      20 * 60,
      "1200 s de hueco real entre filas",
    )
  })

  it("OVERLAP real (mismo Timestamp_Init) conserva el finish→finish", () => {
    // Lote de tag_dataset: curr.start (10:00) < prev.finish (10:05) → la
    // comparación ESTRICTA deja pasar el lote. El gap real va 10:05 → 10:25.
    assert.equal(
      gapBetweenRows(`${DAY} 10:05:00`, `${DAY} 10:00:00`, `${DAY} 10:25:00`),
      20 * 60,
      "overlap: finish→finish = 1200 s (no 0, no next.start − prev.finish)",
    )
  })

  it("el extractor publica una ventana de ANCHO CERO para el contacto", () => {
    const rows: Row[] = [row("10:00:00", "10:40:00"), row("10:40:00", "11:00:00")]
    const gaps = buildGapDetails(rows as never, 0, new Map(), Infinity, 0).get("m1")?.get(DAY) ?? []

    // floor-0: la ventana existe (mismo criterio que cualquier gap de ancho 0
    // que el lote ya producía cuando `endSec <= fromSec`), pero con from == to:
    // NO puede disfrazarse de un hueco de 20 min.
    assert.equal(gaps.length, 1)
    assert.equal(gaps[0]!.seconds, 0)
    assert.equal(gaps[0]!.from, `${DAY} 10:40:00`)
    assert.equal(gaps[0]!.to, `${DAY} 10:40:00`, "ventana de ancho cero, no hasta el finish actual")
  })
})

describe("header de planilla: filas que se tocan cuentan el remanente UNA vez", () => {
  it("08:40→10:40 + 10:40→11:00 → 8040 s (antes 9240, el día es de 8400 s)", async () => {
    await seedUser()
    const memberId = await seedMember()
    const taskId = await seedTask(memberId, [
      { from: "08:40:00", to: "10:40:00" },
      { from: "10:40:00", to: "11:00:00" },
    ])

    const { view, totals } = await viewTotals(taskId, memberId)

    // El contacto NO es un hueco INTER servido (0 s < piso de 10 min).
    assert.equal(view.gapDetails.get(memberId)?.get(DAY), undefined, "sin huecos INTER >= 10 min")

    assert.ok(totals, "el header tiene totales para el día")
    assert.deepEqual(totals, {
      count: 2,
      excessCount: 0,
      bacheCount: 2,
      // 7020 (fila A: 7200 − 180) + 1020 (fila B: 1200 − 180). El inter de
      // 1200 s que antes sumaba la fila B YA NO está: se contaría dos veces.
      seconds: 8040,
      bacheSeconds: 8040,
      excessNetSeconds: 0,
      offPeriodSeconds: 0,
    })

    // El día no puede superar su propio span: 08:40→11:00 = 8400 s.
    assert.ok(totals!.seconds <= 8400, `8040 <= 8400 (headroom ${8400 - totals!.seconds} s)`)
    assert.equal(
      totals!.seconds,
      totals!.bacheSeconds + totals!.excessNetSeconds + totals!.offPeriodSeconds,
      "identidad del header intacta",
    )

    // Las ventanas canónicas son SOLO las dos intra: la fantasma inter que
    // cubría el span de la fila B (10:40→11:00, 1200 s) desapareció.
    const canonical = view.bacheWindows?.get(memberId)?.get(DAY) ?? []
    assert.deepEqual(
      canonical.map((gap) => ({ from: gap.from, to: gap.to, seconds: gap.seconds })),
      [
        { from: `${DAY} 08:40:00`, to: `${DAY} 10:40:00`, seconds: 7020 },
        { from: `${DAY} 10:40:00`, to: `${DAY} 11:00:00`, seconds: 1020 },
      ],
      "solo los dos remanentes intra, contados una vez",
    )

    // El on-demand por miembro da el MISMO número (misma matemática).
    invalidateTaskSheetDerivedCache(taskId)
    const perMember = await getTaskMemberPauseNetForDates(taskId, memberId, [DAY])
    assert.deepEqual(perMember.pauseTotals.get(DAY), totals)
  })

  it("el writer persiste 8040 y gap_count 2 (mismo total que el header)", async () => {
    await seedUser()
    const memberId = await seedMember()
    const taskId = await seedTask(memberId, [
      { from: "08:40:00", to: "10:40:00" },
      { from: "10:40:00", to: "11:00:00" },
    ])

    const fresh = await getTaskById(taskId)
    assert.ok(fresh)
    await recomputeTaskSheetDates(fresh, [DAY])

    const stat = await db.execute({
      sql: `SELECT total_gap_seconds, gap_count, max_gap_seconds
              FROM task_daily_stats
             WHERE task_id = ? AND member_id = ? AND date = ? AND result = 'done'`,
      args: [taskId, memberId, DAY],
    })
    // 7020 + 1020 (los dos intra; el inter de contacto es 0 y se ignora).
    assert.equal(Number(stat.rows[0]?.total_gap_seconds), 8040)
    assert.equal(Number(stat.rows[0]?.gap_count), 2)
    assert.equal(Number(stat.rows[0]?.max_gap_seconds), 7020)
  })
})

describe("lo que NO cambia: el lote con OVERLAP real", () => {
  it("mismo Timestamp_Init (10:00) → el inter sigue siendo finish→finish", async () => {
    await seedUser()
    const memberId = await seedMember()
    const taskId = await seedTask(memberId, [
      { from: "10:00:00", to: "10:05:00" },
      { from: "10:00:00", to: "10:25:00" },
    ])

    const { view, totals } = await viewTotals(taskId, memberId)

    // INTER lote 10:05→10:25 = 1200 s → BACHE (>= 600).
    // INTRA fila 1 (10:00→10:05): net 300 → rem 120 (cortito), pero el GATE R4
    //   lo bloquea: su ventana [10:00,10:05] está DENTRO de la ventana del
    //   intra-bache padre de la fila 2 ([10:00,10:25]) → esos segundos ya se
    //   cuentan como bache. Aporta 0.
    // INTRA fila 2 (10:00→10:25): net 1500 → rem 1320 → BACHE.
    assert.deepEqual(totals, {
      count: 2,
      excessCount: 0,
      bacheCount: 2,
      seconds: 1200 + 1320,
      bacheSeconds: 1200 + 1320,
      excessNetSeconds: 0,
      offPeriodSeconds: 0,
    })
    assert.equal(
      totals!.seconds,
      totals!.bacheSeconds + totals!.excessNetSeconds + totals!.offPeriodSeconds,
    )
    // La ventana inter del lote se publica finish→finish (no el start).
    const served = view.gapDetails.get(memberId)?.get(DAY) ?? []
    assert.ok(
      served.some((gap) => gap.from === `${DAY} 10:05:00` && gap.to === `${DAY} 10:25:00` && gap.seconds === 1200),
      "el overlap conserva la ventana finish→finish de 20 min",
    )
  })

  it("el diálogo PM (computeBacheWindows) sigue listando el inter del lote", () => {
    const windows = computeBacheWindows(
      [
        { start: `${DAY} 10:00:00`, end: `${DAY} 10:05:00` },
        { start: `${DAY} 10:00:00`, end: `${DAY} 10:25:00` },
      ],
      "m1",
      0,
      new Map(),
    )
    assert.equal(windows.length, 1)
    assert.equal(windows[0]!.from, "10:05")
    assert.equal(windows[0]!.to, "10:25")
    assert.equal(windows[0]!.minutes, 20)
  })

  it("el diálogo PM NO lista ventanas para filas que se tocan", () => {
    const windows = computeBacheWindows(
      [
        { start: `${DAY} 10:00:00`, end: `${DAY} 10:40:00` },
        { start: `${DAY} 10:40:00`, end: `${DAY} 11:00:00` },
      ],
      "m1",
      0,
      new Map(),
    )
    assert.deepEqual(windows, [], "el contacto da 0 s: no es bache en ninguna superficie")
  })
})

describe("gaps inter de ancho cero y sub-tolerancia siguen ignorados", () => {
  it("contacto + fila corta: solo cuenta el remanente de la fila larga", async () => {
    await seedUser()
    const memberId = await seedMember()
    // Fila A 10:00→10:20 (net 1200 → rem 1020 bache); la fila B PEGADA es de
    // 60 s (rem −120 → ignorada). El inter de contacto es 0.
    const taskId = await seedTask(memberId, [
      { from: "10:00:00", to: "10:20:00" },
      { from: "10:20:00", to: "10:21:00" },
    ])

    const { totals } = await viewTotals(taskId, memberId)
    assert.deepEqual(totals, {
      count: 1,
      excessCount: 0,
      bacheCount: 1,
      seconds: 1020,
      bacheSeconds: 1020,
      excessNetSeconds: 0,
      offPeriodSeconds: 0,
    })
  })

  it("inter sub-tolerancia (G = M) y micro: ni bache ni exceso", async () => {
    await seedUser()
    const memberId = await seedMember()
    // Inter 10:20→10:23 = 180 s = M exactamente (la regla es `G <= M` es
    // transición normal) y 10:26→10:29 = 180 s. Fila A 10:00→10:20 = 1200 net
    // → rem 1020 bache; las otras dos filas son ≤ M (sin remanente).
    const taskId = await seedTask(memberId, [
      { from: "10:00:00", to: "10:20:00" },
      { from: "10:23:00", to: "10:26:00" },
      { from: "10:29:00", to: "10:31:00" },
    ])

    const { view, totals } = await viewTotals(taskId, memberId)
    assert.deepEqual(totals, {
      count: 1,
      excessCount: 0,
      bacheCount: 1,
      seconds: 1020,
      bacheSeconds: 1020,
      excessNetSeconds: 0,
      offPeriodSeconds: 0,
    })
    assert.equal(view.gapDetails.get(memberId)?.get(DAY), undefined, "ningún inter >= 10 min")
  })
})
