/**
 * Adapter planilla → reporte de rango (paridad planilla/plataforma,
 * rework-baches 2026-09-24).
 *
 * Cubre el fold puro `buildSheetRangeReport` (`@/lib/domain/sheet-range-report`):
 * KPIs agregados con la MISMA capa canónica que plataforma
 * (`summarizeBacheTotals`: bache bruto + exceso − justificado), timelines vía
 * el builder unificado, ranking peor-primero y cero-días.
 *
 * Puro, sin DB: fixtures a mano con ventanas "YYYY-MM-DD HH:MM:SS" (hora ART
 * de planilla), fuera de almuerzo/breaks para no partir los gaps.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { buildSheetRangeReport, type SheetReportSource } from "@/lib/domain/sheet-range-report"
import { computeInitiativeDayHeader } from "@/lib/domain/initiative-day-header"
import { justifiedGapViewKey } from "@/lib/domain/gap-justification-keys"

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8")
}

const TASK_ID = "task-m6"
const DAY = "2026-09-24"
const NEXT = "2026-09-25"

function windowOn(day: string, from: string, to: string) {
  return { start: `${day} ${from}`, end: `${day} ${to}` }
}

function baseSource(): SheetReportSource {
  return {
    taskId: TASK_ID,
    taskTitle: "M6",
    members: [
      { memberId: "m1", memberName: "Ana" },
      { memberId: "m2", memberName: "Beto" },
      { memberId: "m3", memberName: "Cora" },
      { memberId: "m4", memberName: "Dora" },
    ],
    doneByMemberDate: new Map([
      ["m1", new Map([[DAY, 5]])],
      ["m2", new Map([[DAY, 3]])],
      ["m4", new Map([[DAY, 2]])],
    ]),
    elapsedByMemberDate: new Map([
      ["m1", new Map([[DAY, { avgSeconds: 120, rows: 5 }]])],
      ["m2", new Map([[DAY, { avgSeconds: 60, rows: 3 }]])],
    ]),
    ultimaByMemberDate: new Map([
      ["m1", new Map([[DAY, `${DAY} 09:16:00`]])],
      ["m2", new Map([[DAY, `${DAY} 09:06:00`]])],
    ]),
    windowsByMemberDate: new Map([
      [
        "m1",
        new Map([
          [
            DAY,
            [windowOn(DAY, "09:00:00", "09:02:00"), windowOn(DAY, "09:14:00", "09:16:00")],
          ],
        ]),
      ],
      [
        "m2",
        new Map([
          [DAY, [windowOn(DAY, "09:00:00", "09:01:00"), windowOn(DAY, "09:05:00", "09:06:00")]],
        ]),
      ],
    ]),
    // Baches canónicos descubiertos (>= 10 min, sin capar): m1 tiene uno de
    // 12 min; m2 solo exceso (su gap de 4 min no es bache).
    bachesByMemberDate: new Map([
      ["m1", new Map([[DAY, [{ from: `${DAY} 09:02:00`, to: `${DAY} 09:14:00`, seconds: 720 }]]])],
    ]),
    excessByMemberDate: new Map([
      ["m1", new Map([[DAY, [{ period: "morning", excessSeconds: 300 }]]])],
      ["m2", new Map([[DAY, [{ period: "morning", excessSeconds: 120 }]]])],
    ]),
    windowJustified: new Map(),
    excessJustified: new Map(),
    holidays: new Map(),
    desde: DAY,
    hasta: DAY,
  }
}

describe("buildSheetRangeReport — KPIs canónicos y ranking", () => {
  it("bache bruto + exceso − justificado, con el mismo neto que plataforma", () => {
    const range = buildSheetRangeReport(baseSource())
    assert.equal(range.schemaId, TASK_ID)
    assert.equal(range.days.length, 1)
    const day = range.days[0]
    assert.equal(day.artDate, DAY)
    // Peor-primero: menos tareas primero (m2 con 3 antes que m1 con 5; m4 con
    // 2 primera de todas).
    assert.deepEqual(
      day.ranked.map((r) => r.key),
      ["m4", "m2", "m1"],
    )
    const m1 = day.ranked.find((r) => r.key === "m1")?.stats
    assert.equal(m1?.tareas, 5)
    assert.equal(m1?.promedio, 120)
    assert.equal(m1?.baches, 720, "bache bruto canónico")
    assert.equal(m1?.excessSeconds, 300)
    assert.equal(m1?.dayTotalSeconds, 1020, "total del día = bache + exceso")
    assert.equal(m1?.bacheCount, 1)
    const m2 = day.ranked.find((r) => r.key === "m2")?.stats
    assert.equal(m2?.baches, 0, "el gap de 4 min no es bache")
    assert.equal(m2?.excessSeconds, 120)
    assert.equal(m2?.dayTotalSeconds, 120)
    // Cora (m3) no trabajó: no rankea pero cuenta en cero.
    assert.equal(day.zeroCount, 1)
    assert.equal(range.zeroCount, 1)
    assert.deepEqual(range.unlinked, [])
  })

  it("miembros con tareas pero sin ventanas rankean con timeline null", () => {
    const range = buildSheetRangeReport(baseSource())
    const m4 = range.days[0].ranked.find((r) => r.key === "m4")
    assert.ok(m4, "Dora rankea por sus 2 tareas")
    assert.equal(m4?.stats.tareas, 2)
    assert.equal(range.days[0].timelines["m4"], null)
  })

  it("timelines unificadas desde las ventanas de planilla", () => {
    const range = buildSheetRangeReport(baseSource())
    const m1 = range.days[0].timelines["m1"]
    assert.ok(m1?.coverage, "con ventanas hay cobertura")
    assert.equal(m1?.gaps.length, 1, "un gap inter de 12 min")
    assert.equal(m1?.gaps[0].seconds, 720)
    assert.equal(m1?.gaps[0].kind, "gap")
  })

  it("días sin movimiento no se listan", () => {
    const src = baseSource()
    src.hasta = NEXT
    const range = buildSheetRangeReport(src)
    assert.deepEqual(
      range.days.map((d) => d.artDate),
      [DAY],
    )
  })

  it("justificación de ventana minutes-aware netea el bache", () => {
    const src = baseSource()
    // 12 min justificados sobre la ventana 09:02 → 09:14 de Ana.
    src.windowJustified = new Map([[justifiedGapViewKey(DAY, `${DAY} 09:02:00`, `${DAY} 09:14:00`), 12]])
    const range = buildSheetRangeReport(src)
    const m1 = range.days[0].ranked.find((r) => r.key === "m1")?.stats
    assert.equal(m1?.baches, 720, "el bruto no cambia")
    assert.equal(m1?.justifiedSeconds, 720)
    assert.equal(m1?.dayTotalSeconds, 300, "pendiente = 0 bache + 300 exceso")
    assert.equal(m1?.netCount, 0, "el residuo bajo el piso no cuenta")
  })

  it("justificación de exceso con clamp al bucket (nunca negativo)", () => {
    const src = baseSource()
    src.excessJustified = new Map([[`m1|${TASK_ID}|${DAY}|morning`, 10000]])
    const range = buildSheetRangeReport(src)
    const m1 = range.days[0].ranked.find((r) => r.key === "m1")?.stats
    assert.equal(m1?.justifiedExcessSeconds, 300, "clamp min(pedido, bucket)")
    assert.equal(m1?.dayTotalSeconds, 720, "720 bache + max(0, 300 − 300)")
  })

  it("reconcile canónico del diálogo: pendiente = net del día (una sola cuenta)", () => {
    const range = buildSheetRangeReport(baseSource())
    const m1 = range.days[0].ranked.find((r) => r.key === "m1")?.stats
    assert.deepEqual(m1?.reconcile, {
      pendingBacheSeconds: 720,
      pendingExcessSeconds: 300,
      justifiedBacheSeconds: 0,
      justifiedExcessSeconds: 0,
      offPeriodSeconds: 0,
    })
    assert.equal(
      m1!.reconcile!.pendingBacheSeconds + m1!.reconcile!.pendingExcessSeconds,
      m1!.dayTotalSeconds,
      "pendiente del reconcile = net canónico (misma cuenta que las filas/stats)",
    )
  })

  it("reconcile con justificados: baja el pendiente y el residuo sub-piso no cuenta", () => {
    const src = baseSource()
    // 6' del bache de 12' y 2' del exceso: residuo 6' < piso 10' → no cuenta
    // como pendiente (misma regla que `netSeconds`).
    src.windowJustified = new Map([[justifiedGapViewKey(DAY, `${DAY} 09:02:00`, `${DAY} 09:14:00`), 6]])
    src.excessJustified = new Map([[`m1|${TASK_ID}|${DAY}|morning`, 2]])
    const range = buildSheetRangeReport(src)
    const m1 = range.days[0].ranked.find((r) => r.key === "m1")?.stats
    assert.deepEqual(m1?.reconcile, {
      pendingBacheSeconds: 0,
      pendingExcessSeconds: 180,
      justifiedBacheSeconds: 360,
      justifiedExcessSeconds: 120,
      offPeriodSeconds: 0,
    })
    assert.equal(m1?.dayTotalSeconds, 180, "net = residuo sub-piso descartado + exceso pendiente")
  })

  it("pauseCounts canónicos viajan al header (conteos del server, sin re-contar)", () => {
    const src = baseSource()
    src.pauseCountsByMemberDate = new Map([
      ["m1", new Map([[DAY, { count: 2, excessCount: 1, bacheCount: 1 }]])],
    ])
    const range = buildSheetRangeReport(src)
    const m1 = range.days[0].ranked.find((r) => r.key === "m1")?.stats
    assert.deepEqual(m1?.pauseCounts, { count: 2, excessCount: 1, bacheCount: 1 })
    const m2 = range.days[0].ranked.find((r) => r.key === "m2")?.stats
    assert.equal(m2?.pauseCounts, undefined)
  })

  it("una fila de planilla que cubre el almuerzo NO emite baches fantasma (guard idle-span)", () => {
    const src = baseSource()
    // M de M6: sin esto la fixture cae al default 180 del modelo de overtime.
    src.maxToleranceSeconds = 300
    // Fila real M6 2026-10-09: [12:52:14 → 14:15:41] (≥60 min, cubre 12:55–14:05,
    // sin heartbeats). Con el heurístico de idle de Supabase se volvía
    // "transparente" y emitía un bache lunch-split fantasma (14:05 → 14:15:41,
    // 641s) que el canónico/buckets/stats no conocen. Para planilla no aplica:
    // la fila es trabajo y los gaps son los reales entre filas.
    src.windowsByMemberDate = new Map([
      [
        "m1",
        new Map([
          [
            DAY,
            [
              windowOn(DAY, "09:00:00", "09:02:00"),
              windowOn(DAY, "12:52:14", "14:15:41"),
              windowOn(DAY, "14:16:00", "14:20:00"),
            ],
          ],
        ]),
      ],
    ])
    const range = buildSheetRangeReport(src)
    const timeline = range.days[0].timelines["m1"]
    assert.ok(timeline)
    const baches = timeline.gaps.filter((g) => g.seconds >= 600)
    assert.equal(baches.length, 2, "solo los gaps reales entre filas (el previo cruza el break de 11:00)")
    const phantomFrom = new Date(Date.UTC(2026, 8, 24, 17, 5, 0)).toISOString() // 14:05 ART
    assert.ok(
      !timeline.gaps.some((g) => g.fromIso === phantomFrom),
      "sin el bache fantasma 14:05→14:15:41 del interior de la fila",
    )
    assert.ok(
      timeline.gaps.some((g) => g.kind === "self" && g.seconds === 507),
      "el remanente intra (net − M = 807 − 300) sigue emitiéndose como gap netted",
    )
  })

  it("agregado del rango: suma tareas/baches/exceso y pondera el promedio", () => {
    const src = baseSource()
    // Segundo día con movimiento para Ana: 1 tarea, sin bache ni exceso.
    src.hasta = NEXT
    const withDay = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V): Map<K, V> => new Map([...map, [key, value]])
    src.doneByMemberDate = withDay(src.doneByMemberDate, "m1", withDay(src.doneByMemberDate.get("m1") ?? new Map(), NEXT, 1))
    src.elapsedByMemberDate = withDay(
      src.elapsedByMemberDate,
      "m1",
      withDay(src.elapsedByMemberDate.get("m1") ?? new Map(), NEXT, { avgSeconds: 60, rows: 1 }),
    )
    src.ultimaByMemberDate = withDay(
      src.ultimaByMemberDate,
      "m1",
      withDay(src.ultimaByMemberDate.get("m1") ?? new Map(), NEXT, `${NEXT} 09:01:00`),
    )
    src.windowsByMemberDate = withDay(
      src.windowsByMemberDate,
      "m1",
      withDay(src.windowsByMemberDate.get("m1") ?? new Map(), NEXT, [windowOn(NEXT, "09:00:00", "09:01:00")]),
    )
    const range = buildSheetRangeReport(src)
    assert.equal(range.days.length, 2)
    const ana = range.ranked.find((r) => r.key === "m1")?.stats
    assert.equal(ana?.tareas, 6)
    assert.equal(ana?.baches, 720)
    assert.equal(ana?.excessSeconds, 300)
    assert.equal(ana?.dayTotalSeconds, 1020)
    assert.equal(ana?.promedio, (120 * 5 + 60 * 1) / 6, "promedio ponderado por tareas")
    assert.equal(ana?.ultima, `${NEXT} 09:01:00`, "última = MAX")
  })
})

describe("buildSheetRangeReport — paridad planilla/plataforma por código", () => {
  it("la planilla pura monta el MISMO SeguimientoRangeReport que plataforma (una vista = un dato)", () => {
    const page = readSource("app/seguimiento/page.tsx")
    // La sección agregada de planilla construye desde su propio fetch y la
    // monta con el mismo componente (sin drill-down Supabase). 2026-09-24:
    // el bloque embebido se eliminó — ya no hay `withAggregatedReport` ni
    // `TaskSheetDetail`/`ActiveSheetChrome`/`SheetDetailSection` en
    // /seguimiento; la única superficie es la agregada.
    assert.match(page, /getSheetSeguimientoReport/)
    assert.match(page, /range:\s*sheetRange,\s*globalReport/, "el loader entrega el reporte scoped y el encabezado global por separado")
    assert.match(page, /SheetAggregatedSection/)
    assert.match(page, /disableDrilldown/)
    // …y la plataforma sigue montando el mismo componente en su sección.
    assert.match(page, /<ReportSection/)
    assert.match(page, /<SeguimientoRangeReport/)
    assert.ok(!page.includes("<TaskSheetDetail"), "el detalle embebido ya no se monta en /seguimiento")
    assert.ok(!page.includes("ActiveSheetChrome"), "el chrome embebido ya no se monta en /seguimiento")
    assert.ok(!page.includes("SheetDetailSection"), "la sección de detalle se reemplazó por la agregada")
    assert.ok(!page.includes("withAggregatedReport"), "el flag dual se eliminó con el detalle")
  })

  it("el empty state 'no disponible para planilla' ya no existe", () => {
    const detail = readSource("components/feature/task-sheet-detail.tsx")
    assert.ok(
      !detail.includes("Día en línea no disponible para planilla"),
      "la vista agregada reemplaza al empty state",
    )
  })

  it("ambas superficies cuentan pausas con la misma función", () => {
    const platform = readSource("components/feature/seguimiento/member-timeline.tsx")
    const sheet = readSource("components/feature/task-sheet-detail.tsx")
    // Desde el fix 2026-09-25 el split canónico (header + footer) vive en
    // `summarizePauseSplit`, que internamente usa `countCountedPauses`.
    assert.match(platform, /summarizePauseSplit/)
    // La planilla la consume vía `pauseTotals` del server (misma función).
    assert.match(sheet, /pauseTotals/)
    assert.match(readSource("lib/domain/baches.ts"), /countCountedPauses/)
    assert.match(readSource("lib/services/task-sheets.ts"), /countCountedPauses/)
  })
})

describe("sheet global day header — 2 células (3 en vista + 2 fuera), header sobre 5", () => {
  function fiveMemberSource(memberIds: string[]): SheetReportSource {
    const doneByMemberDate = new Map<string, Map<string, number>>()
    const elapsedByMemberDate = new Map<string, Map<string, { avgSeconds: number; rows: number }>>()
    const ultimaByMemberDate = new Map<string, Map<string, string>>()
    for (const memberId of memberIds) {
      doneByMemberDate.set(memberId, new Map([[DAY, 2]]))
      elapsedByMemberDate.set(memberId, new Map([[DAY, { avgSeconds: 60, rows: 2 }]]))
      ultimaByMemberDate.set(memberId, new Map([[DAY, `${DAY} 09:16:00`]]))
    }
    return {
      taskId: TASK_ID,
      taskTitle: "M6",
      members: memberIds.map((memberId, i) => ({ memberId, memberName: `M${i + 1}` })),
      doneByMemberDate,
      elapsedByMemberDate,
      ultimaByMemberDate,
      windowsByMemberDate: new Map(),
      bachesByMemberDate: new Map(),
      excessByMemberDate: new Map(),
      windowJustified: new Map(),
      excessJustified: new Map(),
      holidays: new Map(),
      desde: DAY,
      hasta: DAY,
    }
  }

  it("el header global reporta 5 usuarios aunque la vista muestre 3", () => {
    // Vista scoped a la célula (3 miembros) vs header global (5 miembros).
    const scoped = buildSheetRangeReport(fiveMemberSource(["m1", "m2", "m3"]))
    const global = buildSheetRangeReport(fiveMemberSource(["m1", "m2", "m3", "m4", "m5"]))
    assert.equal(scoped.days.length, 1)
    assert.equal(scoped.days[0].ranked.length, 3, "la vista sigue con la célula vista")
    const globalHeader = computeInitiativeDayHeader(global.days[0].ranked.map((r) => r.stats))
    assert.equal(globalHeader.usuarios, 5, "el header cuenta TODAS las células")
    assert.equal(globalHeader.totalTareas, 10)
    assert.equal(globalHeader.avgTareasPorUsuario, 2, "promedios sobre 5, no sobre 3")
    const scopedHeader = computeInitiativeDayHeader(scoped.days[0].ranked.map((r) => r.stats))
    assert.equal(scopedHeader.usuarios, 3, "el alcance por célula daría 3 (el bug)")
  })

  it("supervisor y PM conservan el header global y la vista scoped mediante el fold canónico", () => {
    const supervisor = readSource("app/seguimiento/page.tsx")
    assert.match(supervisor, /await getSheetSeguimientoReport\(\{\s*viewer, taskId, celula, desde, hasta, isShipping,/,
      "el supervisor entrega célula y rango al orquestador de insumos compartidos")
    assert.match(supervisor, /globalReport\?\.headers/, "el supervisor consume el header global, no el scoped")
    const pm = readSource("app/pm/seguimiento/page.tsx")
    assert.match(pm, /getSheetGlobalDayHeaders/, "PM conserva su llamada directa al header global")
    assert.match(pm, /scopedCelula/, "PM informa la célula vista sin acotar el header")
    const service = readSource("lib/services/sheet-range-report.ts")
    const globalHeader = service.slice(service.indexOf("export async function getSheetGlobalDayHeaders"), service.indexOf("export async function getSheetSeguimientoReport"))
    assert.match(globalHeader, /getTaskSheetView\(viewer, taskId, null/, "el fetch del header NO filtra por célula")
    assert.match(globalHeader, /globalRoster: true/, "el supervisor levanta su restricción de roster para el header")
    assert.match(globalHeader, /getSheetRangeReport\(\{ detail: globalDetail/, "el header usa el mismo fold canónico")
    assert.match(globalHeader, /computeSheetInitiativeDayHeader\(day\)/, "el encabezado deriva del día global canónico")
    const orchestration = service.slice(service.indexOf("export async function getSheetSeguimientoReport"))
    assert.match(orchestration, /getTaskSheetView\(viewer, taskId, scoped \? celula : null/, "el reporte conserva la célula seleccionada")
    assert.match(orchestration, /getSheetRangeReport\(\{ detail, desde, hasta, readContext \}\)/, "el reporte scoped comparte insumos sin otro modelo de cálculo")
    assert.match(orchestration, /range\?\.days\.length[\s\S]*getSheetGlobalDayHeaders\(\{[\s\S]*scopedCelula: celula[\s\S]*readContext/, "solo con movimiento se carga el header global mediante el contexto compartido")
  })
})
