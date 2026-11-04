/**
 * Justificar/anular el exceso por período DESDE el diálogo de miembro
 * (/seguimiento) — WU3.5 de `seguimiento-baches-consistency`, 2026-09-24.
 *
 * Reglas cubiertas:
 * - R4/D7: el diálogo de miembro y el del PM montan el MISMO bloque
 *   interactivo `ExcessJustifyList`; el supervisor justifica (motivo+link+
 *   slider) y anula por período reusando `anchorKind='excess'` (083). El PM
 *   sigue read-only (gate server-side).
 * - R7.3 (clamp O2): un pedido por encima del bucket se capea a `min(pedido,
 *   bucket)`; el pendiente nunca queda negativo.
 * - R8: 0 queries nuevas — el bloque consume `result.data.excess` y refresca el
 *   MISMO fetch de `getBacheWindowsAction` (aserción de fuente).
 *
 * Harness: node:test + BD temporal (mismo patrón que
 * `tests/seguimiento-member-dialog-excess.test.ts`).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { beforeEach, describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Client } from "@libsql/client"

import { ExcessJustifyList } from "@/components/feature/baches/excess-by-period"
import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { createGapJustificationCore, voidGapJustificationCore } from "@/lib/actions/gap-justifications-core"
import { upsertInitiative } from "@/lib/db/repos/initiatives"
import type { BacheExcessWindow } from "@/lib/actions/pm-dashboard"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const DAY = "2026-09-08"
const SUP = "user-sup"
const PERSON = "ana.exceso"
const MEMBER = "member-ana"
const SCHEMA = "sch-a"
/** Ancla EXACTA del diálogo de miembro para Supabase. */
const TASK = `supabase:${SCHEMA}`
const VIEWER = { userId: SUP, role: "supervisor" }
// El gate real mira `viewer.role` (no la fila de users): "pm" ⇒ canJustify/canVoid false.
const PM_VIEWER = { userId: SUP, role: "pm" }

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, 8, hour + 3, minute, second)).toISOString()
}

/**
 * Persona con 11 entregas cortas de 1 min cada 10 min (09:16→10:56): 10 huecos
 * de 9 min en la mañana → exceso raw 70 min (9−2 de tolerancia) → bucket 60
 * (tope 1 h). Sin tareas ≥10 min ⇒ cero bache (solo exceso).
 */
