/**
 * Cortitos en el `BachePersonDialog` (planilla) + Focos de hoy a todo ancho
 * (2026-09-24, rework-baches):
 *
 * Problema 1 — el modal de planilla mostraba `Exceso por período (N)` con
 * fecha + `Mañana (09:15–13:00) → 0 justificados · 14 pendientes` pero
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
 *   (el G completo, modelo 2026-09-30: la tolerancia no se resta) y flag de
 *   justificada; los aportes suman el total del período.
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
// Aportes (modelo 2026-09-30, G completo): 480 + 420 + 300 = 1200 s = 20 min.
const BUCKET: BacheExcessWindow = {
  date: DAY,
  period: "morning",
  seconds: 1200,
  justifiedMinutes: 0,
  pendingMinutes: 20,
  canJustify: true,
  canVoid: false,
  justifications: [],
}

/**
 * Render del bloque COMPARTIDO con los props que le pasa hoy el
 * `BachePersonDialog` (`showDate: false` desde 2026-09-30: el modal ya viene
 * acotado a un rango con su fecha en el encabezado, la fecha del período repetida
 * en cada card no aportaba nada).
 */
function renderBucket(
  audit: ReturnType<typeof groupTimelineGapsByExcessBucket> | undefined,
  props: Partial<{ readOnly: boolean; showDate: boolean }> = {},
): string {
  return renderToStaticMarkup(
    createElement(ExcessJustifyList, {
      excess: [BUCKET],
      anchor: { taskId: "planilla-task", memberId: "m1", personId: null },
      onChanged: () => {},
      showDate: false,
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
      [480, 420, 300],
      "aportes = G completo (modelo 2026-09-30, sin restar tolerancia)",
    )
    assert.equal(
      morning.reduce((sum, gap) => sum + gap.excessSeconds, 0),
      BUCKET.seconds,
      "Σ aportes = total del período",
    )
    assert.equal(morning[2]!.justified, true, "el flag de justificada viaja por gap")
  })

  it("un hueco cortito partido por una reunión lista TODOS sus tramos (piso M en el padre)", () => {
    // Padre de 6 min (M=2 min < 6 < 10) partido en 1 min + 5 min por el
    // almuerzo/reunión: el bucket cuenta el padre completo; el audit debe
    // listar los dos tramos aunque uno quede por debajo de M.
    const split = [
      {
        fromIso: "2026-09-24T13:00:00.000Z",
        toIso: "2026-09-24T13:01:00.000Z",
        seconds: 60,
        parentNetSeconds: 360,
        kind: "gap" as const,
      },
      {
        fromIso: "2026-09-24T13:01:00.000Z",
        toIso: "2026-09-24T13:06:00.000Z",
        seconds: 300,
        parentNetSeconds: 360,
        kind: "gap" as const,
      },
    ]
    const rows = groupTimelineGapsByExcessBucket(split, DAY, TOL).get(excessBucketFormKey(DAY, "morning")) ?? []
    assert.deepEqual(
      rows.map((gap) => gap.excessSeconds),
      [60, 300],
      "cada tramo aporta su neto completo: Σ = el padre",
    )
    assert.equal(
      rows.reduce((sum, gap) => sum + gap.excessSeconds, 0),
      360,
      "Σ aportes = neto del hueco padre (cierra con el bucket)",
    )
  })

  it("el bloque pinta período + cortitos sin repetir la fecha (forma del modal reportado)", () => {
    const html = renderBucket(groupTimelineGapsByExcessBucket(GAPS, DAY, TOL))
    assert.doesNotMatch(
      html,
      /2026-09-24/,
      "el modal no repite la fecha por período (showDate: false desde 2026-09-30)",
    )
    assert.match(html, /Mañana \(09:15–13:00\)/, "label canónico con rango")
    assert.match(html, /0 justificados · 20 pendientes/, "reparto del período (justificados vs pendientes)")
    assert.match(html, /Ver cortitos \(3\)/, "desplegable con los 3 gaps")
    assert.match(html, /10:00 → 10:08/, "horario HH:MM→HH:MM del gap")
    assert.match(html, /10:20 → 10:25/, "horario del tercer gap")
    assert.match(html, /Aporte 8 min/, "el aporte es el G completo (8 min)")
    assert.match(html, /Aporte 5 min/, "cuenta del gap justificado (5 min)")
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
  // Hueco en el piso M: aporte 0 (modelo 2026-09-30).
  const ZERO_MIN_GAP = { fromIso: "2026-09-24T13:06:00.000Z", toIso: "2026-09-24T13:08:00.000Z", seconds: TOL } // G == tol → aporte 0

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

describe("Fix PM 2026-10-11 — el modal de la PM arma los cortitos con las piezas del server", () => {
  // Las superficies PM (dashboard, vista baches, métricas) montan
  // `BachePersonDialog` SIN timeline cargada en el cliente: no pueden armar el
  // audit con `groupTimelineGapsByExcessBucket` como /seguimiento. El fetch
  // (`getBacheWindowsAction`) ahora devuelve las piezas (`data.auditGaps`,
  // misma extracción que los buckets, planilla Y plataforma) y el diálogo las
  // agrupa con la MISMA función compartida. La PM ve lo mismo que los
  // supervisores en ambos tipos de iniciativa.
  const PM_DIALOG_SOURCES = [
    "components/feature/pm-dashboard/alert-cards.tsx",
    "components/feature/baches/baches-view.tsx",
    "components/feature/baches/initiative-metrics.tsx",
  ]

  it("el diálogo construye el audit con las piezas del server cuando no recibe prop", () => {
    const dialog = readSource(PERSON_DIALOG)
    assert.match(dialog, /auditByBucket: auditByBucketProp/, "el prop explícito queda como prioridad")
    assert.match(dialog, /result\.data\.auditGaps/, "consume las piezas servidas")
    assert.match(dialog, /result\.data\.auditToleranceSeconds/, "tope M servido (hover del badge)")
    assert.match(dialog, /function auditFromServerPieces/, "helper de agrupación por fecha")
    assert.match(
      dialog,
      /auditPiecesByBucket\(pieces, toleranceSeconds\)/,
      "delega en la MISMA agrupación compartida que las superficies con timeline",
    )
    assert.match(dialog, /auditByBucket=\{auditByBucket\}/, "el bucket sigue recibiendo el audit efectivo")
  })

  it("el MemberDayDialog (Supabase) prefiere el audit servido, no la timeline best-effort", () => {
    const dialog = readSource("components/feature/seguimiento/member-dialog.tsx")
    assert.match(
      dialog,
      /setServerAudit\(\{ pieces: result\.data\.auditGaps/,
      "guarda las piezas que vienen con los buckets",
    )
    assert.match(
      dialog,
      /auditPiecesByBucket\(serverAudit\.pieces, serverAudit\.toleranceSeconds\)/,
      "usa las piezas del server como fuente primaria",
    )
    assert.match(
      dialog,
      /groupTimelineGapsByExcessBucket\(timeline\.gaps/,
      "la timeline queda como respaldo",
    )
  })

  it("las tres superficies PM montan el diálogo sin audit propio (el server lo cubre)", () => {
    for (const source of PM_DIALOG_SOURCES) {
      const text = readSource(source)
      assert.match(text, /BachePersonDialog/, `${source} monta el diálogo`)
      assert.doesNotMatch(text, /auditByBucket=/, `${source} no arma timeline: delega en el server`)
    }
  })

  it("las piezas del server (gap/self netted) agrupan con horario, aporte y tope", () => {
    const pieces = [
      { fromIso: "2026-09-24T13:00:00.000Z", toIso: "2026-09-24T13:06:00.000Z", seconds: 360, kind: "gap" as const },
      {
        fromIso: "2026-09-24T13:10:00.000Z",
        toIso: "2026-09-24T13:17:00.000Z",
        seconds: 420,
        kind: "self" as const,
        alreadyNetted: true,
      },
    ]
    const audit = groupTimelineGapsByExcessBucket(pieces, DAY, TOL)
    const morning = audit.get(excessBucketFormKey(DAY, "morning"))!
    assert.equal(morning.length, 2)
    assert.equal(morning[0]!.kind, "gap", "hueco entre tareas")
    assert.equal(morning[1]!.kind, "self", "remanente intra (en tarea)")
    assert.equal(morning[1]!.netted, true, "el remanente lleva el tope descontado")
    assert.equal(morning[1]!.topeSeconds, TOL, "el tope M viaja para el hover del badge")
    assert.equal(
      morning.reduce((sum, gap) => sum + gap.excessSeconds, 0),
      360 + 420,
      "Σ aportes = piezas completas",
    )
  })

  it("el server emite las piezas con los mismos gates que los buckets (planilla y plataforma)", () => {
    const core = readSource("lib/actions/pm-dashboard-core.ts")
    assert.match(core, /export type BacheAuditGapPiece/, "tipo de pieza servido")
    assert.match(core, /auditToleranceSeconds: sheetToleranceSeconds/, "M resuelto del path planilla")
    assert.match(core, /auditToleranceSeconds: toleranceSeconds/, "M de la iniciativa (plataforma)")
    assert.match(core, /netRangesOfGapSec/, "piezas = TRAMOS post-pausas (la unidad del bucket y de la timeline)")
    assert.match(core, /parentNetSeconds/, "gate R4.3 del padre (paridad con la timeline del supervisor)")
    assert.match(core, /intraBacheWindowsByMemberDate/, "gate R4 inter↔intra-bache padre")
    assert.match(core, /isSheetExcessCovered/, "mismo veredicto de cobertura que los buckets (planilla)")
    // Plataforma (2026-11-20): la cobertura ya NO descarta el hueco entero —
    // viaja al canónico y se PRORRATEA, igual que la timeline. El audit lista
    // exactamente los mismos tramos que el bucket.
    assert.match(
      core,
      /platformDayExcessGapRanges\(intervals, busy, toleranceSeconds, coverage\)/,
      "cobertura prorrateada en el canónico (paridad header ↔ buckets)",
    )
    assert.doesNotMatch(core, /isCovered: isExcessCovered/, "sin drop por hueco entero")
  })
})
