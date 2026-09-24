/**
 * Exceso DENTRO del timeline del usuario (2026-09-24, rework-baches):
 * - Día en línea: cada usuario trae su "Exceso por período" debajo de su
 *   timeline (por período, con cortitos auditables) — sin sección agregada
 *   por día/iniciativa (no duplica).
 * - Diálogo de miembro: `ExcessJustifyList` vive junto a su timeline (antes
 *   de la lista ≥10′) con el desplegable de cortitos por bucket
 *   (`auditByBucket` desde la timeline cargada, 0 queries).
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
  groupTimelineGapsByExcessBucket,
} from "@/components/feature/baches/excess-by-period"
import type { BacheExcessWindow } from "@/lib/actions/pm-dashboard"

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

  it("excluye micros bajo tolerancia, baches ≥10 min, cubiertos y fuera de período", () => {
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
        { fromIso: "2026-09-24T11:00:00.000Z", toIso: "2026-09-24T11:05:00.000Z", seconds: 300 },
      ],
      DAY,
      120,
    )
    assert.equal(byBucket.size, 1, "solo mañana aporta")
    assert.deepEqual(
      byBucket.get(excessBucketFormKey(DAY, "morning"))!.map((gap) => gap.fromIso),
      [MORNING_GAP.fromIso],
    )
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

  it("cada período se expande y lista los cortitos (horario, duración, justificada)", () => {
    const audit = groupTimelineGapsByExcessBucket(
      [{ ...MORNING_GAP, justified: true }, AFTERNOON_GAP],
      DAY,
      120,
    )
    const html = render([bucket(), bucket({ period: "afternoon", seconds: 1560, pendingMinutes: 26 })], audit)
    assert.match(html, /Exceso 14′ · 0 justificados · 14 pendientes|14′ · 0 justificados · 14 pendientes/)
    assert.match(html, /26′ · 0 justificados · 26 pendientes|26 pendientes/)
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

  it("el Día en línea trae el exceso dentro de cada fila (sin sección agregada)", () => {
    const view = readSource(VIEW)
    assert.match(view, /memberAudit/, "recorte por usuario dentro de su timeline")
    assert.match(view, /toleranceSeconds=\{pauseToleranceSeconds\}/, "el diálogo hereda la tolerancia vista (0 queries)")
    assert.doesNotMatch(view, /const excessAudit =/, "sin agregado por día/iniciativa (no duplica)")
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