async function seedDay(): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [SUP, SUP, "hash", "supervisor", "M6", new Date().toISOString()],
  })
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [PERSON, PERSON, "Ana Exceso", new Date().toISOString()],
  })
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
    args: [MEMBER, SUP, PERSON, "Ana Exceso"],
  })
  await upsertInitiative({ schemaId: SCHEMA, name: "Iniciativa A" })

  const ends: Array<[number, number]> = Array.from({ length: 11 }, (_, index) => {
    const total = 9 * 60 + 16 + index * 10
    return [Math.floor(total / 60), total % 60] as [number, number]
  })
  let eventId = 500
  for (let index = 0; index < ends.length; index += 1) {
    const [hour, minute] = ends[index]!
    await db.execute({
      sql: `INSERT INTO initiative_deliveries (event_id, schema_id, task_id, rpc_username, rpc_full_name, submitted_at, art_date, duration_seconds, attempt_number)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      args: [eventId++, SCHEMA, `t${index}`, PERSON, "Ana Exceso", artIso(hour, minute), DAY, 60],
    })
  }
}

// ---------------------------------------------------------------------------
// Render según permisos (R4/D7)
// ---------------------------------------------------------------------------

describe("ExcessJustifyList — render según permisos (R4/D7)", () => {
  const bucket = (over: Partial<BacheExcessWindow> = {}): BacheExcessWindow => ({
    date: DAY,
    period: "morning",
    seconds: 3600,
    justifiedMinutes: 0,
    pendingMinutes: 60,
    canJustify: true,
    canVoid: false,
    justifications: [],
    ...over,
  })

  const render = (
    excess: readonly BacheExcessWindow[],
    props: Partial<{ readOnly: boolean; showDate: boolean }> = {},
  ): string =>
    renderToStaticMarkup(
      createElement(ExcessJustifyList, {
        excess,
        anchor: { taskId: TASK, memberId: "", personId: PERSON },
        onChanged: () => {},
        ...props,
      }),
    )

  it("supervisor con canJustify: pinta la fila del bucket y el botón Justificar", () => {
    const html = render([bucket()])
    assert.match(html, /Exceso por período \(1\)/)
    assert.match(html, /Mañana \(09:15–13:00\)/)
    assert.match(html, /0 justificados · 60 pendientes/)
    assert.match(html, />Justificar</)
  })

  it("readOnly (gate UI del PM): NO pinta controles de justificar/anular", () => {
    const html = render([bucket()], { readOnly: true })
    assert.match(html, /Mañana \(09:15–13:00\)/)
    assert.doesNotMatch(html, /Justificar/)
  })

  it("canJustify false (lo que el server devuelve al PM): NO pinta el botón", () => {
    const html = render([bucket({ canJustify: false })])
    assert.doesNotMatch(html, /Justificar/)
  })

  it("una fila activa con canVoid pinta motivo, link y Anular", () => {
    const html = render([
      bucket({
        justifiedMinutes: 30,
        pendingMinutes: 30,
        canVoid: true,
        justifications: [
          {
            id: "j1",
            minutes: 30,
            motive: "micro-pausas de coordinación",
            link: "https://example.test/ticket",
            authorUserId: SUP,
            authorName: "Sup",
            createdAt: `${DAY}T10:00:00.000Z`,
          },
        ],
      }),
    ])
    assert.match(html, /micro-pausas de coordinación · 30′/)
    assert.match(html, /Ver link/)
    assert.match(html, />Anular</)
    assert.match(html, /Justificar restante \(30′\)/)
  })

  it("showDate=false omite la fecha (diálogo de un solo día)", () => {
    assert.match(render([bucket()]), new RegExp(DAY))
    assert.doesNotMatch(render([bucket()], { showDate: false }), new RegExp(DAY))
  })

  it("sin exceso no pinta nada (el consumidor no repite el guard)", () => {
    assert.equal(render([]), "")
  })
})

// ---------------------------------------------------------------------------
// Sin duplicar UI (D7): un solo bloque interactivo, un solo flujo 083
// ---------------------------------------------------------------------------

const BACHES_SOURCE = readFileSync(
  fileURLToPath(new URL("../components/feature/baches/excess-by-period.tsx", import.meta.url)),
  "utf8",
)
const PM_SOURCE = readFileSync(
  fileURLToPath(new URL("../components/feature/pm-dashboard/detail-dialogs.tsx", import.meta.url)),
  "utf8",
)
const DIALOG_SOURCE = readFileSync(
  fileURLToPath(new URL("../components/feature/seguimiento/member-dialog.tsx", import.meta.url)),
  "utf8",
)

describe("sin duplicar UI (D7)", () => {
  it("el flujo del exceso vive UNA sola vez, con el payload 083", () => {
    assert.match(BACHES_SOURCE, /export function ExcessJustifyList/)
    assert.match(BACHES_SOURCE, /anchorKind: "excess"/)
    assert.match(BACHES_SOURCE, /excessPeriod: bucket\.period/)
    assert.match(BACHES_SOURCE, /gapDate: bucket\.date/)
    assert.match(BACHES_SOURCE, /createGapJustificationAction/)
    assert.match(BACHES_SOURCE, /voidGapJustificationAction/)
  })

  it("el diálogo del PM consume el bloque compartido (sin form inline propio)", () => {
    assert.match(PM_SOURCE, /<ExcessJustifyList/)
    assert.match(PM_SOURCE, /from "@\/components\/feature\/baches\/excess-by-period"/)
    for (const gone of ["handleExcessSubmit", "excessMotive", "excessSelMinutes", "excessFormError"]) {
      assert.doesNotMatch(PM_SOURCE, new RegExp(gone), `el PM no debe conservar ${gone}`)
    }
  })

  it("el diálogo de miembro monta el bloque con el ancla y el refresh del MISMO fetch", () => {
    assert.match(DIALOG_SOURCE, /<ExcessJustifyList/)
    assert.match(
      DIALOG_SOURCE,
      /anchor=\{\{ taskId: justifyTaskId, memberId: "", personId: cleanPersonId \}\}/,
    )
    assert.match(DIALOG_SOURCE, /onChanged=\{refreshAfterExcess\}/)
    assert.match(DIALOG_SOURCE, /readOnly=\{readOnly\}/)
  })

  it("0 queries nuevas (R8): el diálogo no agrega lecturas de exceso", () => {
    // La carga entra por el payload único del detalle; `getBacheWindowsAction`
    // queda SOLO para releer justificados después de justificar/anular.
    assert.equal(
      (DIALOG_SOURCE.match(/getBacheWindowsAction\(/g) ?? []).length,
      1,
      "una sola llamada: el refresh de justificados",
    )
    assert.equal(
      (DIALOG_SOURCE.match(/getMemberDayDetailAction\(/g) ?? []).length,
      1,
      "la carga usa la acción única del detalle",
    )
    for (const forbidden of [
      "getActiveExcessForRange",
      "listActiveExcessForTask",
      "computeSheetExcessBuckets",
      "loadSupabaseExcessBucketsForPersonDate",
    ]) {
      assert.doesNotMatch(DIALOG_SOURCE, new RegExp(forbidden), `no debe usar ${forbidden}`)
    }
  })
})

// ---------------------------------------------------------------------------
// Round-trip por el ancla exacta del diálogo (Supabase: persona + período)
// ---------------------------------------------------------------------------

describe("diálogo de miembro (scope Supabase): justificar → baja el pendiente; anular → lo revierte", () => {
  it("round-trip con el MISMO ancla del diálogo (supabase:<schema>|persona|fecha|período)", async () => {
    await seedDay()
    let result = await getBacheWindowsCore(TASK, "", DAY, DAY, VIEWER, PERSON)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.excess.length, 1)
    const before = result.data.excess[0]!
    assert.equal(before.period, "morning")
    assert.equal(before.seconds, 3600)
    assert.equal(before.pendingMinutes, 60)
    assert.equal(before.canJustify, true)
    assert.deepEqual(before.justifications, [])

    // Exactamente lo que envía el form del diálogo (memberId "" ⇒ ancla por persona).
    const created = await createGapJustificationCore(SUP, {
      taskId: TASK,
      memberId: "",
      personId: PERSON,
      gapDate: DAY,
      minutes: 30,
      motive: "micro-pausas de coordinación",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(created.ok, true)
    if (!created.ok) return

    result = await getBacheWindowsCore(TASK, "", DAY, DAY, VIEWER, PERSON)
    assert.equal(result.ok, true)
    if (!result.ok) return
    const after = result.data.excess[0]!
    assert.equal(after.justifiedMinutes, 30)
    assert.equal(after.pendingMinutes, 30)
    assert.equal(after.canVoid, true)
    assert.equal(after.justifications.length, 1)
    assert.equal(after.justifications[0]!.id, created.data.id)

    // Anular por el id (botón del diálogo).
    const voided = await voidGapJustificationCore(SUP, created.data.id)
    assert.equal(voided.ok, true)
    result = await getBacheWindowsCore(TASK, "", DAY, DAY, VIEWER, PERSON)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.excess[0]!.pendingMinutes, 60)
    assert.deepEqual(result.data.excess[0]!.justifications, [])
  })

  it("clamp O2 (R7.3): pedir más que el bucket se capea; el pendiente nunca queda negativo", async () => {
    await seedDay()
    const over = await createGapJustificationCore(SUP, {
      taskId: TASK,
      memberId: "",
      personId: PERSON,
      gapDate: DAY,
      minutes: 90,
      motive: "x",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(over.ok, true)
    if (!over.ok) return
    assert.equal(Number(over.data.minutes), 60, "se persiste min(pedido, bucket)")

    const result = await getBacheWindowsCore(TASK, "", DAY, DAY, VIEWER, PERSON)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.excess[0]!.pendingMinutes, 0)
    assert.equal(result.data.excess[0]!.canJustify, false)
  })

  it("PM read-only: el server no habilita justificar ni anular", async () => {
    await seedDay()
    const result = await getBacheWindowsCore(TASK, "", DAY, DAY, PM_VIEWER, PERSON)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.excess.length, 1)
    assert.equal(result.data.excess[0]!.canJustify, false)
    assert.equal(result.data.excess[0]!.canVoid, false)
  })
})
