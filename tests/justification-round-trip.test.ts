/**
 * Round trip de la JUSTIFICACIÓN end-to-end (auditoría 2026-09-30).
 *
 * Fija el ciclo completo — crear → listar → descontar → anular → re-listar —
 * sobre una BD real (temp-file libsql, `tests/helpers/db`), para las TRES
 * superficies de ancla que conviven con el modelo "bache overtime in-tarea":
 *
 *  1. Ventana INTRA de bache: `from/to` = el SPAN de la fila de planilla, pero
 *     `seconds` = el REMANENTE `net − M` (M = `task.max_gap_toleranceSeconds`).
 *     La ventana es MÁS ANCHA que los segundos que justifica: es la regresión
 *     que hay que fijar con aritmética explícita.
 *  2. Ventana INTER de bache (`G >= 600`): `from/to` = el hueco, `seconds` = `G`.
 *  3. Cortito (exceso por período): ancla propia `(task, member, fecha,
 *     período)` con el clamp O2 `min(pedido, bucket)`.
 *
 * Invariantes fijados acá:
 * - Lo que el supervisor marca es EXACTAMENTE lo que queda registrado en
 *   `gap_justifications.minutes` (ni más ni menos).
 * - El descuento nunca supera el neto de la ventana (para el intra, el neto
 *   discountable es el REMANENTE, no el span de la fila).
 * - Los parciales APILAN (regla R-STACK "Se/The R-STACK: multiple active rows
 *   on the same key ADD UP") y anular uno NO pone en cero a los demás.
 * - Una justificación huérfana (su ventana dejó de ser bache) se ve, se anula
 *   y NO suma a ningún total.
 * - Reenviar un pedido que excede el pendiente se RECHAZA (sin fila duplicada).
 * - `pendingMinutes` nunca es negativo y nunca es > 100 % del neto.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { createGapJustificationCore, voidGapJustificationCore } from "@/lib/actions/gap-justifications-core"
import { createJustification, listActiveForTaskMember } from "@/lib/db/repos/gap-justifications"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, listAllSheetRows } from "@/lib/db/repos/task-sheets"
import {
  bacheMinutes,
  formatBacheMinutes,
  justifiedBacheSecondsOf,
  netMinutesOfWindowHM,
  pendingTaskDayLibres,
} from "@/lib/domain/baches"
import { justifiedGapViewKey, normalizeGapHM } from "@/lib/domain/gap-justification-keys"
import { buildUnifiedDayTimeline } from "@/lib/domain/seguimiento"
import {
  buildTaskWindows,
  getTaskSheetView,
  invalidateTaskSheetDerivedCache,
} from "@/lib/services/task-sheets"
import { timelinePauseReconcile } from "@/components/feature/seguimiento/member-timeline"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-30"
/** M del modelo (M6 = 180 s). */
const M = 180
const SUP = "user-sup"
const PM = "user-pm"
const SUPERVISOR = { userId: SUP, role: "supervisor" as const }

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUsers(): Promise<void> {
  const now = new Date().toISOString()
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, 'sup', 'hash', 'supervisor', 'M6', ?)",
    args: [SUP, now],
  })
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, 'pm', 'hash', 'pm', ?)",
    args: [PM, now],
  })
}

type Span = { from: string; to: string }

let seq = 0

/**
 * Miembro de la célula M6 (owner = supervisor `user-sup`) + tarea con
 * `maxGapToleranceSeconds = M` y las filas pedidas.
 */
