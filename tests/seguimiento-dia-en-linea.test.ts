/**
 * Card "Día en línea" de /seguimiento (2026-09-24, rama rework-baches):
 * 1. Solo el título (sin párrafo explicativo).
 * 2. Card completa sin scroll, con TODAS las filas visibles.
 * 3. Conteos hard_match / soft_match / not_found por usuario (planilla, 0
 *    queries nuevas — derivan de la matriz `stats` ya cargada).
 * 4. "Exceso por período" SOLO en el modal (decisión 2026-09-24, no
 *    duplicar): la card era read-only sin justificar/anular, así que la
 *    sección vive en el diálogo de miembro con `ExcessJustifyList` +
 *    cortitos auditables (misma fuente que el donut, 0 queries).
 *
 * Patrón repo: node:test + assert; UI por `readSource`, fold puro con
 * fixtures a mano, helper puro con timelines mínimas casteadas.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { buildSheetRangeReport, type SheetReportSource } from "@/lib/domain/sheet-range-report"
import { excessAuditGroups } from "@/components/feature/seguimiento/seguimiento-view"
import type { DayTimeline } from "@/lib/domain/seguimiento"

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8")
}

const VIEW = "components/feature/seguimiento/seguimiento-view.tsx"
const TASK_ID = "task-m6"
const DAY = "2026-09-24"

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
    ],
    doneByMemberDate: new Map([
      ["m1", new Map([[DAY, 5]])],
      ["m2", new Map([[DAY, 3]])],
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
      ["m1", new Map([[DAY, [windowOn(DAY, "09:00:00", "09:02:00"), windowOn(DAY, "09:14:00", "09:16:00")]]])],
      ["m2", new Map([[DAY, [windowOn(DAY, "09:00:00", "09:01:00"), windowOn(DAY, "09:05:00", "09:06:00")]]])],
    ]),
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

/** Timeline mínima para el helper puro (solo lee `gaps`). */
function fakeTimeline(
  gaps: Array<{
    fromIso: string
    toIso: string
    seconds: number
    coveredBySwitch?: boolean
    coveredByInitiative?: string[]
    justified?: boolean
  }>,
): DayTimeline {
  return { gaps, intervals: [], totals: { workSeconds: 0, gapSeconds: 0 } } as unknown as DayTimeline
}

describe("Día en línea — solo el título, sin texto explicativo", () => {
  it("la card conserva el título y pierde el párrafo de pausas/colores", () => {
    const view = readSource(VIEW)
    assert.match(view, /<AppleCardTitle>Día en línea<\/AppleCardTitle>/, "el título sigue")
    assert.ok(
      !view.includes("Cuentan como pausas"),
      "el párrafo explicativo se eliminó (solo queda el título)",
    )
    assert.ok(!view.includes("tocá una fila"), "el instructivo de tap sale con el párrafo")
  })
})

describe("Día en línea — card completa sin scroll, todas las filas visibles", () => {
  it("el timeline ya no vive dentro de un ScrollArea con altura limitada", () => {
    const view = readSource(VIEW)
    // El único <ScrollArea> que queda es el de "Focos de hoy" (la tabla); el
    // Día en línea renderiza `{timelineList}` directo, sin acotar.
    assert.equal(
      view.split("<ScrollArea").length - 1,
      1,
      "un solo ScrollArea (Focos); el Día en línea no scrollea",
    )
    assert.ok(view.includes("{timelineList}"), "todas las filas se renderizan")
    assert.ok(
      !view.includes("lg:col-span-3 lg:h-[528px]"),
      "la card Día en línea perdió la altura fija (el Focos conserva la suya)",
    )
  })

  it("supervisor y PM comparten el componente (la card sin scroll vale para ambos)", () => {
    const view = readSource(VIEW)
    assert.match(view, /export function SeguimientoReport/, "componente compartido único")
    for (const page of ["app/seguimiento/page.tsx", "app/pm/seguimiento/page.tsx"]) {
      assert.match(readSource(page), /SeguimientoRangeReport/, `${page} monta la vista compartida`)
    }
    assert.match(readSource("app/pm/seguimiento/page.tsx"), /readOnly/, "PM sigue read-only")
  })

  it("el click en la fila sigue abriendo el diálogo (drill-down intacto)", () => {
    const view = readSource(VIEW)
    assert.match(view, /setDrilldownKey\(member\.key\)/, "Supabase abre MemberDayDialog")
    assert.match(view, /setSheetDrillKey\(member\.key\)/, "planilla abre BachePersonDialog")
  })
})

