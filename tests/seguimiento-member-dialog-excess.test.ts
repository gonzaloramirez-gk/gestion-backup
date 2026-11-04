/**
 * Exceso y cambios de iniciativa en el diálogo de miembro (/seguimiento) —
 * WU3 (T7) de `seguimiento-baches-consistency`, 2026-09-24.
 *
 * Reglas cubiertas:
 * - R4/D4 + UNION 2026-09-28: el diálogo consume `result.data.switches` (ya
 *   fetcheados por `getBacheWindowsAction`) y ADEMÁS conserva la derivación
 *   local: el hueco cae cuando LO VE el server O el `externalWork` (ms, helper
 *   compartido — estable en todas las superficies).
 *   `buildSingleModalGaps` gana `preloadedSwitches` con **default legacy**: sin
 *   el quinto argumento el comportamiento es exactamente el de siempre.
 * - R4/C2: el exceso por período se pinta con el componente COMPARTIDO
 *   `ExcessJustifyList` alimentado por `result.data.excess` (WU3.5: además de
 *   mostrarlo, el supervisor lo justifica/anula con el MISMO flujo 083/D7).
 * - R8: 0 queries nuevas — el exceso y los switches salen del MISMO fetch que
 *   ya traía los justificados (aserción de fuente sobre `member-dialog.tsx`).
 *
 * Harness: node:test puro + BD temporal (mismo patrón que
 * `tests/member-dialog-external-coverage.test.ts`).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { beforeEach, describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Client } from "@libsql/client"

import { buildSingleModalGaps } from "@/components/feature/seguimiento/member-dialog"
import { ExcessByPeriod } from "@/components/feature/baches/excess-by-period"
import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { listDeliveriesByDateAndSchema, upsertInitiative } from "@/lib/db/repos/initiatives"
import { getMemberDayExternalWork } from "@/lib/services/seguimiento"
import type { BacheExcessWindow, BacheSwitchWindow } from "@/lib/actions/pm-dashboard"
import type { ExternalWorkInterval } from "@/lib/domain/seguimiento"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-08"

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, 8, hour + 3, minute, second)).toISOString()
}

/** Entrega cruda (misma forma que devuelve el repo) para `buildSingleModalGaps`. */
function row(taskId: string, endH: number, endM: number, durationSeconds: number): InitiativeDeliveryRow {
  return {
    task_id: taskId,
    submitted_at: artIso(endH, endM),
    duration_seconds: durationSeconds,
    attempt_number: 1,
    schema_id: "sch-a",
    initiative_name: "Iniciativa A",
  } as InitiativeDeliveryRow
}

function work(startH: number, startM: number, endH: number, endM: number, initiativeName: string | null): ExternalWorkInterval {
  return {
    startMs: new Date(artIso(startH, startM)).getTime(),
    endMs: new Date(artIso(endH, endM)).getTime(),
    initiativeName,
  }
}

// Dos tareas cortas (<10′) dejan un hueco 10:10 → 11:00 (50 min, bache).
const GAP_ROWS = [row("t-a", 10, 10, 60), row("t-b", 11, 1, 60)]
// Trabajo de la persona en OTRA iniciativa, dentro del hueco.
const COVERING_WORK = [work(10, 30, 10, 45, "Iniciativa B")]
// Forma EXACTA que devuelve `getBacheWindowsAction` para ese hueco: el tramo
// realmente cubierto (prorrateo 2026-10-20), no la ventana padre.
const SERVER_SWITCH: BacheSwitchWindow = {
  date: DAY,
  from: "10:30",
  to: "10:45",
  seconds: 15 * 60,
  coveredBy: ["Iniciativa B"],
}

// ---------------------------------------------------------------------------
// buildSingleModalGaps — consume los switches del fetch (R4/D4)
// ---------------------------------------------------------------------------