async function seedFixture(spans: Span[]): Promise<{ taskId: string; memberId: string }> {
  await seedUsers()
  const memberId = (
    await insertMember(SUP, {
      name: "Ana Perez",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
  ).id
  seq += 1
  const task = await insertTask(PM, {
    title: `Round trip ${seq}`,
    sheetUrl: `https://docs.google.com/spreadsheets/d/round-trip-${seq}/edit?gid=0`,
    maxGapToleranceSeconds: M,
  })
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
  return { taskId: task.id, memberId }
}

/** Minutos de la fila tal como quedaron en BD (la verdad del registro). */
async function storedMinutes(taskId: string, memberId: string): Promise<number[]> {
  const rows = await listActiveForTaskMember(taskId, memberId, DAY, DAY)
  return rows.map((row) => Number(row.minutes)).sort((a, b) => a - b)
}

async function windowsOf(taskId: string, memberId: string) {
  const result = await getBacheWindowsCore(taskId, memberId, DAY, DAY, SUPERVISOR)
  if (!result.ok) throw new Error(`getBacheWindowsCore: ${result.error}`)
  return result.data
}

/**
 * Timeline unificada del miembro con las ventanas del server ya deduplicadas y
 * las justificaciones activas del (task, member, día) — el mismo insumo que
 * pasan `buildSheetRangeReport` (`justifiedKeys`) y `getMemberDayTimeline`.
 */
async function timelineOf(taskId: string, memberId: string) {
  const rows = (await listAllSheetRows(taskId)).filter((row) => row.memberId === memberId)
  const windows = buildTaskWindows(rows).get(memberId)?.get(DAY) ?? []
  const actives = await listActiveForTaskMember(taskId, memberId, DAY, DAY)
  const keys = new Set(actives.map((row) => justifiedGapViewKey(DAY, row.windowFrom, row.windowTo)))
  return buildUnifiedDayTimeline(
    { sheetTasks: [{ taskId, taskTitle: "Round trip", windows, maxToleranceSeconds: M }] },
    keys.size > 0 ? { date: DAY, justifiedKeys: keys } : undefined,
  )
}

// ---------------------------------------------------------------------------
// 1. Ventana INTRA de bache (span de la fila, segundos = remanente `net − M`)
// ---------------------------------------------------------------------------

describe("round trip · ventana INTRA de bache (from/to = span, seconds = net − M)", () => {
  /**
   * Aritmética (M = 180 s):
   * - Fila 09:00→09:30: 1800 s netos (no cruza almuerzo ni break) → remanente
   *   1800 − 180 = 1620 s → ≥ 600 → BACHE INTRA.
   * - Fila 09:31→09:36: 300 s netos → remanente 120 s → cortito (bucket).
   * - Hueco inter 09:30→09:31 = 60 s ≤ M → transición normal, no aporta.
   *
   * La ventana del modal es `09:00–09:30` (el SPAN, 30 min netos) pero sus
   * minutos canónicos son `bacheMinutes(1620) = 27`. O sea: el neto
   * DISCOUNTABLE de la ventana es 27, NO los 30 del span.
   */
  const SPANS: Span[] = [
    { from: "09:00:00", to: "09:30:00" },
    { from: "09:31:00", to: "09:36:00" },
  ]

  it("el header de planilla descuenta la ventana intra (término bache == pausaTotals)", async () => {
    const { taskId, memberId } = await seedFixture(SPANS)
    // El header de `/tasks/[id]` cuenta el intra en `pauseTotals.bacheSeconds`
    // pero su término justificado se armaba SOLO con `gapDetails` (extracción
    // INTER): sin las ventanas intra el chip nunca lo descontaba, y el modal
    // decía "0 pendientes" mientras el chip pedía 27′.
    invalidateTaskSheetDerivedCache(taskId)
    const view = await getTaskSheetView({ id: PM, role: "pm" as const }, taskId, null, { desde: DAY, hasta: DAY })
    const counted = view.pauseTotals?.get(memberId)?.get(DAY)
    assert.ok(counted, "el header del día existe")
    const intraWindows = view.intraBacheWindows?.get(memberId)?.get(DAY) ?? []
    assert.equal(intraWindows.length, 1, "la vista expone la ventana intra para el descuento")
    assert.deepEqual(
      { from: normalizeGapHM(intraWindows[0]!.from), to: normalizeGapHM(intraWindows[0]!.to), seconds: intraWindows[0]!.seconds },
      { from: "09:00", to: "09:30", seconds: 1620 },
      "la ventana intra viaja con el remanente (1620 s), no el span (1800 s)",
    )

    const justifiedMinutes = new Map([[justifiedGapViewKey(DAY, "2026-09-30 09:00:00", "2026-09-30 09:30:00"), 27]])
    const justifiedBacheSeconds = justifiedBacheSecondsOf(
      [
        ...(view.gapDetails.get(memberId)?.get(DAY) ?? []).map((gap) => ({
          seconds: gap.seconds,
          covered: (gap.coveredBy?.length ?? 0) > 0,
          justifiedMinutes: justifiedMinutes.get(justifiedGapViewKey(DAY, gap.from, gap.to)) ?? 0,
        })),
        ...intraWindows.map((gap) => ({
          seconds: gap.seconds,
          covered: (gap.coveredBy?.length ?? 0) > 0,
          justifiedMinutes: justifiedMinutes.get(justifiedGapViewKey(DAY, gap.from, gap.to)) ?? 0,
          alreadyNetted: true,
        })),
      ],
      M,
    )
    assert.equal(justifiedBacheSeconds, 1620, "el header descuenta los 27′ justificados del intra")
    const pending = pendingTaskDayLibres(counted, justifiedBacheSeconds, 0)
    assert.equal(pending.pendingBacheSeconds, 0, "no queda pendiente de bache")
    assert.equal(pending.pendingExcessSeconds, 120, "el cortito sigue pendiente")
    assert.equal(
      pending.pendingLibresSeconds,
      counted.seconds - pending.justifiedTotalSeconds,
      "pendientes == contados − justificados",
    )

    // Sin justificar, el intra sigue íntegro (el descuento es el delta, no un
    // cambio de base).
    const beforeJustify = pendingTaskDayLibres(counted, 0, 0)
    assert.equal(beforeJustify.pendingBacheSeconds, 1620, "sin justificar el bache está completo")
    assert.equal(beforeJustify.pendingLibresSeconds, counted.seconds)
  })

  it("el neto del span (30′) NO es el tope justificable: el tope es el remanente (27′)", async () => {
    const { taskId, memberId } = await seedFixture(SPANS)
    const { windows } = await windowsOf(taskId, memberId)
    const intra = windows.find((w) => w.kind === "self")
    assert.ok(intra, "el modal lista la ventana intra")
    assert.deepEqual({ from: intra.from, to: intra.to, minutes: intra.minutes }, { from: "09:00", to: "09:30", minutes: 27 })
    // El span sí tiene 30′ netos: por eso el tope NO puede derivarse del span.
    assert.equal(netMinutesOfWindowHM("09:00", "09:30"), 30, "el span tiene 30′ netos")
    assert.equal(intra.minutes, bacheMinutes(1620), "pero el bache son 27′ (el remanente)")
    assert.equal(intra.pendingMinutes, 27, "pendiente = neto del bache (27′)")
    assert.equal(intra.canJustify, true)

    // 30′ = el neto del SPAN: el guard tiene que RECHAZARLO (o al menos no
    // dejar un registro de 30′ sobre un bache de 27′).
    const over = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DAY,
      windowFrom: "09:00",
      windowTo: "09:30",
      minutes: 30,
      motive: "Intento sobre el span completo",
    })
    if (over.ok) {
      assert.deepEqual(
        await storedMinutes(taskId, memberId),
        [27],
        "el registro nunca puede superar el remanente (27′), aunque se pida el span (30′)",
      )
    }
    const after = await windowsOf(taskId, memberId)
    const stillOpen = after.windows.find((w) => w.kind === "self")!
    assert.ok(stillOpen.pendingMinutes >= 0, "pending nunca negativo")
    assert.ok(
      after.windows.every((w) => w.justifiedMinutes <= w.minutes),
      "justifiedMinutes nunca supera los minutos del bache",
    )
  })

  it("crear → listar → descontar → anular → re-listar: el registro y el descuento cierran", async () => {
    const { taskId, memberId } = await seedFixture(SPANS)

    // 1) Crear por el core (el mismo guard que usa el server action).
    const created = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DAY,
      windowFrom: "09:00",
      windowTo: "09:30",
      minutes: 27,
      motive: "Reunión de seguimiento",
      link: "https://docs.test/acta",
    })
    assert.ok(created.ok, "el supervisor dueño crea la justificación")
    if (!created.ok) return

    // 2) Lo que se pidió es EXACTAMENTE lo que quedó registrado.
    assert.equal(created.data.minutes, 27, "minutos pedidos = minutos guardados")
    assert.equal(created.data.windowFrom, "09:00")
    assert.equal(created.data.windowTo, "09:30")
    assert.equal(created.data.anchorKind, "window")
    assert.deepEqual(await storedMinutes(taskId, memberId), [27])

    // 3) Listar: la ventana matchea por clave y queda 100 % justificada.
    const listed = await windowsOf(taskId, memberId)
    const intra = listed.windows.find((w) => w.kind === "self")!
    assert.equal(intra.justification?.id, created.data.id, "el match es por la MISMA ventana")
    assert.equal(intra.justification?.motive, "Reunión de seguimiento")
    assert.equal(intra.justifiedMinutes, 27)
    assert.equal(intra.pendingMinutes, 0, "sin resto: 27 − 27")
    assert.equal(intra.canJustify, false, "sin resto no se puede volver a justificar")
    assert.equal(intra.canVoid, true, "el autor puede anular")
    assert.deepEqual(intra.voidedJustifications, [])

    // 4) Un pedido que excede el pendiente se RECHAZA y no duplica filas.
    const duplicate = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DAY,
      windowFrom: "09:00",
      windowTo: "09:30",
      minutes: 5,
      motive: "Doble clic",
    })
    assert.equal(duplicate.ok, false, "una ventana totalmente justificada no admite otro pedido")
    assert.deepEqual(await storedMinutes(taskId, memberId), [27], "sigue UNA sola fila")

    // 5) Anular.
    const voided = await voidGapJustificationCore(SUP, created.data.id)
    assert.ok(voided.ok, "el autor anula")

    // 6) Re-listar: la ventana vuelve a estar pendiente y la anulada queda registrada.
    const reListed = await windowsOf(taskId, memberId)
    const back = reListed.windows.find((w) => w.kind === "self")!
    assert.equal(back.justification, null, "la anulada no muestra motivo activo")
    assert.equal(back.justifiedMinutes, 0)
    assert.equal(back.pendingMinutes, 27, "vuelve el remanente completo")
    assert.equal(back.canJustify, true)
    assert.equal(back.canVoid, false, "sin activas no hay nada que anular")
    assert.equal(back.voidedJustifications.length, 1, "la anulada queda como trazo auditable")
    assert.equal(back.voidedJustifications[0]!.id, created.data.id)
    assert.deepEqual(await storedMinutes(taskId, memberId), [], "anulada = fuera de las activas")
    assert.equal(formatBacheMinutes(back.minutes * 60), "27 min", "el bache sigue siendo 27′")
  })

  it("la timeline unificada descuenta la ventana intra justificada (mismo término que el modal)", async () => {
    const { taskId, memberId } = await seedFixture(SPANS)
    await createJustification({
      taskId,
      memberId,
      gapDate: DAY,
      windowFrom: "09:00",
      windowTo: "09:30",
      minutes: 27,
      motive: "Reunión de seguimiento",
      authorUserId: SUP,
    })

    const timeline = await timelineOf(taskId, memberId)
    const intraGap = timeline.gaps.find(
      (gap) => gap.kind === "self" && gap.fromIso.startsWith(`${DAY}T12:00`),
    )
    assert.ok(intraGap, "el remanente intra viaja como gap `kind: self` de la timeline")
    assert.equal(intraGap.seconds, 1620, "el gap lleva el remanente (net − M), no el span")
    assert.equal(intraGap.justified, true, "la ventana intra justificada se pinta justificada")

    const r = timelinePauseReconcile(timeline, M)
    assert.equal(r.counted.bacheSeconds, 1620, "el término bache del día es el remanente")
    assert.equal(r.justifiedBacheSeconds, 1620, "el header descuenta la justificación de la ventana intra")
    assert.equal(r.pendingBacheSeconds, 0, "no queda pendiente de bache")
    assert.equal(r.pendingExcessSeconds, 120, "el cortito sigue pendiente (no se justifica por ventana)")
    assert.equal(
      r.pendingCountedSeconds,
      r.counted.seconds - r.justifiedTotalSeconds,
      "pendientes == contados − justificados",
    )
  })
})