describe("Día en línea — hard_match / soft_match / not_found por usuario", () => {
  it("el fold de planilla pliega el macheo del día en las stats (0 queries)", () => {
    const src = baseSource()
    src.matchByMemberDate = new Map([
      ["m1", new Map([[DAY, { hardMatch: 2, softMatch: 1, notFound: 3 }]])],
      ["m2", new Map([[DAY, { hardMatch: 0, softMatch: 4, notFound: 0 }]])],
    ])
    const range = buildSheetRangeReport(src)
    const m1 = range.days[0].ranked.find((r) => r.key === "m1")?.stats
    assert.equal(m1?.hardMatch, 2)
    assert.equal(m1?.softMatch, 1)
    assert.equal(m1?.notFound, 3)
    const m2 = range.days[0].ranked.find((r) => r.key === "m2")?.stats
    assert.equal(m2?.hardMatch, 0)
    assert.equal(m2?.softMatch, 4)
    assert.equal(m2?.notFound, 0)
  })

  it("el agregado del rango suma el macheo de los días", () => {
    const src = baseSource()
    const NEXT = "2026-09-25"
    src.hasta = NEXT
    src.matchByMemberDate = new Map([
      ["m1", new Map([[DAY, { hardMatch: 2, softMatch: 1, notFound: 3 }]])],
    ])
    // Segundo día con movimiento para Ana (1 tarea + macheo).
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
    src.matchByMemberDate = withDay(
      src.matchByMemberDate,
      "m1",
      withDay(src.matchByMemberDate.get("m1") ?? new Map(), NEXT, { hardMatch: 1, softMatch: 0, notFound: 2 }),
    )
    const range = buildSheetRangeReport(src)
    assert.equal(range.days.length, 2)
    const ana = range.ranked.find((r) => r.key === "m1")?.stats
    assert.equal(ana?.hardMatch, 3)
    assert.equal(ana?.softMatch, 1)
    assert.equal(ana?.notFound, 5)
  })

  it("sin datos de macheo las claves quedan ausentes (plataforma/legacy intacto)", () => {
    const range = buildSheetRangeReport(baseSource())
    for (const row of range.days[0].ranked) {
      assert.equal(row.stats.hardMatch, undefined)
      assert.equal(row.stats.softMatch, undefined)
      assert.equal(row.stats.notFound, undefined)
    }
  })

  it("la fila del Día en línea muestra el macheo cuando el reporte lo trae", () => {
    const view = readSource(VIEW)
    assert.match(view, /Hard match/, "línea de macheo en la fila")
    assert.match(view, /Not found/, "not_found visible por usuario")
    assert.match(view, /member\.stats\.hardMatch/, "la fila lee el macheo del reporte ya cargado (0 queries)")
  })

  it("el server deriva el macheo de la matriz stats ya cargada (sin queries nuevas)", () => {
    const service = readSource("lib/services/sheet-range-report.ts")
    assert.match(service, /matchByMemberDate/, "el server pliega el macheo al reporte")
    assert.match(service, /detail\.stats/, "la fuente es la matriz ya cargada de getTaskSheetView")
  })
})

