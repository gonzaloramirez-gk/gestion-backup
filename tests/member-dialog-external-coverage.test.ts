/**
 * Drill-down del miembro con cambio de iniciativa (2026-09-16): el diálogo
 * pintaba el tramo cubierto en gris en la barra, pero las filas por tarea
 * seguían diciendo "(bache)" y "En tarea". Ahora `toTaskViews` recibe el
 * trabajo externo de la misma (persona, día) — la MISMA fuente que el timeline
 * (`getMemberDayExternalWork` → `loadExternalWorkByPerson`) y la MISMA regla de
 * nombres (`externalCoverNames`: overlap estricto sin prorrateo) — y:
 * - las filas/tramos cubiertos se rotulan "Cambio de iniciativa · trabajó en X";
 * - NO dicen "(bache)" ni "En tarea"/"Entre tareas";
 * - NO suman a los totales de bache (salen del neto, con contador aparte).
 *
 * Criterio de aceptación duro: para el mismo (persona, día, tarea) los
 * segundos/conteos de bache del drill-down coinciden con el overview
 * (`aggregateBachesOverview`) y con el timeline.
 *
 * Patrón: puro (toTaskViews + dominio) + BD temp para el overview/servicio.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import type { ExternalWorkInterval } from "@/lib/domain/seguimiento"
import { getMemberDayExternalWork, getMemberDayTimeline } from "@/lib/services/seguimiento"
import { toTaskViews } from "@/components/feature/seguimiento/member-dialog"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-08"

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, 8, hour + 3, minute, second)).toISOString()
}

/** Entrega cruda (misma forma que devuelve el repo) para `toTaskViews`. */
function row(taskId: string, endH: number, endM: number, durationSeconds: number, schemaId = "sch-a", initiativeName = "Iniciativa A"): InitiativeDeliveryRow {
  return {
    task_id: taskId,
    submitted_at: artIso(endH, endM),
    duration_seconds: durationSeconds,
    attempt_number: 1,
    schema_id: schemaId,
    initiative_name: initiativeName,
  } as InitiativeDeliveryRow
}

function work(startH: number, startM: number, endH: number, endM: number, initiativeName: string | null): ExternalWorkInterval {
  return {
    startMs: new Date(artIso(startH, startM)).getTime(),
    endMs: new Date(artIso(endH, endM)).getTime(),
    initiativeName,
  }
}

describe("toTaskViews — cambio de iniciativa en el drill-down (puro)", () => {
  // Fila self de 36 min (09:00→09:36) + hueco 09:36→10:00 (24 min) hasta la
  // siguiente tarea corta (10:00→10:05, sub-umbral).
  const rows = [row("t1", 9, 36, 36 * 60), row("t2", 10, 5, 5 * 60)]

  it("sin cobertura externa: fila y gap siguen siendo bache como siempre", () => {
    const views = toTaskViews(rows, DAY)
    assert.equal(views.length, 1)
    const task = views[0]!
    assert.equal(task.durationSeconds, 36 * 60)
    assert.equal(task.gapAfterSeconds, 24 * 60)
    assert.deepEqual(task.coveredByInitiative, [])
    assert.deepEqual(task.gapAfterCoveredByInitiative, [])
  })

  it("hueco cubierto por otra iniciativa: NO es bache, se marca con el nombre", () => {
    const views = toTaskViews(rows, DAY, [work(9, 40, 9, 55, "Iniciativa B")])
    assert.equal(views.length, 1)
    const task = views[0]!
    // La fila (self) queda intacta: el trabajo externo no pisa 09:00→09:36.
    assert.deepEqual(task.coveredByInitiative, [])
    assert.equal(task.durationSeconds, 36 * 60)
    // El hueco posterior se cubrió: sale de gapAfterSeconds y queda marcado.
    assert.equal(task.gapAfterSeconds, 0)
    assert.deepEqual(task.gapAfterCoveredByInitiative, ["Iniciativa B"])
  })

  it("fila (self) cubierta por otra iniciativa: marcada y fuera de los totales", () => {
    const views = toTaskViews(rows, DAY, [work(9, 10, 9, 20, "Iniciativa B")])
    const task = views[0]!
    assert.deepEqual(task.coveredByInitiative, ["Iniciativa B"])
    // El gap posterior no se toca (sigue siendo bache).
    assert.equal(task.gapAfterSeconds, 24 * 60)
    assert.deepEqual(task.gapAfterCoveredByInitiative, [])
  })

  it("cubierto por DOS iniciativas → ambos nombres; sin nombre → 'otra iniciativa'", () => {
    const two = toTaskViews(rows, DAY, [work(9, 10, 9, 20, "Iniciativa B"), work(9, 20, 9, 30, "Iniciativa C")])
    assert.deepEqual(two[0]!.coveredByInitiative, ["Iniciativa B", "Iniciativa C"])

    const unnamed = toTaskViews(rows, DAY, [work(9, 10, 9, 20, null)])
    assert.deepEqual(unnamed[0]!.coveredByInitiative, ["otra iniciativa"])
  })

  it("borde que se toca NO cubre; solape mínimo descarta el tramo entero (sin prorrateo)", () => {
    // Fila 09:00→09:36: trabajo que empieza exactamente en 09:36 → contigüidad.
    const touching = toTaskViews(rows, DAY, [work(9, 36, 9, 50, "Iniciativa B")])
    assert.deepEqual(touching[0]!.coveredByInitiative, [])

    // 1 min de solape sobre el hueco de 24 min → todo el hueco se marca.
    const partial = toTaskViews(rows, DAY, [work(9, 59, 10, 0, "Iniciativa B")])
    assert.deepEqual(partial[0]!.gapAfterCoveredByInitiative, ["Iniciativa B"])
    assert.equal(partial[0]!.gapAfterSeconds, 0)
  })

  it("sin `externalWork` (opción ausente) el resultado es EXACTAMENTE el de antes", () => {
    assert.deepEqual(toTaskViews(rows, DAY), toTaskViews(rows, DAY, []))
    assert.deepEqual(toTaskViews(rows, DAY), toTaskViews(rows, DAY, [work(15, 0, 15, 30, "Iniciativa B")]))
  })
})