// ---------------------------------------------------------------------------
// 2. Ventana INTER de bache
// ---------------------------------------------------------------------------

describe("round trip · ventana INTER de bache", () => {
  /**
   * Aritmética (M = 180 s):
   * - Fila 10:00→10:05 (300 s netos) → remanente 120 s → cortito, NO ventana.
   * - Hueco 10:05→10:25 = 1200 s netos ≥ 600 → BACHE INTER de 20′.
   * - Fila 10:25→10:30 (300 s netos) → remanente 120 s → cortito.
   * El neto de la ventana INTER (`10:05–10:25`) = 1200 s = 20′ y coincide con
   * sus segundos: acá el span SÍ es el neto discountable (el remanente `− M`
   * es solo del intra).
   */
  const SPANS: Span[] = [
    { from: "10:00:00", to: "10:05:00" },
    { from: "10:25:00", to: "10:30:00" },
  ]

  it("parciales apilados suman; anular uno NO pone en cero al otro", async () => {
    const { taskId, memberId } = await seedFixture(SPANS)
    const base = await windowsOf(taskId, memberId)
    const inter = base.windows.find((w) => w.kind === undefined || w.kind === "gap")!
    assert.deepEqual({ from: inter.from, to: inter.to, minutes: inter.minutes }, { from: "10:05", to: "10:25", minutes: 20 })
    assert.equal(inter.pendingMinutes, 20)

    const first = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DAY,
      windowFrom: "10:05",
      windowTo: "10:25",
      minutes: 12,
      motive: "Bloque de código",
    })
    assert.ok(first.ok)
    if (!first.ok) return

    // 12/20: parcial, sigue accionable.
    const partial = await windowsOf(taskId, memberId)
    const p = partial.windows.find((w) => w.from === "10:05")!
    assert.equal(p.justifiedMinutes, 12)
    assert.equal(p.pendingMinutes, 8, "el resto sigue pendiente (parcial ≠ cerrada)")
    assert.equal(p.canJustify, true, "un parcial sigue accionable")

    // El guard rechaza un pedido mayor que el resto (no clampa en silencio).
    const tooMuch = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DAY,
      windowFrom: "10:05",
      windowTo: "10:25",
      minutes: 15,
      motive: "Excede el resto",
    })
    assert.equal(tooMuch.ok, false, "no se puede pedir más que el pendiente")

    const second = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DAY,
      windowFrom: "10:05",
      windowTo: "10:25",
      minutes: 8,
      motive: "Cierre del bloque",
    })
    assert.ok(second.ok)
    if (!second.ok) return

    // Apiladas: 12 + 8 = 20 → total, sin filas huérfanas.
    const full = await windowsOf(taskId, memberId)
    const f = full.windows.find((w) => w.from === "10:05")!
    assert.equal(f.justifications.length, 2, "las dos filas activas se apilan en la ventana")
    assert.equal(f.justifiedMinutes, 20, "R-STACK: 12 + 8 = 20")
    assert.equal(f.pendingMinutes, 0)
    assert.equal(f.canJustify, false)
    assert.deepEqual(await storedMinutes(taskId, memberId), [8, 12])

    // Anular UNA deja viva la otra.
    const voided = await voidGapJustificationCore(SUP, second.data.id)
    assert.ok(voided.ok)
    const afterVoid = await windowsOf(taskId, memberId)
    const v = afterVoid.windows.find((w) => w.from === "10:05")!
    assert.equal(v.justifications.length, 1, "la otra fila sigue activa")
    assert.equal(v.justifiedMinutes, 12, "anular una NO pone en cero a las demás")
    assert.equal(v.pendingMinutes, 8)
    assert.equal(v.canJustify, true, "vuelve a haber resto accionable")
    assert.deepEqual(await storedMinutes(taskId, memberId), [12])
  })
})

