/**
 * Servicio de tiempos por iniciativa (/analytics, S4/S5/S9) — integración con
 * BD temporal (tests/helpers/db). Cubre la rama PLATAFORMA y el rango
 * [desde, hasta]:
 * - bruto/bache por día desde los agregados (077/084) recortados al rango;
 * - horario típico (promedio del inicio de la primera tarea y la entrega de
 *   la última por día de la iniciativa);
 * - serie diaria completa del rango (días sin datos = 0);
 * - totales con los clamps (pendiente = bache − justificado; neto = bruto −
 *   pendiente).
 *
 * La rama planilla y la resolución de identidad/célula quedan cubiertas por
 * los tests de los repos (listSheetCoverageByTask) y el flujo real — acá se
 * fija la semántica del rango, que es la parte nueva.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { query } from "@/lib/db/query"
import { getInitiativeTimes, getUserTimes, getAnalyticsActivityScope } from "@/lib/services/initiative-times"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const SCHEMA = "initiative-times-test"

/**
 * Día ART: t1 y t2 de ana (1 h cada una) con un hueco de 60 min entre ambas.
 * Bruno trabaja solo el día siguiente (30 min).
 *
 * OJO — modelo canónico tarea-y-espera (`buildNetGaps`): una tarea con net
 * ≥ 10 min TAMBIÉN cuenta como bache ella misma (self). Los números esperados
 * de estos tests lo reflejan (bache = self de cada tarea ≥ 10 min + huecos
 * inter ≥ 10 min; el neto clampa en 0 cuando el bache supera al bruto).
 *
 * t1: submitted 12:00Z dur 3600 → inicio 11:00Z = 08:00 ART (28800), fin 09:00 ART (32400)
 * t2: submitted 14:00Z dur 3600 → inicio 13:00Z = 10:00 ART, fin 11:00 ART (39600)
 */
async function seedFixture(): Promise<void> {
  await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
  await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 3600 })
  await upsertDelivery({ eventId: 2, schemaId: SCHEMA, taskId: "t2", rpcUsername: "ana", submittedAt: "2026-08-10T14:00:00.000Z", durationSeconds: 3600 })
  await upsertDelivery({ eventId: 3, schemaId: SCHEMA, taskId: "t3", rpcUsername: "bruno", submittedAt: "2026-08-11T12:00:00.000Z", durationSeconds: 1800 })
}

