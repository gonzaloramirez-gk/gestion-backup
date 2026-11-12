/**
 * Timeline justificada en azul (2026-09-15).
 *
 * Bug: bache justificado (Benjamin Aranda 10:06→10:21 15', badge Justificado,
 * 0 pendientes) no se pintaba de azul en el timeline — seguía ámbar/rojo
 * porque `buildDayTimeline`/`buildUnifiedDayTimeline` no propagaban el flag
 * y `MemberTimeline` solo miraba severidad/covered.
 *
 * Cubre (puro + BD temp, nunca prod):
 * - Supabase: gap 10:06→10:21 con justificación activa exacta lleva
 *   justified=true + autor/fecha; pinta azul en full y compact (mismo helper
 *   barra ↔ cards); severidad y totales intactos con split.
 * - Sheets (unificada): gap entre planillas con justificación exacta también
 *   azul (pisa el gris de covered); sin justificación sigue gris.
 * - Regresión pendiente: sin opts no hay justified y el pintado es severidad.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { buildJustifiedGapKeys } from "@/lib/domain/gap-justification-keys"
import {
  buildDayTimeline,
  buildUnifiedDayTimeline,
} from "@/lib/domain/seguimiento"
import {
  timelineGapPaint,
  timelineGapSplit,
  timelineGapTooltip,
  timelinePauseReconcile,
} from "@/components/feature/seguimiento/member-timeline"
import { createJustification } from "@/lib/db/repos/gap-justifications"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { buildDailyReport } from "@/lib/services/seguimiento"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-08"

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, 8, hour + 3, minute, second)).toISOString()
}

function delivery(taskId: string, endH: number, endM: number, durationSeconds: number) {
  return {
    task_id: taskId,
    submitted_at: artIso(endH, endM),
    duration_seconds: durationSeconds,
    attempt_number: 1,
    schema_id: "sch-timeline-blue",
    initiative_name: "Plataforma Blue",
  }
}

describe("timeline justificada azul — Supabase (puro)", () => {
  it("gap 10:06→10:21 justificado lleva flag + azul full/compact; totales intactos con split", () => {
    // Tareas cortas (<10 min net, sin self): 10:05–10:06 y 10:21–10:22.
    const rows = [delivery("t1", 10, 6, 60), delivery("t2", 10, 22, 60)]
    const pending = buildDayTimeline(rows)
    assert.equal(pending.gaps.length, 1)
    const gap = pending.gaps[0]
    assert.equal(gap.seconds, 15 * 60)
    assert.equal(gap.severity, "descanso")
    assert.equal(gap.justified, undefined)
    // Regresión pendiente: ámbar, no azul.
    const pendingPaint = timelineGapPaint(gap)
    assert.ok(pendingPaint.bar.includes("amber"))
    assert.ok(!pendingPaint.bar.includes("blue"))

    const keys = buildJustifiedGapKeys([{ date: DAY, from: "10:06", to: "10:21", minutes: 15 }])
    const meta = new Map([["2026-09-08|10:06|10:21", { authorName: "sup" }]])
    const justified = buildDayTimeline(rows, { date: DAY, justifiedKeys: keys, justifiedMeta: meta })
    assert.equal(justified.gaps.length, 1)
    const jgap = justified.gaps[0]
    assert.equal(jgap.seconds, 15 * 60)
    // Severidad intacta (pisa color, no severidad).
    assert.equal(jgap.severity, "descanso")
    assert.equal(jgap.justified, true)
    assert.equal(jgap.justifiedBy, "sup")
    assert.equal(jgap.justifiedDate, DAY)
    // Totales intactos (conserva minutos) con split.
    assert.equal(justified.totals.gapSeconds, pending.totals.gapSeconds)
    const split = timelineGapSplit(justified)
    assert.equal(split.gapSeconds, 15 * 60)
    assert.equal(split.justifiedSeconds, 15 * 60)
    assert.equal(split.pendingSeconds, 0)
    assert.equal(split.justifiedCount, 1)
    // Azul en full y compact (mismo helper barra ↔ cards).
    const fullPaint = timelineGapPaint(jgap)
    const compactPaint = timelineGapPaint({ severity: jgap.severity, coveredBySwitch: jgap.coveredBySwitch, justified: jgap.justified })
    for (const paint of [fullPaint, compactPaint]) {
      assert.ok(paint.bar.includes("blue"))
      assert.equal(paint.label, "Justificado")
    }
    const tooltip = timelineGapTooltip(
      jgap,
      null,
      null,
      "",
    )
    assert.ok(tooltip.includes("Justificado por sup"))
    assert.ok(tooltip.includes(DAY))
  })

  it("otra ventana no justifica (match exacto como el diálogo)", () => {
    const rows = [delivery("t1", 10, 6, 60), delivery("t2", 10, 22, 60)]
    const keys = buildJustifiedGapKeys([{ date: DAY, from: "10:06", to: "10:22", minutes: 16 }])
    const timeline = buildDayTimeline(rows, { date: DAY, justifiedKeys: keys })
    assert.equal(timeline.gaps[0].justified, undefined)
    assert.ok(timelineGapPaint(timeline.gaps[0]).bar.includes("amber"))
  })

  it("parcial: 10′ de 15′ justificados dejan 5′ pendientes en el header", () => {
    // Caso real 2026-11-12 (Santiago Salinas): se justificaron 25′ de 43′ y el
    // header contaba la ventana entera como justificada porque la timeline
    // viajaba con el booleano y sin los minutos.
    const rows = [delivery("t1", 10, 6, 60), delivery("t2", 10, 22, 60)]
    const key = "2026-09-08|10:06|10:21"
    const timeline = buildDayTimeline(rows, {
      date: DAY,
      justifiedKeys: new Set([key]),
      justifiedMinutes: new Map([[key, 10]]),
      justifiedMeta: new Map([[key, { authorName: "sup" }]]),
    })
    const gap = timeline.gaps[0]
    assert.equal(gap.justified, true)
    assert.equal(gap.justifiedMinutes, 10)
    const reconcile = timelinePauseReconcile(timeline, 0)
    assert.equal(reconcile.justifiedBacheSeconds, 10 * 60)
    assert.equal(reconcile.pendingBacheSeconds, 5 * 60)
    assert.equal(reconcile.justifiedTotalSeconds, 10 * 60)
    assert.equal(reconcile.pendingCountedSeconds, 5 * 60)
  })
})

describe("timeline justificada azul — Sheets/unificada (puro)", () => {
  it("gap entre planillas justificado pisa el gris; pendiente sigue gris", () => {
    const input = {
      sheetTasks: [
        {
          taskId: "task-a",
          taskTitle: "Planilla A",
          windows: [{ start: `${DAY} 09:00:00`, end: `${DAY} 09:05:00` }],
        },
        {
          taskId: "task-b",
          taskTitle: "Planilla B",
          windows: [{ start: `${DAY} 09:20:00`, end: `${DAY} 09:25:00` }],
        },
      ],
    }
    const pending = buildUnifiedDayTimeline(input)
    // Switch entre planillas + el intra de cada fila (5 min netos → 3 min work
    // + 2 min intra, modelo 2026-09-30).
    assert.equal(pending.gaps.length, 3)
    const switchGap = pending.gaps.find((gap) => gap.coveredBySwitch)
    assert.ok(switchGap)
    assert.equal(switchGap.justified, undefined)
    assert.ok(timelineGapPaint(switchGap).bar.includes("gray"))

    const keys = buildJustifiedGapKeys([{ date: DAY, from: "09:05", to: "09:20", minutes: 15 }])
    const meta = new Map([["2026-09-08|09:05|09:20", { authorName: "sup" }]])
    const justified = buildUnifiedDayTimeline(input, { date: DAY, justifiedKeys: keys, justifiedMeta: meta })
    const justifiedSwitch = justified.gaps.find((gap) => gap.coveredBySwitch)
    assert.ok(justifiedSwitch)
    assert.equal(justifiedSwitch.justified, true)
    assert.equal(justifiedSwitch.justifiedBy, "sup")
    const paint = timelineGapPaint(justifiedSwitch)
    assert.ok(paint.bar.includes("blue"))
    // Severidad intacta.
    assert.equal(justifiedSwitch.severity, switchGap.severity)
  })
})

describe("timeline justificada azul — servicio con BD (Supabase)", () => {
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

  it("buildDailyReport marca azul el gap justificado exacto (compact + full)", async () => {
    const schema = "sch-timeline-blue"
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
      args: ["benjamin.aranda", "benjamin.aranda", "Benjamin Aranda", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
      args: ["member-ben", "user-sup", "benjamin.aranda", "Benjamin Aranda"],
    })
    await upsertInitiative({ schemaId: schema, name: "Plataforma Blue" })
    // 10:05–10:06 y 10:21–10:22 ART = 13:05/13:21 UTC.
    await upsertDelivery({
      eventId: 201,
      schemaId: schema,
      taskId: "t1",
      rpcUsername: "benjamin.aranda",
      rpcFullName: "Benjamin Aranda",
      submittedAt: `${DAY}T13:06:00.000Z`,
      durationSeconds: 60,
    })
    await upsertDelivery({
      eventId: 202,
      schemaId: schema,
      taskId: "t2",
      rpcUsername: "benjamin.aranda",
      rpcFullName: "Benjamin Aranda",
      submittedAt: `${DAY}T13:22:00.000Z`,
      durationSeconds: 60,
    })

    const members = [{ id: "member-ben", name: "Benjamin Aranda", personId: "benjamin.aranda" }]
    const { listDeliveriesByDateAndSchema } = await import("@/lib/db/repos/initiatives")
    const deliveries = await listDeliveriesByDateAndSchema(DAY, schema)
    const before = await buildDailyReport(members, deliveries, [], DAY, schema)
    const beforeTl = before.timelines["member-ben"]
    assert.ok(beforeTl)
    assert.equal(beforeTl.gaps.length, 1)
    assert.equal(beforeTl.gaps[0].justified, undefined)

    await createJustification({
      taskId: `supabase:${schema}`,
      memberId: "",
      personId: "benjamin.aranda",
      gapDate: DAY,
      windowFrom: "10:06",
      windowTo: "10:21",
      minutes: 15,
      motive: "Soporte",
      authorUserId: "user-sup",
    })

    const after = await buildDailyReport(members, deliveries, [], DAY, schema)
    const afterTl = after.timelines["member-ben"]
    assert.ok(afterTl)
    assert.equal(afterTl.gaps.length, 1)
    assert.equal(afterTl.gaps[0].justified, true)
    assert.equal(afterTl.gaps[0].justifiedDate, DAY)
    assert.ok(timelineGapPaint(afterTl.gaps[0]).bar.includes("blue"))
    // Totales intactos.
    assert.equal(afterTl.totals.gapSeconds, beforeTl.totals.gapSeconds)
  })
})