describe("buildSingleModalGaps — switches del fetch (R4/D4)", () => {
  it("legacy (sin 5° arg): deriva la cobertura del externalWork como siempre", () => {
    const legacy = buildSingleModalGaps(GAP_ROWS, DAY, COVERING_WORK, [])
    assert.equal(legacy.gaps.length, 1)
    assert.equal(legacy.gaps[0]!.seconds, 35 * 60, "50′ − 15′ cubiertos")
    assert.equal(legacy.switches.length, 1)
    assert.equal(legacy.switches[0]!.from, "10:30")
    assert.equal(legacy.switches[0]!.to, "10:45")
    assert.equal(legacy.switches[0]!.seconds, 15 * 60)
    assert.deepEqual(legacy.switches[0]!.coveredBy, ["Iniciativa B"])
    assert.equal(legacy.totals.switchCount, 1)

    // Control: sin cobertura el mismo hueco es bache normal.
    const plain = buildSingleModalGaps(GAP_ROWS, DAY, [], [])
    assert.equal(plain.gaps.length, 1)
    assert.equal(plain.switches.length, 0)
  })

  it("preloaded: consume el switch del server sin re-derivar (externalWork vacío)", () => {
    const consumed = buildSingleModalGaps(GAP_ROWS, DAY, [], [], [SERVER_SWITCH])
    assert.equal(consumed.switches.length, 1)
    assert.deepEqual(consumed.switches[0], { key: `${DAY}|10:30|10:45`, ...SERVER_SWITCH })
    // El tramo cubierto NO se cuenta como bache: queda el remanente de 35′.
    assert.equal(consumed.gaps.length, 1)
    assert.equal(consumed.gaps[0]!.seconds, 35 * 60)
    assert.equal(consumed.totals.count, 1)
    assert.equal(consumed.totals.switchCount, 1)
  })

  it("preloaded [] NO es autoritativo exclusivo: UNION con el externalWork local (switch-vs-bache 2026-09-28)", () => {
    const consumed = buildSingleModalGaps(GAP_ROWS, DAY, COVERING_WORK, [], [])
    // El server no trae switches pero el trabajo local sí cubre 15′ del hueco:
    // el resto sigue siendo bache (prorrateo).
    assert.equal(consumed.gaps.length, 1)
    assert.equal(consumed.gaps[0]!.seconds, 35 * 60)
    assert.equal(consumed.switches.length, 1)
    assert.deepEqual(consumed.switches[0]!.coveredBy, ["Iniciativa B"])
    // Control: sin cobertura local el mismo hueco sigue siendo bache.
    const plain = buildSingleModalGaps(GAP_ROWS, DAY, [], [], [])
    assert.equal(plain.switches.length, 0)
    assert.equal(plain.gaps.length, 1)
  })

  it("envelope del server con parts: prorratea con los tramos exactos (no sobre-cubre)", () => {
    const envelope: BacheSwitchWindow = {
      date: DAY,
      from: "10:10",
      to: "11:00",
      seconds: 15 * 60,
      coveredBy: ["Iniciativa B"],
      parts: [{ from: "10:30", to: "10:45", seconds: 15 * 60 }],
    }
    const result = buildSingleModalGaps(GAP_ROWS, DAY, [], [], [envelope])
    // La cobertura real es 10:30–10:45: quedan 35′ de bache, no 0.
    assert.equal(result.gaps.length, 1)
    assert.equal(result.gaps[0]!.seconds, 35 * 60)
    assert.equal(result.switches.length, 1)
    assert.equal(result.switches[0]!.seconds, 15 * 60)
    assert.equal(result.switches[0]!.from, "10:10")
    assert.equal(result.switches[0]!.to, "11:00")
  })

  it("paridad exacta: la lista del server == lo que antes se re-derivaba", () => {
    const legacy = buildSingleModalGaps(GAP_ROWS, DAY, COVERING_WORK, []).switches
    const consumed = buildSingleModalGaps(GAP_ROWS, DAY, [], [], [SERVER_SWITCH]).switches
    assert.equal(legacy.length, 1)
    assert.deepEqual(consumed, legacy)
  })

  it("ordena ASC aunque el server entregue la lista DESC", () => {
    const desc: BacheSwitchWindow[] = [
      { date: DAY, from: "15:00", to: "15:30", seconds: 1800, coveredBy: ["B"] },
      { date: DAY, from: "10:10", to: "11:00", seconds: 3000, coveredBy: ["C"] },
    ]
    const consumed = buildSingleModalGaps(GAP_ROWS, DAY, [], [], desc)
    assert.deepEqual(consumed.switches.map((item) => item.from), ["10:10", "15:00"])
  })
})

