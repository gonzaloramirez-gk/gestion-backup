/**
 * Exceso SOLO en el modal del miembro (2026-09-24, rework-baches):
 * - Decisión no-duplicar: la sección "Exceso por período" vivía en la card
 *   (read-only, sin justificar/anular) Y en el diálogo. Queda SOLO en el
 *   modal, con el control completo.
 * - Diálogo de miembro: `ExcessJustifyList` vive junto a su timeline (antes
 *   de la lista ≥10′) con el desplegable de cortitos por bucket
 *   (`auditByBucket` desde la timeline cargada, 0 queries).
 * - Cada período muestra "Mañana (09:15–13:00) · N gaps → total" y se expande
 *   con sus cortitos (horario, duración, aporte con tolerancia descontada,
 *   justificada).
 * - Cada fila del desplegable muestra su APORTE al total del período (cruda −
 *   tolerancia = exceso, vía `excessContributionSeconds`, fuente única con el
 *   bucket): la suma de los aportes cierra exactamente con el total.
 * - Justificar/anular desde ahí sigue con el flujo 083 + clamp O2; PM
 *   read-only (sin botones, con audit visible).
 *
 * Patrón repo: node:test + assert; UI por `readSource`, helper puro con
 * fixtures a mano, render por `renderToStaticMarkup`.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import {
  ExcessJustifyList,
  excessBucketFormKey,
  excessOutsidePeriodKey,
  groupTimelineGapsByExcessBucket,
} from "@/components/feature/baches/excess-by-period"
import { excessAuditGroups } from "@/components/feature/seguimiento/seguimiento-view"
import type { BacheExcessWindow } from "@/lib/actions/pm-dashboard"
import type { DayTimeline } from "@/lib/domain/seguimiento"

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8")
}

const VIEW = "components/feature/seguimiento/seguimiento-view.tsx"
const DIALOG = "components/feature/seguimiento/member-dialog.tsx"
const SHARED = "components/feature/baches/excess-by-period.tsx"

// 10:00 ART = 13:00Z · 15:00 ART = 18:00Z · 08:00 ART = 11:00Z (ART = UTC−3).
const MORNING_GAP = {
  fromIso: "2026-09-24T13:00:00.000Z",
  toIso: "2026-09-24T13:05:00.000Z",
  seconds: 300,
}
const AFTERNOON_GAP = {
  fromIso: "2026-09-24T18:00:00.000Z",
  toIso: "2026-09-24T18:04:00.000Z",
  seconds: 240,
}
const DAY = "2026-09-24"

function bucket(over: Partial<BacheExcessWindow> = {}): BacheExcessWindow {
  return {
    date: DAY,
    period: "morning",
    seconds: 840,
    justifiedMinutes: 0,
    pendingMinutes: 14,
    canJustify: true,
    canVoid: false,
    justifications: [],
    ...over,
  }
}

describe("groupTimelineGapsByExcessBucket — recorte por bucket (misma clasificación, 0 queries)", () => {
  it("agrupa por bucket los gaps que aportan exceso, con horario y duración", () => {
    const byBucket = groupTimelineGapsByExcessBucket([MORNING_GAP, AFTERNOON_GAP], DAY, 120)
    assert.equal(byBucket.size, 2)
    const morning = byBucket.get(excessBucketFormKey(DAY, "morning"))!
    assert.equal(morning.length, 1)
    assert.equal(morning[0]!.fromIso, MORNING_GAP.fromIso)
    assert.equal(morning[0]!.seconds, 300)
    assert.equal(morning[0]!.justified, false)
    const afternoon = byBucket.get(excessBucketFormKey(DAY, "afternoon"))!
    assert.equal(afternoon.length, 1)
    assert.equal(afternoon[0]!.toIso, AFTERNOON_GAP.toIso)
  })

  it("excluye micros bajo tolerancia, baches ≥10 min y cubiertos; fuera de período va a su sección", () => {
    const byBucket = groupTimelineGapsByExcessBucket(
      [
        MORNING_GAP,
        { fromIso: "2026-09-24T13:10:00.000Z", toIso: "2026-09-24T13:11:00.000Z", seconds: 60 },
        { fromIso: "2026-09-24T13:20:00.000Z", toIso: "2026-09-24T13:32:00.000Z", seconds: 720 },
        { ...MORNING_GAP, fromIso: "2026-09-24T13:40:00.000Z", toIso: "2026-09-24T13:45:00.000Z", coveredBySwitch: true },
        {
          ...MORNING_GAP,
          fromIso: "2026-09-24T13:50:00.000Z",
          toIso: "2026-09-24T13:55:00.000Z",
          coveredByInitiative: ["Otra"],
        },
        // Fuera de ambos períodos (08:00 ART): cuenta en libres pero no en el
        // bucket — viaja a la sección fuera de período (fix header-vs-modal).
        { fromIso: "2026-09-24T11:00:00.000Z", toIso: "2026-09-24T11:05:00.000Z", seconds: 300 },
      ],
      DAY,
      120,
    )
    assert.equal(byBucket.size, 2, "mañana + fuera de período")
    assert.deepEqual(
      byBucket.get(excessBucketFormKey(DAY, "morning"))!.map((gap) => gap.fromIso),
      [MORNING_GAP.fromIso],
    )
    const outside = byBucket.get(excessOutsidePeriodKey(DAY))!
    assert.equal(outside.length, 1)
    assert.equal(outside[0]!.fromIso, "2026-09-24T11:00:00.000Z")
    assert.equal(outside[0]!.outsidePeriod, true, "flag para la sección dedicada")
    assert.equal(outside[0]!.excessSeconds, 180, "el aporte informativo viaja igual")
  })

  it("ordena cronológico y propaga el justificado", () => {
    const late = {
      ...MORNING_GAP,
      fromIso: "2026-09-24T13:30:00.000Z",
      toIso: "2026-09-24T13:35:00.000Z",
      justified: true,
    }
    const byBucket = groupTimelineGapsByExcessBucket([late, MORNING_GAP], DAY, 120)
    const morning = byBucket.get(excessBucketFormKey(DAY, "morning"))!
    assert.deepEqual(
      morning.map((gap) => gap.fromIso),
      [MORNING_GAP.fromIso, late.fromIso],
    )
    assert.equal(morning[1]!.justified, true)
  })

  it("sin exceso devuelve mapa vacío (sin desplegable)", () => {
    assert.equal(groupTimelineGapsByExcessBucket([], DAY, 120).size, 0)
  })
})

describe("ExcessJustifyList — cortitos auditables por bucket (dentro del usuario)", () => {
  const render = (
    excess: readonly BacheExcessWindow[],
    auditByBucket?: Map<string, ReturnType<typeof groupTimelineGapsByExcessBucket> extends Map<string, infer V> ? V : never>,
    props: Partial<{ readOnly: boolean; showDate: boolean }> = {},
  ): string =>
    renderToStaticMarkup(
      createElement(ExcessJustifyList, {
        excess,
        anchor: { taskId: "supabase:sch-a", memberId: "", personId: "ana" },
        onChanged: () => {},
        showDate: false,
        ...(auditByBucket ? { auditByBucket } : null),
        ...props,
      }),
    )

  it("cada período muestra label · N gaps → total y se expande con los cortitos", () => {
    const audit = groupTimelineGapsByExcessBucket(
      [{ ...MORNING_GAP, justified: true }, AFTERNOON_GAP],
      DAY,
      120,
    )
    const html = render([bucket(), bucket({ period: "afternoon", seconds: 1560, pendingMinutes: 26 })], audit)
    assert.match(html, /Exceso 14′ · 0 justificados · 14 pendientes|14′ · 0 justificados · 14 pendientes/)
    assert.match(html, /26′ · 0 justificados · 26 pendientes|26 pendientes/)
    // Formato pedido: "Mañana (09:15–13:00) · N gaps → total del período".
    assert.match(html, /Mañana \(09:15–13:00\)/, "label canónico con rango")
    assert.match(html, /Tarde \(14:00–17:00\)/, "ambos períodos (mañana + tarde)")
    assert.match(html, /· 1 gap</, "conteo de gaps por período en el encabezado")
    assert.match(html, /Ver cortitos \(1\)/)
    assert.match(html, /10:00 → 10:05/)
    assert.match(html, /justificado/)
  })

  it("justificar/anular desde ahí sigue funcionando (flujo 083 intacto)", () => {
    const audit = groupTimelineGapsByExcessBucket([MORNING_GAP], DAY, 120)
    const html = render([bucket()], audit)
    assert.match(html, /Ver cortitos \(1\)/, "el audit no pisa el bucket")
    assert.match(html, />Justificar</, "el supervisor justifica desde el bucket con cortitos")
  })

  it("PM read-only: sin botones pero con audit visible", () => {
    const audit = groupTimelineGapsByExcessBucket([MORNING_GAP], DAY, 120)
    const html = render([bucket()], audit, { readOnly: true })
    assert.match(html, /Ver cortitos \(1\)/, "el audit es lectura, visible para PM")
    assert.doesNotMatch(html, /Justificar/, "sin controles en read-only")
    assert.doesNotMatch(html, /Anular/)
  })

  it("sin audit (diálogo sin timeline) no hay desplegable pero el bucket sigue", () => {
    const html = render([bucket()])
    assert.match(html, /14′ · 0 justificados · 14 pendientes/)
    assert.doesNotMatch(html, /Ver cortitos/)
  })
})

describe("exceso dentro del timeline del usuario (fuente, sin queries nuevas)", () => {
  it("el diálogo monta el exceso junto a su timeline (antes de la lista ≥10′)", () => {
    const dialog = readSource(DIALOG)
    assert.match(dialog, /groupTimelineGapsByExcessBucket/, "cortitos desde la timeline cargada")
    assert.match(dialog, /auditByBucket=\{excessAuditByBucket\}/, "el bucket recibe sus cortitos")
    assert.match(dialog, /toleranceSeconds/, "la tolerancia viaja por prop (0 queries)")
    const excessAt = dialog.indexOf("<ExcessJustifyList")
    const bachesAt = dialog.indexOf("Baches del día")
    assert.ok(excessAt !== -1 && bachesAt !== -1 && excessAt < bachesAt, "el exceso va ANTES de la lista ≥10′ (junto a su timeline)")
    const calls = dialog.match(/getBacheWindowsAction\(/g) ?? []
    assert.equal(calls.length, 2, "dos llamadas PRE-EXISTENTES (carga + refresh), 0 nuevas")
  })

  it("el Día en línea NO duplica el exceso (vive solo en el modal)", () => {
    const view = readSource(VIEW)
    assert.ok(!view.includes("memberAudit"), "sin bloque de exceso por fila en la card")
    assert.ok(!view.includes("Exceso por período"), "la sección vive solo en el modal")
    assert.doesNotMatch(view, /const excessAudit =/, "sin agregado por día/iniciativa (no duplica)")
    assert.match(view, /toleranceSeconds=\{pauseToleranceSeconds\}/, "el diálogo hereda la tolerancia vista (0 queries)")
    assert.match(view, /setDrilldownKey\(member\.key\)/, "el click en la fila sigue abriendo el diálogo")
    assert.match(view, /setSheetDrillKey\(member\.key\)/, "planilla abre su flujo intacto")
  })

  it("el bloque compartido expone el audit sin duplicar el flujo 083", () => {
    const shared = readSource(SHARED)
    assert.match(shared, /export function groupTimelineGapsByExcessBucket/)
    assert.match(shared, /export function ExcessJustifyList/)
    assert.match(shared, /anchorKind: "excess"/, "un solo flujo de justificar/anular")
    assert.match(shared, /Ver cortitos/, "desplegable por período con los cortitos")
  })
})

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

describe("audit del usuario: los aportes suman el total del período (caso reportado)", () => {
  // Caso del usuario (ART = UTC−3): mañana 4 gaps de 8/7/5/7 min con
  // tolerancia 3 min; tarde 1 gap de 6 min. El desplegable mostraba la
  // duración cruda por fila (27 min) contra un total de exceso de ~14 min:
  // ahora cada fila muestra su APORTE (cruda − tolerancia) y la suma de los
  // aportes cierra exactamente con el total del período.
  const TOL = 180
  const USER_MORNING = [
    { fromIso: "2026-09-24T13:21:00.000Z", toIso: "2026-09-24T13:28:00.000Z", seconds: 480 },
    { fromIso: "2026-09-24T14:15:00.000Z", toIso: "2026-09-24T14:21:00.000Z", seconds: 420 },
    { fromIso: "2026-09-24T14:25:00.000Z", toIso: "2026-09-24T14:30:00.000Z", seconds: 300 },
    { fromIso: "2026-09-24T15:04:00.000Z", toIso: "2026-09-24T15:10:00.000Z", seconds: 420 },
  ]
  const USER_AFTERNOON = {
    fromIso: "2026-09-24T19:15:00.000Z",
    toIso: "2026-09-24T19:20:00.000Z",
    seconds: 360,
  }

  it("cada fila lleva su aporte y la suma da el total del bucket (segundos exactos)", () => {
    const byBucket = groupTimelineGapsByExcessBucket([...USER_MORNING, USER_AFTERNOON], DAY, TOL)
    const morning = byBucket.get(excessBucketFormKey(DAY, "morning"))!
    assert.deepEqual(
      morning.map((gap) => gap.excessSeconds),
      [300, 240, 120, 240],
      "aportes 5/4/2/4 min, no las crudas 8/7/5/7",
    )
    assert.equal(
      morning.reduce((sum, gap) => sum + gap.excessSeconds, 0),
      900,
      "Σ aportes = total del período (15 min)",
    )
    const afternoon = byBucket.get(excessBucketFormKey(DAY, "afternoon"))!
    assert.deepEqual(
      afternoon.map((gap) => gap.excessSeconds),
      [180],
      "gap de 6 min aporta 3 min",
    )
  })

  it("el render muestra la cuenta por fila (cruda − tolerancia = aporte)", () => {
    const audit = groupTimelineGapsByExcessBucket([...USER_MORNING, USER_AFTERNOON], DAY, TOL)
    const html = renderToStaticMarkup(
      createElement(ExcessJustifyList, {
        excess: [
          bucket({ seconds: 900, pendingMinutes: 15 }),
          bucket({ period: "afternoon", seconds: 180, pendingMinutes: 3 }),
        ],
        anchor: { taskId: "supabase:sch-a", memberId: "", personId: "ana" },
        onChanged: () => {},
        showDate: false,
        auditByBucket: audit,
      }),
    )
    assert.match(html, /8 min − 3 min tol\. = 5 min/, "gap 1: cuenta visible")
    assert.match(html, /7 min − 3 min tol\. = 4 min/, "gap 2: cuenta visible")
    assert.match(html, /5 min − 3 min tol\. = 2 min/, "gap 3: cuenta visible")
    assert.match(html, /6 min − 3 min tol\. = 3 min/, "gap único de la tarde")
    assert.doesNotMatch(html, />8 min</, "la cruda ya no se muestra sola como total de la fila")
  })

  it("excessAuditGroups: el total del período es la suma exacta de los aportes", () => {
    const groups = excessAuditGroups(
      { m1: fakeTimeline([...USER_MORNING, USER_AFTERNOON]) },
      [{ key: "m1", stats: { displayName: "Ana" } }],
      TOL,
    )
    assert.deepEqual(
      groups.map((group) => group.period),
      ["morning", "afternoon"],
    )
    for (const group of groups) {
      assert.equal(
        group.excessSeconds,
        group.gaps.reduce((sum, gap) => sum + gap.excessSeconds, 0),
        `total de ${group.period} = Σ aportes de sus filas`,
      )
    }
    assert.equal(groups[0]!.excessSeconds, 900)
    assert.equal(groups[1]!.excessSeconds, 180)
  })
})

describe("audit sin filas de aporte 0 (2026-09-24, desplegable limpio, autoritativo)", () => {
  // Caso reportado: "11:45 → 11:48 · 3 min − 3 min tol. = 0 min". Un aporte
  // en segundos > 0 redondea a "0 min" en display y ensucia la lista sin
  // aportar nada visible: esas filas no se listan en NINGÚN diálogo (el
  // total en minutos no cambia porque sumaban 0).
  const ZERO_MIN_GAP = {
    fromIso: "2026-09-24T13:00:00.000Z",
    toIso: "2026-09-24T13:02:20.000Z",
    seconds: 140,
  } // aporte 20 s con tol 120 → "2 min − 2 min tol. = 0 min"

  it("groupTimelineGapsByExcessBucket: excluye aportes que redondean a 0 min", () => {
    const byBucket = groupTimelineGapsByExcessBucket([ZERO_MIN_GAP, MORNING_GAP], DAY, 120)
    assert.deepEqual(
      byBucket.get(excessBucketFormKey(DAY, "morning"))!.map((gap) => gap.fromIso),
      [MORNING_GAP.fromIso],
      "solo el gap con aporte visible se lista",
    )
  })

  it("excessAuditGroups: excluye aportes que redondean a 0 min", () => {
    const groups = excessAuditGroups(
      { m1: fakeTimeline([ZERO_MIN_GAP, MORNING_GAP]) },
      [{ key: "m1", stats: { displayName: "Ana" } }],
      120,
    )
    assert.equal(groups.length, 1)
    assert.deepEqual(
      groups[0]!.gaps.map((gap) => gap.fromIso),
      [MORNING_GAP.fromIso],
    )
    assert.equal(groups[0]!.excessSeconds, 180, "el total es el aporte visible (3 min)")
  })

  it("ExcessJustifyList: filtra filas de aporte 0 aunque el mapa las traiga (mapa viejo) y el conteo coincide con las filas", () => {
    const staleAudit = new Map([
      [
        excessBucketFormKey(DAY, "morning"),
        [
          {
            key: "stale|morning|zero",
            fromIso: ZERO_MIN_GAP.fromIso,
            toIso: ZERO_MIN_GAP.toIso,
            seconds: ZERO_MIN_GAP.seconds,
            excessSeconds: 20,
            justified: false,
          },
          {
            key: "stale|morning|real",
            fromIso: MORNING_GAP.fromIso,
            toIso: MORNING_GAP.toIso,
            seconds: MORNING_GAP.seconds,
            excessSeconds: 180,
            justified: false,
          },
        ],
      ],
    ])
    const html = renderToStaticMarkup(
      createElement(ExcessJustifyList, {
        excess: [bucket()],
        anchor: { taskId: "supabase:sch-a", memberId: "", personId: "ana" },
        onChanged: () => {},
        showDate: false,
        auditByBucket: staleAudit,
      }),
    )
    assert.match(html, /Ver cortitos \(1\)/, "solo la fila con aporte visible")
    assert.match(html, /· 1 gap/, "el conteo del header cuenta solo las filas listadas")
    assert.doesNotMatch(html, /= 0 min/, "ninguna fila muestra aporte 0")
  })

  it("ExcessJustifyList: pinta la sección fuera de período sin buckets", () => {
    const audit = groupTimelineGapsByExcessBucket(
      [{ fromIso: "2026-09-24T11:00:00.000Z", toIso: "2026-09-24T11:05:00.000Z", seconds: 300 }],
      DAY,
      120,
    )
    const html = renderToStaticMarkup(
      createElement(ExcessJustifyList, {
        excess: [],
        anchor: { taskId: "supabase:sch-a", memberId: "", personId: "ana" },
        onChanged: () => {},
        showDate: false,
        auditByBucket: audit,
      }),
    )
    assert.match(html, /Exceso fuera de período \(1\)/, "sección dedicada sin bucket")
    assert.match(html, /08:00 → 08:05/, "horario del gap fuera de período")
    assert.doesNotMatch(html, /Ver cortitos/, "sin bucket no hay desplegable de bucket")
  })
})
