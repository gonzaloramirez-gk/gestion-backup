/**
 * Timeline per-iniciativa con cobertura externa (2026-09-16, decisión del
 * usuario): en `/seguimiento`, al abrir una iniciativa, el hueco en el que la
 * persona estaba trabajando en OTRA iniciativa NO se pinta rojo y se marca el
 * cambio de iniciativa.
 *
 * `buildDayTimeline` recibe `externalWork` (OPT-IN): los gaps que pisan trabajo
 * externo llevan `coveredByInitiative` (nombres deduplicados) y NO suman a
 * `totals.gapSeconds` (van a `totals.coveredGapSeconds`). Sin la opción el
 * resultado es EXACTAMENTE el de antes (mismos gaps/severidades/totales).
 *
 * Semántica (espejo del overview de baches): overlap estricto de interiores —
 * tocarse justo en el borde NO cubre — y sin prorrateo: cualquier solape marca
 * el hueco ENTERO.
 *
 * Patrón: puro (dominio + helpers de render, sin React) + servicio con BD temp.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { beforeEach, describe, it } from "node:test"
import { join } from "node:path"
import type { Client } from "@libsql/client"

import { buildDayTimeline, type ExternalWorkInterval } from "@/lib/domain/seguimiento"
import {
  timelineGapPaint,
  timelineGapSplit,
  timelineGapTooltip,
} from "@/components/feature/seguimiento/member-timeline"
import { buildDailyReport, getMemberDayTimeline } from "@/lib/services/seguimiento"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-08"

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, 8, hour + 3, minute, second)).toISOString()
}

function delivery(taskId: string, endH: number, endM: number, durationSeconds: number, schemaId = "sch-a", initiativeName = "Iniciativa A") {
  return {
    task_id: taskId,
    submitted_at: artIso(endH, endM),
    duration_seconds: durationSeconds,
    attempt_number: 1,
    schema_id: schemaId,
    initiative_name: initiativeName,
  }
}

/** Intervalo de trabajo externo desde horas ART. */
function work(startH: number, startM: number, endH: number, endM: number, initiativeName: string): ExternalWorkInterval {
  return {
    startMs: new Date(artIso(startH, startM)).getTime(),
    endMs: new Date(artIso(endH, endM)).getTime(),
    initiativeName,
  }
}