describe("initiative-times service — rango de fechas (plataforma)", () => {
  it("un solo día: bruto/bache del día, horario típico y serie de 1 punto", async () => {
    await seedFixture()
    const result = await getInitiativeTimes({
      source: "supabase",
      schemaId: SCHEMA,
      range: { desde: "2026-08-10", hasta: "2026-08-10" },
      roster: [],
    })
    assert.ok(result)
    assert.equal(result.users.length, 1, "solo ana tiene datos el 10/8")
    const ana = result.users[0]
    assert.equal(ana.userKey, "ana")
    assert.equal(ana.days, 1)
    assert.equal(ana.brutoSeconds, 7200, "60 + 60 min")
    assert.equal(ana.bacheSeconds, 10800, "self 3600 + self 3600 + hueco inter 3600 (tarea-y-espera)")
    assert.equal(ana.justSeconds, 0)
    assert.equal(ana.pendienteSeconds, 10800)
    assert.equal(ana.netoSeconds, 0, "el neto clampa cuando el bache (con self) supera al bruto")
    assert.equal(ana.startSeconds, 28800, "primera tarea 08:00 ART")
    assert.equal(ana.endSeconds, 39600, "última entrega 11:00 ART")

    assert.deepEqual(result.totals, {
      brutoSeconds: 7200,
      pausasSeconds: 0,
      bacheSeconds: 10800,
      justSeconds: 0,
      excesoSeconds: 0,
      pendienteSeconds: 10800,
      netoSeconds: 0,
    })
    assert.equal(result.series.length, 1)
    assert.equal(result.series[0].date, "2026-08-10")
    assert.equal(result.series[0].netoSeconds, 0)
  })

  it("rango multi-día: serie completa con días sin datos en 0 y usuarios acotados", async () => {
    await seedFixture()
    const result = await getInitiativeTimes({
      source: "supabase",
      schemaId: SCHEMA,
      range: { desde: "2026-08-10", hasta: "2026-08-12" },
      roster: [],
    })
    assert.ok(result)
    assert.deepEqual(result.series.map((point) => point.date), ["2026-08-10", "2026-08-11", "2026-08-12"])
    assert.equal(result.series[0].brutoSeconds, 7200)
    assert.equal(result.series[1].brutoSeconds, 1800, "bruno el 11/8")
    assert.equal(result.series[1].bacheSeconds, 1800, "la tarea de bruno (30 min ≥ 10) self-cuenta como bache")
    assert.equal(result.series[2].brutoSeconds, 0, "día sin datos = 0 (no se omite)")

    assert.equal(result.users.length, 2)
    const [first, second] = result.users
    assert.equal(first.userKey, "ana", "ambos empatan en neto 0 → orden por nombre")
    assert.equal(first.netoSeconds, 0)
    assert.equal(second.userKey, "bruno")
    assert.equal(second.netoSeconds, 0)
    assert.equal(second.startSeconds, 30600, "08:30 ART")
    assert.equal(second.endSeconds, 32400, "09:00 ART")

    assert.deepEqual(result.totals, {
      brutoSeconds: 9000,
      pausasSeconds: 0,
      bacheSeconds: 12600,
      justSeconds: 0,
      excesoSeconds: 0,
      pendienteSeconds: 12600,
      netoSeconds: 0,
    })
  })

  it("rango sin datos: sin usuarios y serie en cero (la vista degrada, no rompe)", async () => {
    await seedFixture()
    const result = await getInitiativeTimes({
      source: "supabase",
      schemaId: SCHEMA,
      range: { desde: "2026-09-01", hasta: "2026-09-02" },
      roster: [],
    })
    assert.ok(result)
    assert.equal(result.users.length, 0)
    assert.equal(result.series.length, 2)
    assert.equal(result.series[0].netoSeconds, 0)
    assert.equal(result.totals.brutoSeconds, 0)
  })

  it("una entrega abierta de un día para el otro no infla el bruto (104)", async () => {
    await seedFixture()
    // Caso auditado real (franco.gegon 2026-10-09): UNA tarea dejada abierta
    // toda la noche (63.079 s) que cruzaba la medianoche ART.
    await upsertDelivery({ eventId: 9, schemaId: SCHEMA, taskId: "t-overnight", rpcUsername: "franco", submittedAt: "2026-08-10T03:30:00.000Z", durationSeconds: 63079 })
    const result = await getInitiativeTimes({
      source: "supabase",
      schemaId: SCHEMA,
      range: { desde: "2026-08-10", hasta: "2026-08-10" },
      roster: [],
    })
    assert.ok(result)
    const franco = result.users.find((row) => row.userKey === "franco")
    assert.ok(franco)
    assert.equal(franco.brutoSeconds, 0, "su única entrega cruza la medianoche → sin bruto válido")
    assert.equal(franco.startSeconds, null, "tampoco aporta hora de inicio")
    const ana = result.users.find((row) => row.userKey === "ana")
    assert.equal(ana?.brutoSeconds, 7200, "los demás usuarios no cambian")
  })

  it("el bruto por usuario DENTRO de la iniciativa es la UNIÓN (tareas que se pisan cuentan una vez)", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    // t1 11:00–12:00Z y t2 10:30–11:30Z → suma 2 h, unión 1 h 30.
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 3600 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA, taskId: "t2", rpcUsername: "ana", submittedAt: "2026-08-10T11:30:00.000Z", durationSeconds: 3600 })
    const result = await getInitiativeTimes({
      source: "supabase",
      schemaId: SCHEMA,
      range: { desde: "2026-08-10", hasta: "2026-08-10" },
      roster: [],
    })
    assert.ok(result)
    const ana = result.users.find((row) => row.userKey === "ana")
    assert.equal(ana?.brutoSeconds, 5400, "unión 1 h 30, no la suma (2 h)")
    assert.equal(result.totals.brutoSeconds, 5400)
  })

  it("usa el tiempo EFECTIVO cross-iniciativa (116) en bruto y base neta", async () => {
    const OTHER = "initiative-other"
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    await upsertInitiative({ schemaId: OTHER, name: "Other" })
    // Otra iniciativa: 14:50–15:00 y 15:25–15:30 ART.
    await upsertDelivery({ eventId: 11, schemaId: OTHER, taskId: "o1", rpcUsername: "ana", submittedAt: "2026-08-10T18:00:00.000Z", durationSeconds: 600 })
    await upsertDelivery({ eventId: 12, schemaId: OTHER, taskId: "o2", rpcUsername: "ana", submittedAt: "2026-08-10T18:30:00.000Z", durationSeconds: 300 })
    // Esta iniciativa: tarea abierta 14:50–15:50; el efectivo arranca 15:30.
    await upsertDelivery({ eventId: 13, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T18:50:00.000Z", durationSeconds: 3600 })

    const result = await getInitiativeTimes({
      source: "supabase",
      schemaId: SCHEMA,
      range: { desde: "2026-08-10", hasta: "2026-08-10" },
      roster: [],
    })
    assert.ok(result)
    const ana = result.users.find((row) => row.userKey === "ana")
    assert.equal(ana?.brutoSeconds, 2700, "15:00–15:25 + 15:30–15:50, no la hora completa desde 14:50")
    assert.equal(ana?.netBaseSeconds, 2700)
    assert.equal(result.series[0].brutoSeconds, 2700)
  })

  it("sin cálculo efectivo (fila previa a la 116) cae al crudo", async () => {
    await seedFixture()
    await query(
      `UPDATE initiative_user_time_days
       SET effective_union_seconds = NULL, net_effective_seconds = NULL
       WHERE scope_id = ?`,
      [SCHEMA],
    )
    const result = await getInitiativeTimes({
      source: "supabase",
      schemaId: SCHEMA,
      range: { desde: "2026-08-10", hasta: "2026-08-10" },
      roster: [],
    })
    assert.ok(result)
    const ana = result.users.find((row) => row.userKey === "ana")
    assert.equal(ana?.brutoSeconds, 7200, "fallback al bruto crudo")
    assert.equal(ana?.netBaseSeconds, 7200)
  })

  it("getUserTimes devuelve null si el member no existe", async () => {    const result = await getUserTimes({
      memberId: "miembro-inexistente",
      range: { desde: "2026-08-10", hasta: "2026-08-10" },
      roster: [],
    })
    assert.equal(result, null)
  })

  it("getAnalyticsActivityScope: solo lo trabajado en el rango (agregado 106)", async () => {
    await seedFixture()
    const scope = await getAnalyticsActivityScope({
      range: { desde: "2026-08-10", hasta: "2026-08-10" },
      roster: [],
    })
    assert.ok(scope.schemaIds.has(SCHEMA), "el schema con actividad del día")
    assert.equal(scope.sheetTaskIds.size, 0, "sin planillas trabajadas ese día")
    assert.equal(scope.memberIds.size, 0, "sin roster no hay members resolubles")

    const empty = await getAnalyticsActivityScope({
      range: { desde: "2026-09-01", hasta: "2026-09-02" },
      roster: [],
    })
    assert.equal(empty.schemaIds.size, 0)
    assert.equal(empty.sheetTaskIds.size, 0)
  })

  it("getAnalyticsActivityScope con célula: recorta por la célula del user (plataforma)", async () => {
    await seedFixture()
    const scope = await getAnalyticsActivityScope({
      range: { desde: "2026-08-10", hasta: "2026-08-10" },
      celula: "Celula 5",
      roster: [],
    })
    assert.equal(scope.schemaIds.size, 0, "usernames sin match/célula quedan fuera con filtro de célula")
  })
})