// ---------------------------------------------------------------------------
// ExcessByPeriod — bucket del diálogo (result.data.excess)
// ---------------------------------------------------------------------------

describe("ExcessByPeriod — bucket del diálogo (R4/C2)", () => {
  // Objeto con el shape REAL de `result.data.excess` (superset con permisos).
  const DIALOG_EXCESS: BacheExcessWindow[] = [
    {
      date: DAY,
      period: "morning",
      seconds: 1680,
      justifiedMinutes: 0,
      pendingMinutes: 28,
      canJustify: true,
      canVoid: false,
      justifications: [],
    },
  ]

  const render = (excess: readonly BacheExcessWindow[]): string =>
    renderToStaticMarkup(createElement(ExcessByPeriod, { excess }))

  it("pinta el exceso del fetch con el formato canónico y sin filtrar campos extra", () => {
    const html = render(DIALOG_EXCESS)
    assert.match(html, /Exceso por período/)
    assert.match(html, /Mañana \(09:15–13:00\)/)
    assert.match(html, /28 min · 1680 s/)
    // Solo período/segundos llegan al markup (los permisos/justificados no).
    assert.doesNotMatch(html, /pendingMinutes|justifications|canVoid/)
  })

  it("sin exceso no pinta nada (el diálogo no repite el guard)", () => {
    assert.equal(render([]), "")
  })
})

// ---------------------------------------------------------------------------
// 0 queries nuevas (R8) — aserción de fuente sobre el diálogo
// ---------------------------------------------------------------------------

const DIALOG_SOURCE = readFileSync(
  fileURLToPath(new URL("../components/feature/seguimiento/member-dialog.tsx", import.meta.url)),
  "utf8",
)

describe("0 queries nuevas (R8) — aserción de fuente del diálogo", () => {
  it("monta el componente compartido y consume result.data.excess/switches", () => {
    assert.match(
      DIALOG_SOURCE,
      /import \{[^}]*ExcessJustifyList[^}]*\} from "@\/components\/feature\/baches\/excess-by-period"/,
      "debe importar el bloque compartido de exceso",
    )
    assert.match(DIALOG_SOURCE, /<ExcessJustifyList/)
    assert.match(DIALOG_SOURCE, /excess=\{excessBuckets\}/)
    assert.match(DIALOG_SOURCE, /result\.data\.excess/)
    assert.match(DIALOG_SOURCE, /result\.data\.switches/)
  })

  it("los datos salen del MISMO fetch del detalle (sin query adicional)", () => {
    // UNA sola carga: el payload del detalle ya trae ventanas, switches, exceso,
    // audit y reuniones (perf 2026-11-03). El refresh de justificados sigue
    // usando `getBacheWindowsAction` para SU relectura puntual: 1 llamada.
    assert.equal((DIALOG_SOURCE.match(/getMemberDayDetailAction\(/g) ?? []).length, 1)
    assert.equal((DIALOG_SOURCE.match(/getBacheWindowsAction\(/g) ?? []).length, 1)
    // Los tres datos del fetch se guardan JUNTOS (una sola fuente).
    assert.match(DIALOG_SOURCE, /setJustifyWindows\(result\.data\.bache\.windows\)/)
    assert.match(DIALOG_SOURCE, /setSwitchWindows\(result\.data\.bache\.switches\)/)
    assert.match(DIALOG_SOURCE, /setExcessBuckets\(result\.data\.bache\.excess\)/)
    // Ninguna lectura nueva de exceso/switches.
    for (const forbidden of [
      "getActiveExcessForRange",
      "listDeliveriesByRange",
      "listActiveExcessForTask",
      "computeSheetExcessBuckets",
    ]) {
      assert.doesNotMatch(DIALOG_SOURCE, new RegExp(forbidden), `no debe usar ${forbidden}`)
    }
  })

  it("pasa los switches precalculados a buildSingleModalGaps", () => {
    assert.match(DIALOG_SOURCE, /switchWindows \?\? undefined/)
  })
})