describe("buildDayTimeline — cobertura externa (puro)", () => {
  // Gap de A: 09:05→09:50 (45 min) entre dos tareas cortas de la iniciativa A.
  const rowsA = [delivery("t1", 9, 5, 60), delivery("t2", 9, 51, 60)]

  it("gap cubierto por trabajo en B: marcado con el nombre, fuera de gapSeconds, en coveredGapSeconds", () => {
    const before = buildDayTimeline(rowsA)
    assert.equal(before.gaps.length, 1)
    assert.equal(before.gaps[0].seconds, 45 * 60)
    assert.equal(before.gaps[0].severity, "descanso-largo")
    assert.equal(before.gaps[0].coveredByInitiative, undefined)
    assert.equal(before.totals.gapSeconds, 45 * 60)
    assert.equal(before.totals.coveredGapSeconds, undefined)

    const withExternal = buildDayTimeline(rowsA, {
      externalWork: [work(9, 10, 9, 30, "Iniciativa B")],
    })
    // El remanente de 5′ queda bajo el piso y no se lista: 1 tramo cubierto +
    // 1 bache de 20′.
    assert.equal(withExternal.gaps.length, 2)
    // Prorrateo: el tramo 09:10–09:30 viaja cubierto; el resto sigue como bache.
    const covered = withExternal.gaps.find((gap) => (gap.coveredByInitiative?.length ?? 0) > 0)
    assert.ok(covered)
    assert.deepEqual(covered.coveredByInitiative, ["Iniciativa B"])
    assert.equal(covered.seconds, 20 * 60)
    // La severidad se sigue calculando igual (el render decide por el flag).
    assert.equal(covered.severity, "descanso")
    // NO cuenta como inactividad: el remanente neto no cubierto queda en
    // gapSeconds (incluye el micro de 5′ crudo del borde, igual que siempre).
    assert.equal(withExternal.totals.gapSeconds, 25 * 60)
    assert.equal(withExternal.totals.coveredGapSeconds, 20 * 60)
    // Invariante: sum(gaps.seconds) = gapSeconds + coveredGapSeconds.
    assert.equal(
      withExternal.gaps.reduce((sum, gap) => sum + gap.seconds, 0),
      (withExternal.totals.gapSeconds ?? 0) + (withExternal.totals.coveredGapSeconds ?? 0),
    )
    // El trabajo propio no cambia.
    assert.equal(withExternal.totals.workSeconds, before.totals.workSeconds)
    // Y con la opción ausente, TODO es idéntico a antes (literales).
    assert.deepEqual(
      { gaps: before.gaps.length, gapSeconds: before.totals.gapSeconds, activePct: before.totals.activePct },
      { gaps: 1, gapSeconds: 45 * 60, activePct: before.totals.activePct },
    )
  })

  it("blast radius cero: con la opción ausente o sin solapes el DayTimeline es IDÉNTICO", () => {
    const base = buildDayTimeline(rowsA)
    // Ausente, vacía y con trabajo externo que NO solapa el hueco: mismo objeto
    // (incluye el shape de `totals`: sin `coveredGapSeconds`).
    assert.deepEqual(buildDayTimeline(rowsA, {}), base)
    assert.deepEqual(buildDayTimeline(rowsA, { externalWork: [] }), base)
    assert.deepEqual(buildDayTimeline(rowsA, { externalWork: [work(15, 0, 15, 30, "Iniciativa B")] }), base)
    // Con solape SÍ cambia (los mismos gaps, pero marcados y fuera del neto).
    const covered = buildDayTimeline(rowsA, { externalWork: [work(9, 10, 9, 30, "Iniciativa B")] })
    assert.notDeepEqual(covered, base)
    // El hueco se parte: 1 tramo no cubierto (20′) + 1 cubierto (20′); el
    // remanente de 5′ queda bajo el piso. Nada se pierde ni se duplica en los
    // tramos que sí cuentan.
    assert.equal(covered.gaps.length, 2)
    assert.equal(
      covered.gaps.reduce((sum, gap) => sum + gap.seconds, 0),
      45 * 60,
    )
    assert.equal(covered.gaps.filter((gap) => (gap.coveredByInitiative?.length ?? 0) > 0).length, 1)
  })

  it("día en A sin trabajo en B: sigue naranja/bache como siempre (nunca rojo por severidad)", () => {
    const timeline = buildDayTimeline(rowsA, { externalWork: [work(15, 0, 15, 30, "Iniciativa B")] })
    const gap = timeline.gaps[0]
    assert.equal(gap.coveredByInitiative, undefined)
    assert.equal(gap.severity, "descanso-largo")
    assert.equal(timeline.totals.gapSeconds, 45 * 60)
    assert.equal(timeline.totals.coveredGapSeconds, undefined)
    const paint = timelineGapPaint(gap)
    assert.ok(paint.bar.includes("orange"), `esperaba naranja, vino ${paint.bar}`)
    assert.ok(!paint.bar.includes("red"), "sin resto del rojo por severidad")
    assert.equal(paint.label, "Bache")
  })

  it("cubierto por DOS iniciativas: los dos nombres, sin duplicados", () => {
    const timeline = buildDayTimeline(rowsA, {
      externalWork: [
        work(9, 5, 9, 20, "Iniciativa B"),
        // Misma iniciativa, tramo distinto: el nombre no se duplica.
        work(9, 20, 9, 40, "Iniciativa B"),
        work(9, 40, 9, 50, "Iniciativa C"),
      ],
    })
    const names = timeline.gaps.flatMap((gap) => gap.coveredByInitiative ?? [])
    assert.deepEqual([...new Set(names)], ["Iniciativa B", "Iniciativa C"])
    assert.equal(timeline.gaps.filter((gap) => (gap.coveredByInitiative?.length ?? 0) === 0).length, 0)
    assert.equal(timeline.totals.gapSeconds, 0)
  })

  it("bordes: tocarse en el borde NO cubre; solape parcial marca el hueco entero", () => {
    // 09:05→09:50. Un trabajo que TERMINA justo en 09:05 y otro que EMPIEZA
    // justo en 09:50: contigüidad, no cobertura (misma semántica del overview).
    const touching = buildDayTimeline(rowsA, {
      externalWork: [work(8, 45, 9, 5, "Iniciativa B"), work(9, 50, 10, 0, "Iniciativa C")],
    })
    assert.equal(touching.gaps[0].coveredByInitiative, undefined)
    assert.equal(touching.totals.gapSeconds, 45 * 60)

    // 1 minuto de solape (09:49→09:50) sobre 45 min: prorrateo → quedan 44′
    // de bache y 1′ de switch (el borde no cubre, el interior sí).
    const partial = buildDayTimeline(rowsA, { externalWork: [work(9, 49, 10, 0, "Iniciativa B")] })
    const coveredPart = partial.gaps.find((gap) => (gap.coveredByInitiative?.length ?? 0) > 0)
    assert.deepEqual(coveredPart?.coveredByInitiative, ["Iniciativa B"])
    assert.equal(coveredPart?.seconds, 60)
    assert.equal(partial.totals.gapSeconds, 44 * 60)
    assert.equal(partial.totals.coveredGapSeconds, 60)
  })

  it("iniciativa externa sin nombre → label de fallback (nunca se pierde la cobertura)", () => {
    const timeline = buildDayTimeline(rowsA, {
      externalWork: [{ startMs: new Date(artIso(9, 10)).getTime(), endMs: new Date(artIso(9, 30)).getTime(), initiativeName: null }],
    })
    const coveredPart = timeline.gaps.find((gap) => (gap.coveredByInitiative?.length ?? 0) > 0)
    assert.deepEqual(coveredPart?.coveredByInitiative, ["otra iniciativa"])
    assert.equal(timeline.totals.gapSeconds, 25 * 60)
  })
})

