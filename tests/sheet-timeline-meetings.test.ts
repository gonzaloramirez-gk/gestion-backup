/**
 * Planilla timeline ↔ reuniones de Calendar (fix 2026-10-05).
 *
 * Bug: en /seguimiento el reporte agregado de PLANILLA pintaba como bache un
 * hueco cubierto por una reunión de Calendar, mientras el modal de justificación,
 * las stats de planilla y /members/baches ya la excluían (el modal no listaba el
 * bache → no se podía justificar). Causa: `buildUnifiedDayTimeline` no recibía
 * `busy` (solo lo hacía `buildDayTimeline` de plataforma).
 *
 * Invariante que se fija acá:
 * - CON `busy`: el hueco cubierto deja de ser bache y la reunión viaja en
 *   `meetingWindows` (para el render gris).
 * - SIN `busy`: la timeline es idéntica a la de siempre.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Client } from "@libsql/client"

import { MemberTimeline } from "@/components/feature/seguimiento/member-timeline"
import { buildSheetRangeReport } from "@/lib/domain/sheet-range-report"
import { todayISO } from "@/lib/domain/date"
import {
  artDateMidnightMs,
  buildUnifiedDayTimeline,
  type DayTimeline,
} from "@/lib/domain/seguimiento"
import { listAllSheetRows } from "@/lib/db/repos/task-sheets"
import { detectSheetGaps } from "@/lib/services/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-10-05"

function at(h: number, m: number, s = 0): string {
  return `${DAY} ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
}

// Dos filas CORTAS (net ≤ M = 300 s → sin remanente intra) dejan el hueco
// 10:43:27 → 11:05:15 (bruto 1308 s; el break 11:00–11:15 lo deja en 993 s
// ≥ 10 min → bache). La reunión (ms UTC) 10:43:27 → 11:00 lo cubre ENTERO.
const WINDOWS = [
  { start: at(10, 39, 0), end: at(10, 43, 27) },
  { start: at(11, 5, 15), end: at(11, 9, 0) },
]

const MIDNIGHT = artDateMidnightMs(DAY)
assert.ok(MIDNIGHT !== null, "artDateMidnightMs(DAY) debe resolver")
const MEETING = [
  { fromMs: MIDNIGHT + (10 * 3600 + 43 * 60 + 27) * 1000, toMs: MIDNIGHT + 11 * 3600 * 1000 },
]

function unified(busy?: typeof MEETING): DayTimeline {
  return buildUnifiedDayTimeline(
    { sheetTasks: [{ taskId: "M6", taskTitle: "M6", windows: WINDOWS, maxToleranceSeconds: 300 }] },
    { date: DAY, ...(busy ? { busy } : null) },
  )
}

function bigGaps(t: DayTimeline) {
  return t.gaps.filter((g) => g.seconds >= 600)
}

describe("buildUnifiedDayTimeline: reuniones de Calendar (planilla)", () => {
  it("sin busy el hueco es bache (comportamiento actual intacto)", () => {
    const t = unified()
    const big = bigGaps(t)
    assert.equal(big.length, 1, "un bache ≥10 min")
    assert.equal(big[0]!.seconds, 993, "10:43:27→11:00 tras el break")
    assert.equal(t.meetingWindows?.length ?? 0, 0, "sin reuniones no hay ventanas")
  })

  it("con busy el bache desaparece y la reunión viaja para el render", () => {
    const t = unified(MEETING)
    assert.equal(bigGaps(t).length, 0, "el hueco ya no es bache")
    assert.equal(t.meetingWindows?.length, 1, "la reunión se expone")
    assert.equal(t.meetingWindows?.[0]!.seconds, 993)
  })
})

describe("buildSheetRangeReport: cablea busyByMemberDate en la timeline", () => {
  function source(busy?: typeof MEETING) {
    return buildSheetRangeReport({
      taskId: "M6",
      taskTitle: "M6",
      maxToleranceSeconds: 300,
      members: [{ memberId: "m1", memberName: "Emanuel Sanchez" }],
      doneByMemberDate: new Map([["m1", new Map([[DAY, 2]])]]),
      elapsedByMemberDate: new Map(),
      ultimaByMemberDate: new Map(),
      windowsByMemberDate: new Map([["m1", new Map([[DAY, WINDOWS]])]]),
      bachesByMemberDate: new Map(),
      excessByMemberDate: new Map(),
      windowJustified: new Map(),
      excessJustified: new Map(),
      holidays: new Map(),
      desde: DAY,
      hasta: DAY,
      ...(busy ? { busyByMemberDate: new Map([[`m1|${DAY}`, busy]]) } : null),
    })
  }

  it("sin busy: la timeline del reporte muestra el bache", () => {
    const timeline = source().days[0]!.timelines["m1"]!
    assert.equal(bigGaps(timeline).length, 1)
  })

  it("con busy: la timeline del reporte lo excluye (paridad con el modal)", () => {
    const timeline = source(MEETING).days[0]!.timelines["m1"]!
    assert.equal(bigGaps(timeline).length, 0)
    assert.equal(timeline.meetingWindows?.length, 1)
  })
})

describe("MemberTimeline: render de la reunión", () => {
  it("pinta la ventana de reunión con su leyenda", () => {
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, { timeline: unified(MEETING), artDate: DAY, toleranceSeconds: 300 }),
    )
    assert.match(html, /En reunión \(Calendar\)/, "tooltip/aria de la ventana")
    assert.match(html, /Reunión \(Calendar\)/, "entrada de leyenda")
  })

  it("sin meetingWindows no inventa la leyenda", () => {
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, { timeline: unified(), artDate: DAY, toleranceSeconds: 300 }),
    )
    assert.doesNotMatch(html, /Reunión \(Calendar\)/)
  })
})

describe("wiring de superficies (source assertions)", () => {
  function source(path: string): string {
    return readFileSync(join(process.cwd(), path), "utf8")
  }

  it("getSheetRangeReport carga y cablea las reuniones a la timeline", () => {
    const src = source("lib/services/sheet-range-report.ts")
    assert.match(src, /buildBusyIndex\(rows\)/, "resuelve member→person y trae las reuniones")
    assert.match(src, /busyByMemberDate/, "las pasa al source")
    assert.match(src, /artDateMidnightMs/, "convierte segundos ART → ms UTC")
  })

  it("/members/baches y las stats de planilla restan reuniones (busy)", () => {
    assert.match(source("lib/services/baches-overview.ts"), /buildBusyIndex/, "overview resuelve reuniones")
    assert.match(source("lib/services/baches-overview.ts"), /busyByMemberDate/, "overview las pasa al cómputo")
    assert.match(source("lib/services/task-sheets.ts"), /busyByMemberDate/, "stats/detail de planilla")
  })

  it("la vista PM usa la MISMA capa (getSheetRangeReport + getCelulaRangeReport)", () => {
    const pm = source("app/pm/seguimiento/page.tsx")
    assert.match(pm, /getSheetRangeReport/, "planilla PM")
    assert.match(pm, /getCelulaRangeReport/, "plataforma PM")
  })
})

describe("notificaciones (Slack + in-app): una reunión de Calendar no alerta", () => {
  const TODAY = todayISO()
  let db: Client

  beforeEach(async () => {
    await resetDb()
    db = await testDb()
  })

  // Dos filas (10:00–10:30 y 11:00–11:30 ART) dejan un hueco INTER de 30 min
  // (≥ 10 min → alerta). M = 1800 para no sumar remanente intra.
  async function seed(withMeeting: boolean): Promise<void> {
    const now = new Date().toISOString()
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES ('user-m', 'userm', 'hash', 'supervisor', NULL, ?)",
      args: [now],
    })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES ('emanuel', 'emanuel', 'Emanuel Sanchez', ?)",
      args: [now],
    })
    await db.execute({
      sql: `INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at)
            VALUES ('member-m', 'user-m', 'emanuel', 'Emanuel Sanchez', '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')`,
    })
    const windows: Array<[string, string]> = [["10:00:00", "10:30:00"], ["11:00:00", "11:30:00"]]
    for (const [i, [s, e]] of windows.entries()) {
      await db.execute({
        sql: `INSERT INTO task_sheet_rows (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order)
              VALUES ('task-m', 'member-m', ?, 'done', ?, ?, 1800, ?)`,
        args: [TODAY, `${TODAY} ${s}`, `${TODAY} ${e}`, i + 1],
      })
    }
    if (withMeeting) {
      // Reunión 10:30–11:00 ART = 13:30–14:00 UTC (ART = UTC−3).
      await db.execute({
        sql: `INSERT INTO person_meetings (id, person_id, google_event_id, title, start, end, date_art, status, created_at, updated_at)
              VALUES ('meet-m', 'emanuel', 'g-m', 'Novedades', ?, ?, ?, 'confirmed', ?, ?)`,
        args: [`${TODAY}T13:30:00.000Z`, `${TODAY}T14:00:00.000Z`, TODAY, now, now],
      })
    }
  }

  async function notificationCount(): Promise<number> {
    const res = await db.execute("SELECT COUNT(*) AS n FROM notifications")
    return Number((res.rows[0] as unknown as { n: number }).n)
  }

  const taskRef = () =>
    ({ id: "task-m", title: "M6", maxGapToleranceSeconds: 1800 }) as unknown as Parameters<typeof detectSheetGaps>[0]

  it("control: sin reunión el hueco de 30 min SÍ alerta (in-app)", async () => {
    await seed(false)
    await detectSheetGaps(taskRef(), await listAllSheetRows("task-m"))
    assert.ok((await notificationCount()) > 0, "el hueco real notifica")
  })

  it("con reunión el mismo hueco NO alerta (ni in-app ni Slack)", async () => {
    await seed(true)
    await detectSheetGaps(taskRef(), await listAllSheetRows("task-m"))
    assert.equal(await notificationCount(), 0, "la reunión cubre el hueco: sin señal, sin alerta")
  })
})