// ---------------------------------------------------------------------------
// Paridad con el server (BD temp): switches del fetch == derivación del diálogo
// ---------------------------------------------------------------------------

describe("paridad con el server (BD): switches del fetch == derivación del diálogo", () => {
  let db: Client

  beforeEach(async () => {
    await resetDb()
    db = await testDb()
  })

  async function seedDay(): Promise<{ memberId: string; personId: string }> {
    const personId = "juan.rotacion"
    const memberId = "member-juan"
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      args: ["user-sup", "sup", "hash", "supervisor", "M6", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
      args: [personId, personId, "Juan Rotacion", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
      args: [memberId, "user-sup", personId, "Juan Rotacion"],
    })
    await upsertInitiative({ schemaId: "sch-a", name: "Iniciativa A" })
    await upsertInitiative({ schemaId: "sch-b", name: "Iniciativa B" })
    // self 09:00→09:36 (36′ = bache) + hueco 09:36→10:00 (24′) cubierto por B.
    const deliveries: Array<[number, string, string, string, number]> = [
      [401, "sch-a", "t1", artIso(9, 36), 36 * 60],
      [402, "sch-a", "t2", artIso(10, 5), 5 * 60],
      [403, "sch-b", "b1", artIso(9, 55), 15 * 60],
    ]
    for (const [eventId, schemaId, taskId, submittedAt, durationSeconds] of deliveries) {
      await db.execute({
        sql: `INSERT INTO initiative_deliveries (event_id, schema_id, task_id, rpc_username, rpc_full_name, submitted_at, art_date, duration_seconds, attempt_number)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        args: [eventId, schemaId, taskId, personId, "Juan Rotacion", submittedAt, DAY, durationSeconds],
      })
    }
    return { memberId, personId }
  }

  it("el switch del server alimenta el diálogo y el hueco cubierto no es bache", async () => {
    const { memberId, personId } = await seedDay()

    // Lo que el diálogo YA fetchea (getBacheWindowsAction → core), mismo scope.
    const result = await getBacheWindowsCore(
      "supabase:sch-a",
      "",
      DAY,
      DAY,
      { userId: "user-sup", role: "supervisor" },
      personId,
    )
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.switches.length, 1)
    assert.equal(result.data.switches[0]!.from, "09:40")
    assert.equal(result.data.switches[0]!.to, "09:55")
    assert.deepEqual(result.data.switches[0]!.coveredBy, ["Iniciativa B"])

    // Camino del diálogo: filas del día + cobertura externa + switches del fetch.
    const rows = await listDeliveriesByDateAndSchema(DAY, "sch-a")
    const externalWork = await getMemberDayExternalWork("user-sup", DAY, "sch-a", memberId)
    const legacy = buildSingleModalGaps(rows, DAY, externalWork, [])
    const consumed = buildSingleModalGaps(rows, DAY, externalWork, [], result.data.switches)

    // Paridad: consumir el fetch da EXACTAMENTE lo que se re-deriva.
    assert.equal(legacy.switches.length, 1)
    assert.equal(legacy.switches[0]!.from, "09:40")
    assert.equal(legacy.switches[0]!.to, "09:55")
    assert.deepEqual(legacy.switches[0]!.coveredBy, ["Iniciativa B"])
    assert.deepEqual(consumed.switches, legacy.switches)
    // El tramo cubierto no se cuenta como bache en ninguna de las dos rutas.
    assert.equal(consumed.gaps.length, legacy.gaps.length)
    assert.equal(consumed.gaps.some((gap) => gap.from === "09:36"), false)
  })
})