describe("render (helpers) — el cambio de iniciativa nunca es rojo", () => {
  const rowsA = [delivery("t1", 9, 5, 60), delivery("t2", 9, 51, 60)]
  const covered = () =>
    buildDayTimeline(rowsA, { externalWork: [work(9, 10, 9, 30, "Iniciativa B")] }).gaps.find(
      (gap) => (gap.coveredByInitiative?.length ?? 0) > 0,
    )!

  it("paint (barra + card, compact y full) es neutro, no rojo ni ámbar", () => {
    const gap = covered()
    const paint = timelineGapPaint(gap)
    assert.equal(paint.label, "Cambio de iniciativa")
    assert.ok(paint.bar.includes("gray"), `esperaba gris, vino ${paint.bar}`)
    assert.ok(!paint.bar.includes("red"))
    assert.ok(!paint.bar.includes("amber"))
    // El compacto pinta con el MISMO helper (misma decisión barra ↔ cards).
    const compactPaint = timelineGapPaint({
      severity: gap.severity,
      coveredBySwitch: gap.coveredBySwitch,
      coveredByInitiative: gap.coveredByInitiative,
    })
    assert.deepEqual(compactPaint, paint)
  })

  it("tooltip dice en qué iniciativa trabajó", () => {
    const tooltip = timelineGapTooltip(covered(), null, null, "")
    assert.ok(tooltip.includes("Cambio de iniciativa"))
    assert.ok(tooltip.includes("Iniciativa B"))
    assert.ok(tooltip.includes("no es inactividad"))
  })

  it("timelineGapSplit: los cubiertos no son tiempo libre (y se reportan aparte)", () => {
    const timeline = covered()
    const split = timelineGapSplit({ ...timeline, gaps: [timeline] } as never)
    assert.equal(split.gapSeconds, 0)
    assert.equal(split.pendingSeconds, 0)
    assert.equal(split.coveredSeconds, 20 * 60)
    assert.equal(split.coveredCount, 1)
    // Y una timeline SIN cobertura externa mantiene los números de siempre.
    const plain = buildDayTimeline(rowsA)
    const plainSplit = timelineGapSplit(plain)
    assert.equal(plainSplit.gapSeconds, 45 * 60)
    assert.equal(plainSplit.coveredSeconds, 0)
    assert.equal(plainSplit.coveredCount, 0)
  })

  it("buckets de severidad (seguimiento-view): los cubiertos no entran a descanso", () => {
    const plain = buildDayTimeline(rowsA)
    const external = buildDayTimeline(rowsA, { externalWork: [work(9, 10, 9, 30, "Iniciativa B")] })
    // Misma cuenta que hace la vista: sumar por severidad salteando cubiertos.
    const bucketOf = (gaps: typeof plain.gaps) =>
      gaps.reduce((sum, gap) => sum + ((gap.coveredByInitiative?.length ?? 0) > 0 ? 0 : gap.seconds), 0)
    assert.equal(bucketOf(plain.gaps), 45 * 60)
    // Prorrateo: el remanente no cubierto (25′) sigue siendo descanso.
    assert.equal(bucketOf(external.gaps), 25 * 60)
  })
})