// ---------------------------------------------------------------------------
// 3. Cortito (exceso por período, ancla propia + clamp O2)
// ---------------------------------------------------------------------------

describe("round trip · cortito (exceso por período, clamp O2)", () => {
  /**
   * Aritmética (M = 180 s): dos filas de 5 min (300 s netos cada una) con un
   * hueco inter de 60 s (10:05→10:06), que queda POR DEBAJO de M → transición
   * normal, no aporta. Cada fila deja remanente 300 − 180 = 120 s → cortito.
   * Bucket de la mañana = 120 + 120 = 240 s = 4′.
   * El cortito NO tiene ventana: se justifica por PERÍODO con el clamp O2
   * `min(pedido, bucket)`.
   */
  const SPANS: Span[] = [
    { from: "10:00:00", to: "10:05:00" },
    { from: "10:06:00", to: "10:11:00" },
  ]

  it("el bucket descuenta del término de exceso y el clamp tops al acumulado", async () => {
    const { taskId, memberId } = await seedFixture(SPANS)
    const base = await windowsOf(taskId, memberId)
    assert.deepEqual(base.windows, [], "un cortito NO es una ventana justificable")
    const bucket = base.excess.find((item) => item.period === "morning")!
    assert.ok(bucket, "el cortito de la mañana es un bucket de exceso")
    assert.equal(bucket.seconds, 240, "el bucket = 120 + 120 s (los dos remanentes)")
    assert.equal(bucket.justifiedMinutes, 0)
    assert.equal(bucket.pendingMinutes, 4, "bacheMinutes(240) = 4′ pendientes")
    assert.equal(bucket.canJustify, true)

    // 5′ sobre un bucket de 4′: el clamp O2 persiste min(pedido, bucket) = 4′.
    const created = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DAY,
      anchorKind: "excess",
      excessPeriod: "morning",
      minutes: 5,
      motive: "Revisión de casos",
    })
    assert.ok(created.ok, "el cortito se justifica por período")
    if (!created.ok) return
    assert.equal(created.data.minutes, 4, "el clamp O2 persiste min(pedido, bucket) = 4′")
    assert.equal(created.data.anchorKind, "excess")
    assert.equal(created.data.excessPeriod, "morning")
    assert.equal(created.data.excessDate, DAY, "el ancla del exceso es la fecha + período")

    // Listar: el bucket queda sin pendiente y no admite otro pedido.
    const listed = await windowsOf(taskId, memberId)
    const after = listed.excess.find((item) => item.period === "morning")!
    assert.equal(after.justifiedMinutes, 4)
    assert.equal(after.pendingMinutes, 0)
    assert.equal(after.canJustify, false)
    assert.equal(after.canVoid, true, "el autor puede anular")
    assert.equal(after.justifications.length, 1)

    const extra = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DAY,
      anchorKind: "excess",
      excessPeriod: "morning",
      minutes: 1,
      motive: "Doble clic",
    })
    assert.equal(extra.ok, false, "un período totalmente justificado no admite otro pedido")

    const voided = await voidGapJustificationCore(SUP, created.data.id)
    assert.ok(voided.ok)
    const reverted = await windowsOf(taskId, memberId)
    const back = reverted.excess.find((item) => item.period === "morning")!
    assert.equal(back.justifiedMinutes, 0, "anulada: el bucket vuelve a estar íntegro")
    assert.equal(back.pendingMinutes, 4)
    assert.equal(back.canJustify, true)
    assert.equal(back.canVoid, false)
  })
})

