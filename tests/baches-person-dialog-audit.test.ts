/**
 * Cortitos en el `BachePersonDialog` (planilla) + Focos de hoy a todo ancho
 * (2026-09-24, rework-baches):
 *
 * Problema 1 — el modal de planilla mostraba `Exceso por período (N)` con
 * fecha + `Mañana (09:15–13:00) → 14′ · 0 justificados · 14 pendientes` pero
 * SIN el detalle de qué hora a qué hora ocurrió cada gap. Diagnóstico
 * confirmado: `BachePersonDialog` (detail-dialogs.tsx) montaba
 * `ExcessJustifyList` SIN `auditByBucket` (el desplegable `<details>Ver
 * cortitos</details>` nunca se pintaba), mientras `MemberDayDialog` sí lo
 * pasaba desde su timeline. Fix: `BachePersonDialog` acepta `auditByBucket`
 * opcional (0 queries nuevas) y la vista agregada de /seguimiento se lo pasa
 * desde `report.timelines` (ya cargadas, misma clasificación que el donut).
 *
 * Problema 2 — "Focos de hoy" compartía fila con "Trabajo vs baches" (1/3
 * del ancho) y se rompía con muchos miembros. Fix: Focos a todo ancho en su
 * propia fila; "Trabajo vs baches" baja a la fila siguiente, también a todo
 * ancho. Tokens/dark mode intactos (solo clases de grid).
 *
 * Reglas cubiertas:
 * - El detalle por gap trae horario HH:MM→HH:MM, duración cruda, aporte
 *   (crudo − tolerancia = exceso) y flag de justificada; los aportes suman el
 *   total del período (regla e79ab6a).
 * - Justificar/anular intacto; PM read-only (sin botones, con audit visible).
 * - 0 queries nuevas: el audit sale de timelines ya cargadas; el fetch del
 *   diálogo sigue siendo el MISMO `getBacheWindowsAction`.
 *
 * Harness: node:test puro; UI por `renderToStaticMarkup` sobre el componente
 * COMPARTIDO (ambos diálogos lo usan) + aserciones de fuente estilo R8.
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
const PERSON_DIALOG = "components/feature/pm-dashboard/detail-dialogs.tsx"

// 10:00 ART = 13:00Z (ART = UTC−3 fijo, sin DST).
const DAY = "2026-09-24"
const TOL = 120
const GAPS = [
  { fromIso: "2026-09-24T13:00:00.000Z", toIso: "2026-09-24T13:08:00.000Z", seconds: 480 },
  { fromIso: "2026-09-24T13:10:00.000Z", toIso: "2026-09-24T13:17:00.000Z", seconds: 420 },
  {
    fromIso: "2026-09-24T13:20:00.000Z",
    toIso: "2026-09-24T13:25:00.000Z",
    seconds: 300,
    justified: true,
  },
]
// Aportes: 360 + 300 + 180 = 840 s = 14 min (cierra con el bucket).
const BUCKET: BacheExcessWindow = {
  date: DAY,
  period: "morning",
  seconds: 840,
  justifiedMinutes: 0,
  pendingMinutes: 14,
  canJustify: true,
  canVoid: false,
  justifications: [],
}

/** Render del bloque COMPARTIDO con los defaults del `BachePersonDialog` (showDate: true). */
function renderBucket(
  audit: ReturnType<typeof groupTimelineGapsByExcessBucket> | undefined,
  props: Partial<{ readOnly: boolean }> = {},
): string {
  return renderToStaticMarkup(
    createElement(ExcessJustifyList, {
      excess: [BUCKET],
      anchor: { taskId: "planilla-task", memberId: "m1", personId: null },
      onChanged: () => {},
      ...(audit ? { auditByBucket: audit } : null),
      ...props,
    }),
  )
}