describe("consistencia: drill-down vs overview vs timeline (con BD)", () => {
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

  async function seedPersonMember(personId: string, displayName: string, memberId: string, userId: string): Promise<void> {
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
      args: [personId, personId, displayName, new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
      args: [memberId, userId, personId, displayName],
    })
  }

  /**
   * Persona con self 09:00→09:36 (36 min) + hueco 09:36→10:00 (24 min) en la
   * iniciativa A. Con `otherWork` agrega trabajo 09:40–09:55 en la B (dentro
   * del hueco).
   */
  async function seedDay(otherWork: boolean): Promise<{ memberId: string; personId: string }> {
    const personId = "juan.rotacion"
    const memberId = "member-juan"
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedPersonMember(personId, "Juan Rotacion", memberId, "user-sup")
    const { upsertInitiative } = await import("@/lib/db/repos/initiatives")
    await upsertInitiative({ schemaId: "sch-a", name: "Iniciativa A" })
    await upsertInitiative({ schemaId: "sch-b", name: "Iniciativa B" })
    const deliveries: Array<[number, string, string, string, number]> = [
      [401, "sch-a", "t1", artIso(9, 36), 36 * 60],
      [402, "sch-a", "t2", artIso(10, 5), 5 * 60],
    ]
    if (otherWork) deliveries.push([403, "sch-b", "b1", artIso(9, 55), 15 * 60])
    for (const [eventId, schemaId, taskId, submittedAt, durationSeconds] of deliveries) {
      await db.execute({
        sql: `INSERT INTO initiative_deliveries (event_id, schema_id, task_id, rpc_username, rpc_full_name, submitted_at, art_date, duration_seconds, attempt_number)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        args: [eventId, schemaId, taskId, personId, "Juan Rotacion", submittedAt, DAY, durationSeconds],
      })
    }
    return { memberId, personId }
  }

  async function drillDownTaskSeconds(memberId: string) {
    const { listDeliveriesByDateAndSchema } = await import("@/lib/db/repos/initiatives")
    const { getInitiativeToleranceSeconds } = await import("@/lib/db/repos/initiatives")
    const rows = await listDeliveriesByDateAndSchema(DAY, "sch-a")
    const tolerance = await getInitiativeToleranceSeconds("sch-a")
    const externalWork = await getMemberDayExternalWork("user-sup", DAY, "sch-a", memberId)
    const views = toTaskViews(rows, DAY, externalWork)
    // Misma cuenta que el header del diálogo (modelo intra 2026-11-13): el self
    // aporta `net − M` (bache si ≥10 min). `toTaskViews` oculta las filas <10′,
    // así que su cortito no entra acá (sí en el exceso del overview/timeline).
    let bache = 0
    let switches = 0
    for (const view of views) {
      const selfCovered = view.coveredByInitiative.length > 0
      if (selfCovered) switches += 1
      else {
        const selfNet = Math.max(
          0,
          view.durationSeconds - Math.min(view.durationSeconds, view.autoBreakSeconds ?? 0) - tolerance,
        )
        if (selfNet >= 600) bache += selfNet
      }
      if (view.gapAfterCoveredByInitiative.length > 0) switches += 1
      if (view.gapAfterSeconds >= 600) {
        const gapNet = Math.max(
          0,
          view.gapAfterSeconds - Math.min(view.gapAfterSeconds, view.gapAfterAutoBreakSeconds ?? 0),
        )
        if (gapNet >= 600) bache += gapNet
      }
    }
    return { pending: bache, bache, switches, views }
  }

  /**
   * Overview REAL (mismo pipeline que la vista PM/supervisor:
   * `buildSupabaseBaches` + `aggregateBachesOverview`) para (persona, día,
   * iniciativa A) en formato comparable con el drill-down.
   */
  async function overviewTaskSeconds(personId: string) {
    const { getPmBachesOverview } = await import("@/lib/services/baches-overview")
    const pm = await getPmBachesOverview(DAY, DAY)
    const person = pm.flatMap((g) => g.persons).find((p) => p.key === personId)
    const task = person?.tasks.find((t) => t.taskId === "supabase:sch-a")
    const bache = Math.max(0, (task?.totalSeconds ?? 0) - (task?.excessSeconds ?? 0))
    return {
      net: task?.netSeconds ?? 0,
      bache,
      excess: task?.excessSeconds ?? 0,
      netCount: task?.netCount ?? 0,
      switchSeconds: person?.switchSeconds ?? 0,
    }
  }

  it("hueco cubierto por otra iniciativa: drill-down == overview == timeline", async () => {
    const { memberId, personId } = await seedDay(true)

    const drill = await drillDownTaskSeconds(memberId)
    const overview = await overviewTaskSeconds(personId)
    const timeline = await getMemberDayTimeline("user-sup", DAY, "sch-a", memberId)

    // La fila self de 36 min aporta su remanente 34 min (M=120); t2 (5 min,
    // oculta del listado <10′) aporta 3 min de cortito al exceso. El hueco de
    // 24 min es cambio de iniciativa.
    assert.equal(drill.pending, 34 * 60)
    assert.equal(drill.switches, 1)
    assert.deepEqual(drill.views[0]!.gapAfterCoveredByInitiative, ["Iniciativa B"])
    assert.equal(overview.bache, 34 * 60)
    assert.equal(overview.excess, 3 * 60)
    assert.equal(overview.net, 37 * 60)
    assert.equal(overview.netCount, 1)
    assert.equal(drill.pending, overview.bache)
    // Timeline: self 34′ + remanente del hueco (9′) + cortito de t2 (3′) = 46′;
    // el tramo cubierto (15′) sale de gapSeconds.
    assert.equal(timeline.totals.gapSeconds, 46 * 60)
    assert.equal(timeline.totals.coveredGapSeconds, 15 * 60)
    assert.equal(timeline.gaps[0]!.coveredByInitiative, undefined)
    const coveredGap = timeline.gaps.find((gap) => (gap.coveredByInitiative?.length ?? 0) > 0)!
    assert.deepEqual(coveredGap.coveredByInitiative, ["Iniciativa B"])
    assert.equal(coveredGap.seconds, 15 * 60)
  })

  it("sin trabajo externo: drill-down == overview == timeline (números de siempre)", async () => {
    const { memberId, personId } = await seedDay(false)

    const drill = await drillDownTaskSeconds(memberId)
    const overview = await overviewTaskSeconds(personId)
    const timeline = await getMemberDayTimeline("user-sup", DAY, "sch-a", memberId)

    // 34 (self) + 24 (hueco) = 58 min de bache; t2 (5 min) aporta 3 min de
    // cortito al exceso. Drill y overview comparten la parte de bache.
    assert.equal(drill.pending, 58 * 60)
    assert.equal(drill.switches, 0)
    assert.equal(overview.bache, 58 * 60)
    assert.equal(overview.excess, 3 * 60)
    assert.equal(overview.net, 61 * 60)
    assert.equal(overview.netCount, 2)
    assert.equal(drill.pending, overview.bache)
    assert.equal(timeline.totals.gapSeconds, 61 * 60)
    assert.equal(timeline.totals.coveredGapSeconds, undefined)
    assert.equal(timeline.gaps[1]!.coveredByInitiative, undefined)
  })
})