// ---------------------------------------------------------------------------
// 4. Huérfanas
// ---------------------------------------------------------------------------

describe("round trip · justificación huérfana", () => {
  it("se ve, se anula y NO suma a ningún total", async () => {
    const { taskId, memberId } = await seedFixture([
      { from: "09:00:00", to: "09:05:00" },
      { from: "09:05:00", to: "09:10:00" },
    ])
    // Ventana que NO es bache (5′): la fila queda huérfana al instante.
    const created = await createJustification({
      taskId,
      memberId,
      gapDate: DAY,
      windowFrom: "15:00",
      windowTo: "15:20",
      minutes: 20,
      motive: "Quedó de una versión anterior",
      authorUserId: SUP,
    })

    const listed = await windowsOf(taskId, memberId)
    assert.equal(listed.orphanJustifications.length, 1, "la justificación huérfana se lista aparte")
    const orphan = listed.orphanJustifications[0]!
    assert.equal(orphan.id, created.id)
    assert.deepEqual({ from: orphan.from, to: orphan.to, minutes: orphan.minutes }, { from: "15:00", to: "15:20", minutes: 20 })
    assert.equal(orphan.canVoid, true, "su autor la puede anular")
    assert.equal(
      listed.totalMinutes,
      listed.windows.reduce((sum, w) => sum + w.minutes, 0),
      "la huérfana NO suma al total de ventanas",
    )
    assert.ok(
      listed.windows.every((w) => w.justifiedMinutes === 0),
      "ninguna ventana queda descontada por una huérfana",
    )

    // La PM (sin sesión) la ve pero no la puede anular.
    const asReader = await getBacheWindowsCore(taskId, memberId, DAY, DAY, null)
    assert.ok(asReader.ok)
    if (asReader.ok) {
      assert.equal(asReader.data.orphanJustifications.length, 1)
      assert.equal(asReader.data.orphanJustifications[0]!.canVoid, false, "la PM es read-only")
    }

    const voided = await voidGapJustificationCore(SUP, created.id)
    assert.ok(voided.ok, "el autor anula la huérfana")
    assert.deepEqual(await windowsOf(taskId, memberId).then((d) => d.orphanJustifications), [])
  })
})