describe("Problema 1 — el modal de planilla muestra los cortitos con horario y aportes", () => {
  it("el audit agrupa por bucket con horario, cruda, aporte y justificada (suma el total)", () => {
    const audit = groupTimelineGapsByExcessBucket(GAPS, DAY, TOL)
    const morning = audit.get(excessBucketFormKey(DAY, "morning"))!
    assert.equal(morning.length, 3)
    assert.deepEqual(
      morning.map((gap) => gap.excessSeconds),
      [360, 300, 180],
      "aportes (cruda − tolerancia), no las crudas",
    )
    assert.equal(
      morning.reduce((sum, gap) => sum + gap.excessSeconds, 0),
      BUCKET.seconds,
      "Σ aportes = total del período",
    )
    assert.equal(morning[2]!.justified, true, "el flag de justificada viaja por gap")
  })

  it("el bloque pinta fecha + período + cortitos (forma del modal reportado)", () => {
    const html = renderBucket(groupTimelineGapsByExcessBucket(GAPS, DAY, TOL))
    assert.match(html, /2026-09-24/, "la fecha del período (showDate del diálogo de planilla)")
    assert.match(html, /Mañana \(09:15–13:00\)/, "label canónico con rango")
    assert.match(html, /14′ · 0 justificados · 14 pendientes/, "total del período")
    assert.match(html, /Ver cortitos \(3\)/, "desplegable con los 3 gaps")
    assert.match(html, /10:00 → 10:08/, "horario HH:MM→HH:MM del gap")
    assert.match(html, /10:20 → 10:25/, "horario del tercer gap")
    assert.match(html, /8 min − 2 min tol\. = 6 min/, "cruda − tolerancia = aporte")
    assert.match(html, /5 min − 2 min tol\. = 3 min/, "cuenta del gap justificado")
    assert.match(html, /justificado/, "flag de justificada visible")
  })

  it("justificar intacto y PM read-only con audit visible", () => {
    const audit = groupTimelineGapsByExcessBucket(GAPS, DAY, TOL)
    const html = renderBucket(audit)
    assert.match(html, />Justificar</, "el supervisor justifica desde el bucket con cortitos")
    const readOnly = renderBucket(audit, { readOnly: true })
    assert.match(readOnly, /Ver cortitos \(3\)/, "el audit es lectura, visible para PM")
    assert.doesNotMatch(readOnly, /Justificar/, "sin controles en read-only")
    assert.doesNotMatch(readOnly, /Anular/)
  })

  it("BachePersonDialog acepta auditByBucket opcional y lo reenvía (0 queries nuevas)", () => {
    const dialog = readSource(PERSON_DIALOG)
    assert.match(dialog, /auditByBucket\?:/, "prop opcional en BachePersonDialogProps")
    assert.match(dialog, /auditByBucket=\{auditByBucket\}/, "el bucket recibe sus cortitos")
    const calls = dialog.match(/getBacheWindowsAction\(/g) ?? []
    assert.equal(calls.length, 2, "carga + refresh PRE-EXISTENTES, 0 fetches nuevos")
    for (const forbidden of ["getMemberDayTimelineAction", "listDeliveriesByRange", "computeSheetExcessBuckets"]) {
      assert.doesNotMatch(dialog, new RegExp(forbidden), `no debe usar ${forbidden}`)
    }
  })

  it("la vista agregada arma el audit de report.timelines y lo pasa al diálogo de planilla", () => {
    const view = readSource(VIEW)
    assert.match(
      view,
      /import \{[^}]*groupTimelineGapsByExcessBucket[^}]*\} from "@\/components\/feature\/baches\/excess-by-period"/,
      "reusa el agrupador canónico (misma clasificación que el donut)",
    )
    assert.match(view, /report\.timelines\[sheetDrillKey\]/, "timeline YA cargada del reporte")
    assert.match(view, /auditByBucket=\{sheetAuditByBucket\}/, "el diálogo de planilla recibe sus cortitos")
  })
})