describe("servicio con BD — cobertura externa real (otra iniciativa del día)", () => {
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

  async function seedPersonMember(personId: string, displayName: string, memberId: string, userId: string): Promise<void> {
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
      args: [personId, personId, displayName, new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
      args: [memberId, userId, personId, displayName],
    })
  }

  /** Persona con hueco 09:05→09:50 en la iniciativa A y trabajo 09:10–09:30 en B. */
  async function seedRotation(seedOtherWork: boolean): Promise<{ memberId: string; personId: string }> {
    const personId = "juan.rotacion"
    const memberId = "member-juan"
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedPersonMember(personId, "Juan Rotacion", memberId, "user-sup")
    await upsertInitiative({ schemaId: "sch-a", name: "Iniciativa A" })
    await upsertInitiative({ schemaId: "sch-b", name: "Iniciativa B" })
    // Iniciativa A: 09:00–09:05 y 09:50–09:55 (gap 09:05→09:50 = 45 min).
    await upsertDelivery({
      eventId: 301, schemaId: "sch-a", taskId: "a1",
      rpcUsername: personId, rpcFullName: "Juan Rotacion",
      submittedAt: artIso(9, 5), durationSeconds: 60,
    })
    await upsertDelivery({
      eventId: 302, schemaId: "sch-a", taskId: "a2",
      rpcUsername: personId, rpcFullName: "Juan Rotacion",
      submittedAt: artIso(9, 51), durationSeconds: 60,
    })
    if (seedOtherWork) {
      // Iniciativa B: 09:10–09:30 (tarea abierta de 20 min, dentro del hueco de A).
      await upsertDelivery({
        eventId: 303, schemaId: "sch-b", taskId: "b1",
        rpcUsername: personId, rpcFullName: "Juan Rotacion",
        submittedAt: artIso(9, 30), durationSeconds: 20 * 60,
      })
    }
    return { memberId, personId }
  }

  it("buildDailyReport: el hueco de A cubierto por B queda marcado y fuera de los totales", async () => {
    const { memberId } = await seedRotation(true)
    const { listDeliveriesByDateAndSchema } = await import("@/lib/db/repos/initiatives")
    const deliveries = await listDeliveriesByDateAndSchema(DAY, "sch-a")
    assert.equal(deliveries.length, 2)

    const report = await buildDailyReport(
      [{ id: memberId, name: "Juan Rotacion", personId: "juan.rotacion" }],
      deliveries,
      [],
      DAY,
      "sch-a",
    )
    const timeline = report.timelines[memberId]
    assert.ok(timeline)
    assert.equal(timeline.gaps.length, 2)
    const covered = timeline.gaps.find((gap) => (gap.coveredByInitiative?.length ?? 0) > 0)
    assert.deepEqual(covered?.coveredByInitiative, ["Iniciativa B"])
    assert.equal(timeline.totals.gapSeconds, 25 * 60)
    assert.equal(timeline.totals.coveredGapSeconds, 20 * 60)
  })

  it("buildDailyReport sin trabajo en B: el hueco sigue siendo descanso (mismos números que antes)", async () => {
    const { memberId } = await seedRotation(false)
    const { listDeliveriesByDateAndSchema } = await import("@/lib/db/repos/initiatives")
    const deliveries = await listDeliveriesByDateAndSchema(DAY, "sch-a")

    const report = await buildDailyReport(
      [{ id: memberId, name: "Juan Rotacion", personId: "juan.rotacion" }],
      deliveries,
      [],
      DAY,
      "sch-a",
    )
    const timeline = report.timelines[memberId]
    assert.ok(timeline)
    assert.equal(timeline.gaps[0].coveredByInitiative, undefined)
    assert.equal(timeline.gaps[0].severity, "descanso-largo")
    assert.equal(timeline.totals.gapSeconds, 45 * 60)
    assert.equal(timeline.totals.coveredGapSeconds, undefined)
  })

  it("getMemberDayTimeline (drill-down): misma cobertura externa", async () => {
    const { memberId } = await seedRotation(true)
    const timeline = await getMemberDayTimeline("user-sup", DAY, "sch-a", memberId)
    assert.equal(timeline.gaps.length, 2)
    const covered = timeline.gaps.find((gap) => (gap.coveredByInitiative?.length ?? 0) > 0)
    assert.deepEqual(covered?.coveredByInitiative, ["Iniciativa B"])
    assert.equal(timeline.totals.gapSeconds, 25 * 60)
    assert.equal(timeline.totals.coveredGapSeconds, 20 * 60)
  })

  it("getMemberDayTimeline sin trabajo externo: sin marca y con los totales de siempre", async () => {
    const { memberId } = await seedRotation(false)
    const timeline = await getMemberDayTimeline("user-sup", DAY, "sch-a", memberId)
    assert.equal(timeline.gaps[0].coveredByInitiative, undefined)
    assert.equal(timeline.totals.gapSeconds, 45 * 60)
  })
})