describe("Día en línea — exceso por período SOLO en el modal (no duplica)", () => {
  // 10:00 ART = 13:00Z · 15:00 ART = 18:00Z · 08:00 ART = 11:00Z (ART = UTC−3).
  const MORNING_GAP = { fromIso: "2026-09-24T13:00:00.000Z", toIso: "2026-09-24T13:05:00.000Z", seconds: 300 }
  const AFTERNOON_GAP = { fromIso: "2026-09-24T18:00:00.000Z", toIso: "2026-09-24T18:04:00.000Z", seconds: 240 }

  function ranked() {
    return [
      { key: "m1", stats: { displayName: "Ana" } },
      { key: "m2", stats: { displayName: "Beto" } },
    ]
  }

  it("agrupa por período los gaps que aportan exceso, con horario, duración y dueño", () => {
    const groups = excessAuditGroups(
      { m1: fakeTimeline([MORNING_GAP]), m2: fakeTimeline([AFTERNOON_GAP]) },
      ranked(),
      120,
    )
    assert.deepEqual(
      groups.map((g) => g.period),
      ["morning", "afternoon"],
    )
    const morning = groups[0]
    assert.equal(morning.gaps.length, 1)
    assert.equal(morning.gaps[0].memberName, "Ana")
    assert.equal(morning.gaps[0].fromIso, MORNING_GAP.fromIso)
    assert.equal(morning.gaps[0].seconds, 300)
    assert.equal(morning.excessSeconds, 300, "aporte pre-tope: Σ G completo (la tolerancia no se resta)")
    assert.equal(groups[1].gaps[0].memberName, "Beto")
  })

  it("excluye micros bajo tolerancia, baches ≥10 min, cubiertos y fuera de período", () => {
    const groups = excessAuditGroups(
      {
        m1: fakeTimeline([
          MORNING_GAP,
          // Micro bajo tolerancia: contexto gris, no cuenta.
          { fromIso: "2026-09-24T13:10:00.000Z", toIso: "2026-09-24T13:11:00.000Z", seconds: 60 },
          // Bache: va al conteo de baches, no al exceso (cero doble conteo).
          { fromIso: "2026-09-24T13:20:00.000Z", toIso: "2026-09-24T13:32:00.000Z", seconds: 720 },
          // Cambio de iniciativa: no es bache ni exceso.
          { ...MORNING_GAP, fromIso: "2026-09-24T13:40:00.000Z", toIso: "2026-09-24T13:45:00.000Z", coveredBySwitch: true },
          { ...MORNING_GAP, fromIso: "2026-09-24T13:50:00.000Z", toIso: "2026-09-24T13:55:00.000Z", coveredByInitiative: ["Otra"] },
          // Fuera de ambos períodos (08:00 ART): no aporta al bucket.
          { fromIso: "2026-09-24T11:00:00.000Z", toIso: "2026-09-24T11:05:00.000Z", seconds: 300 },
        ]),
        m2: fakeTimeline([]),
      },
      ranked(),
      120,
    )
    assert.equal(groups.length, 1, "solo mañana aporta")
    assert.deepEqual(
      groups[0].gaps.map((g) => g.fromIso),
      [MORNING_GAP.fromIso],
      "solo el gap de exceso real se lista",
    )
  })

  it("ordena cronológico y propaga el justificado", () => {
    const late = { ...MORNING_GAP, fromIso: "2026-09-24T13:30:00.000Z", toIso: "2026-09-24T13:35:00.000Z", justified: true }
    const groups = excessAuditGroups({ m1: fakeTimeline([late, MORNING_GAP]) }, ranked().slice(0, 1), 120)
    assert.deepEqual(
      groups[0].gaps.map((g) => g.fromIso),
      [MORNING_GAP.fromIso, late.fromIso],
    )
    assert.equal(groups[0].gaps[1].justified, true)
  })

  it("sin exceso no hay grupos (la sección no se pinta)", () => {
    assert.deepEqual(excessAuditGroups({ m1: fakeTimeline([]) }, ranked().slice(0, 1), 120), [])
  })

  it("la card NO pinta el exceso (vive solo en el modal, sin duplicar)", () => {
    const view = readSource(VIEW)
    assert.match(view, /excessAuditGroups/, "el helper puro sigue exportado (misma fuente que el donut)")
    // Re-anclado 2026-09-30 (baches-overtime-in-tarea): el aporte sigue siendo
    // la fuente única, ahora con piso 0 para el REMANENTE intra (`alreadyNetted`
    // = M ya restado; un remanente de 138 s con M=180 es cortito, no micro).
    assert.match(
      view,
      /excessContributionSeconds\(gap\.seconds, netted \? 0 : toleranceSeconds\)/,
      "el helper conserva la fuente única del aporte (piso 0 para el remanente ya neto)",
    )
    assert.ok(!view.includes("memberAudit"), "sin recorte de exceso por fila en la card (no duplica)")
    assert.ok(!view.includes("Exceso por período"), "la sección vive solo en el modal")
    assert.ok(!view.includes("EXCESS_PERIOD_LABEL"), "la card no etiqueta períodos")
  })

  it("el modal del miembro monta la sección con ambos períodos (mañana + tarde)", () => {
    const dialog = readSource("components/feature/seguimiento/member-dialog.tsx")
    assert.match(dialog, /<ExcessJustifyList/, "la sección vive dentro del modal")
    assert.match(dialog, /auditByBucket=\{excessAuditByBucket\}/, "cada período trae sus cortitos")
    assert.match(dialog, /groupTimelineGapsByExcessBucket/, "cortitos desde la timeline cargada (0 queries)")
  })
})