describe("Problema 2 — Focos de hoy a todo ancho, Trabajo vs baches debajo", () => {
  it("Focos ocupa su propia fila a todo ancho y Trabajo vs baches la siguiente", () => {
    const view = readSource(VIEW)
    assert.match(
      view,
      /<AppleCard className="flex flex-col overflow-hidden lg:col-span-3 lg:h-\[600px\]">/,
      "Focos a todo ancho con la altura/scroll intactos",
    )
    const focosAt = view.indexOf("Focos de hoy")
    const trabajoAt = view.indexOf("<AppleCardTitle>Trabajo vs baches")
    assert.ok(focosAt !== -1 && trabajoAt !== -1 && focosAt < trabajoAt, "Focos antes que Trabajo vs baches")
    // La card que contiene el título es la de Trabajo vs baches a todo ancho
    // ("<AppleCard " con espacio: el título `<AppleCardTitle` también
    // empieza con `<AppleCard` y no debe matchear).
    const trabajoCardAt = view.lastIndexOf("<AppleCard ", trabajoAt)
    const trabajoCard = view.slice(trabajoCardAt, trabajoAt)
    assert.match(trabajoCard, /lg:col-span-3/, "Trabajo vs baches en su propia fila a todo ancho")
    assert.equal(
      (view.match(/lg:col-span-3/g) ?? []).length,
      5,
      "Día en línea + Tareas por franja + Focos + Trabajo vs baches + Tareas, sin huecos en la grilla",
    )
  })
})

describe("Regresión 2026-09-24 — el diálogo de planilla NUNCA lista aportes 0", () => {
  // Filas reportadas ("10:06 → 10:10 · 3 min − 3 min tol. = 0 min"): aportes
  // en segundos > 0 que redondean a "0 min" en display. Camino: vista
  // agregada de /seguimiento arma `sheetAuditByBucket` con
  // `groupTimelineGapsByExcessBucket` desde `report.timelines` y se lo pasa
  // al `BachePersonDialog` (showDate: true) — el MISMO agrupador que usa el
  // `MemberDayDialog`, así que el filtro vale para ambos diálogos.
  // Aporte en segundos > 0 que redondea a "0 min" en display (caso real:
  // "10:06 → 10:10 · 3 min − 3 min tol. = 0 min").
  const ZERO_MIN_GAP = { fromIso: "2026-09-24T13:06:00.000Z", toIso: "2026-09-24T13:08:20.000Z", seconds: 140 } // aporte 20 s → "= 0 min"

  it("el agrupador excluye el aporte 0 min del bucket de planilla", () => {
    const audit = groupTimelineGapsByExcessBucket([...GAPS, ZERO_MIN_GAP], DAY, TOL)
    assert.deepEqual(
      audit.get(excessBucketFormKey(DAY, "morning"))!.map((gap) => gap.fromIso),
      GAPS.map((gap) => gap.fromIso),
      "solo filas con aporte visible",
    )
  })

  it("el bloque con defaults del BachePersonDialog no pinta filas = 0 min y el conteo coincide", () => {
    const audit = groupTimelineGapsByExcessBucket([...GAPS, ZERO_MIN_GAP], DAY, TOL)
    const html = renderBucket(audit)
    assert.match(html, /Ver cortitos \(3\)/, "desplegable con las 3 filas visibles")
    assert.match(html, /· 3 gaps/, "el conteo del header cuenta solo las filas listadas")
    assert.doesNotMatch(html, /= 0 min/, "ninguna fila de aporte 0")
    assert.doesNotMatch(html, /10:06 →/, "el horario del gap filtrado no aparece")
    assert.match(html, /10:00 → 10:08/, "los gaps con aporte visible siguen listados")
  })

  it("las filas visibles suman el total del bucket", () => {
    const audit = groupTimelineGapsByExcessBucket(GAPS, DAY, TOL)
    const morning = audit.get(excessBucketFormKey(DAY, "morning"))!
    assert.equal(
      morning.reduce((sum, gap) => sum + gap.excessSeconds, 0),
      BUCKET.seconds,
      "Σ aportes = total del período",
    )
  })
})