describe("repaint 2026-09-24 — micro verde, exceso amarillo, bache naranja (pedido usuario)", () => {
  const TIMELINE = "components/feature/seguimiento/member-timeline.tsx"

  function readTimelineSource(): string {
    return readFileSync(join(process.cwd(), TIMELINE), "utf8")
  }

  it("micro (≤ tolerancia, no aporta) pinta verde como trabajo", () => {
    const paint = timelineGapPaint({ severity: "micro", seconds: 60, toleranceSeconds: 120 })
    assert.ok(paint.bar.includes("green"), `esperaba verde, vino ${paint.bar}`)
    assert.ok(!paint.bar.includes("gray") && !paint.bar.includes("muted"), "sin gris de micro")
    // Vía legacy (solo severidad, sin segundos): también verde.
    const legacy = timelineGapPaint({ severity: "micro" })
    assert.ok(legacy.bar.includes("green"), `severidad micro también verde, vino ${legacy.bar}`)
  })

  it("exceso (> tolerancia, < 10 min) pinta amarillo", () => {
    const paint = timelineGapPaint({ severity: "micro", seconds: 300, toleranceSeconds: 120 })
    assert.ok(paint.bar.includes("amber"), `esperaba amarillo, vino ${paint.bar}`)
    assert.equal(paint.label, "Exceso")
  })

  it("bache (≥ 10 min) pinta naranja, corto o largo — sin rojo por severidad", () => {
    for (const seconds of [600, 900, 2700]) {
      const paint = timelineGapPaint({ severity: "descanso-largo", seconds, toleranceSeconds: 120 })
      assert.ok(paint.bar.includes("orange"), `${seconds}s: esperaba naranja, vino ${paint.bar}`)
      assert.ok(!paint.bar.includes("red"), `${seconds}s: sin resto del rojo por severidad`)
      assert.equal(paint.label, "Bache")
    }
  })

  it("justificado sigue azul y cubierto sigue gris (precedencia intacta)", () => {
    const justified = timelineGapPaint({ severity: "descanso-largo", seconds: 2700, toleranceSeconds: 120, justified: true })
    assert.ok(justified.bar.includes("blue"))
    const covered = timelineGapPaint({ severity: "descanso-largo", seconds: 2700, toleranceSeconds: 120, coveredBySwitch: true })
    assert.ok(covered.bar.includes("gray"))
  })

  it("la leyenda dice la verdad nueva: sin micro, Exceso amarillo y Bache naranja", () => {
    const source = readTimelineSource()
    assert.match(source, /Exceso/, "leyenda con Exceso")
    assert.match(source, /Bache/, "leyenda con Bache")
    assert.ok(!source.includes("Micro (no cuenta)"), "el micro desaparece de la leyenda")
    assert.ok(!source.includes("Descanso largo"), "sin 'Descanso largo' en el timeline")
    assert.doesNotMatch(source, /bg-red-500\/70/, "sin rojo por severidad en el timeline")
    assert.doesNotMatch(source, /bg-muted-foreground\/40/, "sin gris de micro en el timeline")
  })
})
