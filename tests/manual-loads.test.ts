/**
 * Carga manual de tareas no trackeadas (migración 113).
 *
 * Cubre lo que puede romperse en silencio:
 *   - reglas puras: derivación de `found`, validaciones y avisos;
 *   - contrato de la hoja: 15 columnas, celdas vacías (NO 0) y timestamp en
 *     la zona de la hoja (Bogotá, no ART);
 *   - dedupe del día: recargar actualiza, no duplica, y conserva el UUID;
 *   - push: append vs update reubicando por `client_event_id`;
 *   - drain: marca enviado y deja pendiente ante un fallo de Google.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { resetDb, testDb } from "./helpers/db"
import { mutate } from "@/lib/db/query"
import {
  claimLoadForSync,
  claimNextPendingSync,
  countPendingSyncs,
  findActiveProfile,
  hasActiveProfile,
  markLoadSyncError,
  markLoadSynced,
  upsertLoad,
  upsertProfile,
  type ManualTaskLoad,
} from "@/lib/db/repos/manual-loads"
import {
  buildSheetRow,
  formatSheetTimestamp,
  MANUAL_LOAD_FIELD_KEYS,
  parseFieldValue,
  SHEET_COLUMN_COUNT,
  validateManualLoad,
} from "@/lib/domain/manual-loads"
import { drainManualLoadsSync } from "@/lib/services/manual-loads-sync"
import { pushManualLoadNow } from "@/lib/services/manual-loads-sync"
import { pushLoadToSheet, type SheetsTransport } from "@/lib/services/manual-loads-sheet"
import { saveManualLoad } from "@/lib/services/manual-loads"

const CONFIG = { spreadsheetId: "sheet-test", tab: "Events", timeZone: "America/Bogota" }

beforeEach(async () => {
  await resetDb()
  await testDb()
})

// ---------------------------------------------------------------------------
// Reglas puras
// ---------------------------------------------------------------------------

describe("validateManualLoad", () => {
  it("autocalcula la cantidad como la suma de lo cargado (216 = 142 + 74)", () => {
    const result = validateManualLoad("reverse_search", { found: 142, not_found: 74 })
    assert.deepEqual(result.errors, [])
    assert.equal(result.values.quantity, 216)
  })

  it("en regular_tag suma not_found + hard + no_match", () => {
    const result = validateManualLoad("regular_tag", { not_found: 10, hard_match: 40, no_match: 50 })
    assert.deepEqual(result.errors, [])
    assert.equal(result.values.quantity, 100)
  })

  it("un campo vacío cuenta 0", () => {
    const result = validateManualLoad("reverse_search", { found: 5 })
    assert.deepEqual(result.errors, [])
    assert.equal(result.values.quantity, 5)
  })

  it("exige al menos un valor cargado", () => {
    const result = validateManualLoad("reverse_search", {})
    assert.deepEqual(result.errors, ["Cargá al menos un valor."])
    assert.equal(result.values.quantity, null)
  })

  it("ignora la cantidad que mande el cliente: siempre se deriva", () => {
    const result = validateManualLoad("reverse_search", { quantity: 999, found: 1, not_found: 2 })
    assert.equal(result.values.quantity, 3)
  })

  it("descarta los campos que la actividad no usa", () => {
    const result = validateManualLoad("regular_tag", {
      quantity: 10,
      not_found: 1,
      hard_match: 4,
      no_match: 5,
      found: 999,
      soft_match: 999,
    })
    assert.equal(result.values.found, null)
    assert.equal(result.values.soft_match, null)
    assert.equal(result.values.no_match, 5)
    assert.equal(result.values.quantity, 10) // 1 + 4 + 5, ignora el 10 del cliente
    assert.deepEqual(result.errors, [])
  })

  it("parsea solo enteros no negativos", () => {
    assert.equal(parseFieldValue(" 12 "), 12)
    assert.equal(parseFieldValue(""), null)
    assert.equal(parseFieldValue("1.5"), "invalid")
    assert.equal(parseFieldValue("-2"), "invalid")
    assert.equal(parseFieldValue("2e3"), "invalid")
  })
})

describe("buildSheetRow", () => {
  it("respeta el contrato A-O y deja vacío lo que no aplica", () => {
    const row = buildSheetRow({
      submittedAt: "2026-10-19T18:01:46.000Z",
      clientEventId: "6514b314-d0fe-4741-be82-c6864c4d99ba",
      workerEmail: "aorue@grupokelsoft.com",
      teamOwner: "T&B and Sports",
      bu: "T&B",
      track: "T&B",
      activity: "reverse_search",
      values: { quantity: 216, found: 142, not_found: 74, hard_match: null, soft_match: null, no_match: null },
    })

    assert.equal(row.length, SHEET_COLUMN_COUNT)
    assert.equal(row[0], "19/10/2026 13:01:46") // Bogotá (UTC-5), no ART
    assert.equal(row[1], "6514b314-d0fe-4741-be82-c6864c4d99ba")
    assert.equal(row[2], "aorue@grupokelsoft.com")
    assert.equal(row[3], "aorue")
    assert.equal(row[4], "T&B and Sports")
    assert.equal(row[5], "T&B")
    assert.equal(row[6], "T&B")
    assert.equal(row[7], "reverse_search")
    assert.equal(row[8], "") // OUTCOME
    assert.equal(row[9], 216)
    assert.equal(row[10], 142)
    assert.equal(row[11], 74)
    // Columnas no aplicables: string vacío, NUNCA 0 (ensucia el reporte externo).
    assert.equal(row[12], "")
    assert.equal(row[13], "")
    assert.equal(row[14], "")
  })

  it("permite override explícito de la zona de la hoja", () => {
    const row = buildSheetRow({
      submittedAt: "2026-10-19T18:01:46.000Z",
      timeZone: "America/Argentina/Buenos_Aires",
      clientEventId: "6514b314-d0fe-4741-be82-c6864c4d99ba",
      workerEmail: "aorue@grupokelsoft.com",
      teamOwner: "T&B and Sports",
      bu: "T&B",
      track: "T&B",
      activity: "reverse_search",
      values: { quantity: 216, found: 142, not_found: 74, hard_match: null, soft_match: null, no_match: null },
    })

    assert.equal(row[0], "19/10/2026 15:01:46")
  })

  it("un ISO inválido no rompe el formateo", () => {
    assert.equal(formatSheetTimestamp("no-es-fecha"), "")
  })
})

// ---------------------------------------------------------------------------
// Persistencia
// ---------------------------------------------------------------------------

const VALUES = { quantity: 216, found: 142, not_found: 74, hard_match: null, soft_match: null, no_match: null }

async function seedProfile(personId: string): Promise<void> {
  await mutate(
    `INSERT INTO manual_load_profiles (id, person_id, team_owner, bu, track, activity, enabled, created_at)
     VALUES (?, ?, 'T&B and Sports', 'T&B', 'T&B', 'reverse_search', 1, ?)`,
    [`profile-${personId}`, personId, new Date().toISOString()],
  )
}

describe("upsertLoad", () => {
  it("recargar el mismo día actualiza y conserva el UUID del evento", async () => {
    const first = await upsertLoad({
      personId: "p1",
      workDate: "2026-10-19",
      teamOwner: "T&B and Sports",
      bu: "T&B",
      track: "T&B",
      activity: "reverse_search",
      values: VALUES,
    })
    const second = await upsertLoad({
      personId: "p1",
      workDate: "2026-10-19",
      teamOwner: "T&B and Sports",
      bu: "T&B",
      track: "T&B",
      activity: "reverse_search",
      values: { ...VALUES, quantity: 300, found: 200, not_found: 100 },
    })

    assert.equal(second.id, first.id)
    assert.equal(second.clientEventId, first.clientEventId)
    assert.equal(second.createdAt, first.createdAt) // timestamp original del evento
    assert.equal(second.quantity, 300)
    assert.equal(second.syncStatus, "pending")
  })
})

describe("saveManualLoad", () => {
  it("rechaza una iniciativa que no está en el perfil", async () => {
    await seedProfile("p2")
    const result = await saveManualLoad({
      personId: "p2",
      bu: "AURORA",
      track: "Claims_Sellers",
      activity: "regular_tag",
      raw: { not_found: "1", hard_match: "4", no_match: "5" },
    })
    assert.equal(result.ok, false)
    if (!result.ok) assert.deepEqual(result.errors, ["No tenés habilitada esa iniciativa."])
  })

  it("toma el team_owner del PERFIL, no del form", async () => {
    await seedProfile("p3")
    const result = await saveManualLoad({
      personId: "p3",
      bu: "T&B",
      track: "T&B",
      activity: "reverse_search",
      // El tipo ni siquiera permite mandar team_owner: sale del perfil.
      raw: { found: "10", not_found: "4" },
    })
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.load.teamOwner, "T&B and Sports")
      assert.equal(result.load.quantity, 14)
    }
  })

  it("usa la fecha ART del submit", async () => {
    await seedProfile("p4")
    // 01:30 UTC del 20 = 22:30 ART del 19.
    const result = await saveManualLoad({
      personId: "p4",
      bu: "T&B",
      track: "T&B",
      activity: "reverse_search",
      raw: { found: "6", not_found: "4" },
      now: new Date("2026-10-20T01:30:00.000Z"),
    })
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.load.workDate, "2026-10-19")
  })
})

// ---------------------------------------------------------------------------
// Push a la hoja (sin red: fetch inyectado)
// ---------------------------------------------------------------------------

type Call = { url: string; method: string; body: unknown }

function fakeTransport(handler: (call: Call) => { status?: number; body?: unknown }): {
  transport: SheetsTransport
  calls: Call[]
} {
  const calls: Call[] = []
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: decodeURIComponent(String(input)),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : null,
    }
    calls.push(call)
    const result = handler(call)
    return new Response(JSON.stringify(result.body ?? {}), { status: result.status ?? 200 })
  }) as typeof fetch
  return { transport: { fetchFn, getAccessToken: async () => "test-token" }, calls }
}

function sampleLoad(overrides: Partial<ManualTaskLoad> = {}): ManualTaskLoad {
  return {
    id: "load-1",
    personId: "p1",
    clientEventId: "event-uuid-1",
    workDate: "2026-10-19",
    teamOwner: "T&B and Sports",
    bu: "T&B",
    track: "T&B",
    activity: "reverse_search",
    quantity: 216,
    found: 142,
    notFound: 74,
    hardMatch: null,
    softMatch: null,
    noMatch: null,
    createdAt: "2026-10-19T18:01:46.000Z",
    updatedAt: "2026-10-19T18:01:46.000Z",
    syncStatus: "pending",
    syncStartedAt: null,
    syncAttempts: 0,
    sheetRow: null,
    lastError: null,
    syncedAt: null,
    ...overrides,
  }
}

describe("pushLoadToSheet", () => {
  it("appendea cuando el UUID no está en la hoja y devuelve la fila real", async () => {
    const { transport, calls } = fakeTransport((call) => {
      if (call.method === "GET") return { body: { values: [["header"], ["otro-uuid"]] } }
      return { body: { updates: { updatedRange: "Events!A12:O12" } } }
    })

    const row = await pushLoadToSheet(sampleLoad(), "aorue@grupokelsoft.com", transport, CONFIG)

    assert.equal(row, 12)
    const append = calls.find((call) => call.url.includes(":append"))
    assert.ok(append)
    assert.ok(append.url.includes("valueInputOption=USER_ENTERED"))
    // OVERWRITE (no INSERT_ROWS): conserva el formato de la fila vacía.
    assert.ok(append.url.includes("insertDataOption=OVERWRITE"))
    const body = append.body as { values: string[][] }
    assert.equal(body.values[0].length, SHEET_COLUMN_COUNT)
    // La fila usa la zona de la config de la hoja (Bogotá), no ART.
    assert.equal(body.values[0][0], "19/10/2026 13:01:46")
  })

  it("actualiza la fila existente en vez de duplicar", async () => {
    const { transport, calls } = fakeTransport((call) => {
      if (call.method === "GET") return { body: { values: [["header"], ["event-uuid-1"]] } }
      return { body: {} }
    })

    const row = await pushLoadToSheet(sampleLoad(), "aorue@grupokelsoft.com", transport, CONFIG)

    assert.equal(row, 2)
    assert.equal(calls.some((call) => call.url.includes(":append")), false)
    const update = calls.find((call) => call.method === "PUT")
    assert.ok(update)
    assert.ok(update.url.includes("Events!A2:O2"))
  })

  it("si el append no informa la fila, reubica por UUID", async () => {
    let searches = 0
    const transport: SheetsTransport = {
      getAccessToken: async () => "test-token",
      fetchFn: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") {
          searches += 1
          // Antes del append el UUID no está; después sí.
          const values = searches === 1 ? [["x"]] : [["x"], ["y"], ["event-uuid-1"]]
          return new Response(JSON.stringify({ values }), { status: 200 })
        }
        // Append sin `updatedRange`.
        return new Response(JSON.stringify({}), { status: 200 })
      }) as typeof fetch,
    }

    const row = await pushLoadToSheet(sampleLoad(), "aorue@grupokelsoft.com", transport, CONFIG)
    assert.equal(searches, 2)
    assert.equal(row, 3)
  })

  it("propaga el status de Google como error del push", async () => {
    const { transport } = fakeTransport(() => ({ status: 403, body: { error: { message: "no access" } } }))
    await assert.rejects(
      () => pushLoadToSheet(sampleLoad(), "aorue@grupokelsoft.com", transport, CONFIG),
      /Sheets API 403/,
    )
  })
})

// ---------------------------------------------------------------------------
// Drain del worker
// ---------------------------------------------------------------------------

async function seedPersonAndLoad(personId: string, email: string): Promise<ManualTaskLoad> {
  await mutate(
    "INSERT INTO people (id, canonical_name, display_name, google_email, created_at) VALUES (?, ?, ?, ?, ?)",
    [personId, `canonical-${personId}`, "Persona Test", email, new Date().toISOString()],
  )
  await seedProfile(personId)
  return upsertLoad({
    personId,
    workDate: "2026-10-19",
    teamOwner: "T&B and Sports",
    bu: "T&B",
    track: "T&B",
    activity: "reverse_search",
    values: VALUES,
  })
}

describe("markLoadSynced (guard anti-carrera)", () => {
  it("no marca enviada una versión corregida mientras el push estaba en vuelo", async () => {
    const v1 = await upsertLoad({
      personId: "p40",
      workDate: "2026-10-19",
      teamOwner: "T&B and Sports",
      bu: "T&B",
      track: "T&B",
      activity: "reverse_search",
      values: VALUES,
    })
    const claimed = await claimLoadForSync(v1.id)
    assert.ok(claimed, "la fila se reclamó")

    // El usuario corrige MIENTRAS el push de v1 está en vuelo.
    const v2 = await upsertLoad({
      personId: "p40",
      workDate: "2026-10-19",
      teamOwner: "T&B and Sports",
      bu: "T&B",
      track: "T&B",
      activity: "reverse_search",
      values: { ...VALUES, quantity: 300, found: 200, not_found: 100 },
    })
    assert.notEqual(v2.updatedAt, v1.updatedAt)

    // El push viejo no puede marcar la fila como enviada: la corrección se
    // perdería (hoja v1, DB v2, estado sent).
    assert.equal(await markLoadSynced(v1.id, 12, claimed!.updatedAt), false)

    // Y v2 sigue en la cola para que la empuje el drain.
    const next = await claimNextPendingSync()
    assert.ok(next)
    assert.equal(next!.quantity, 300)
  })
})

describe("perfiles apagados (enabled = 0)", () => {
  const AURORA = { teamOwner: "CI", bu: "AURORA", track: "Claims_Sellers", activity: "regular_tag" }

  it("no dan acceso ni permiten cargar", async () => {
    await upsertProfile({ personId: "p30", ...AURORA, enabled: false })

    assert.equal(await hasActiveProfile("p30"), false)
    assert.equal(await findActiveProfile("p30", AURORA.bu, AURORA.track, AURORA.activity), undefined)

    const result = await saveManualLoad({
      personId: "p30",
      bu: AURORA.bu,
      track: AURORA.track,
      activity: AURORA.activity,
      raw: { not_found: "1", hard_match: "1", no_match: "1" },
    })
    assert.equal(result.ok, false)
  })

  it("volver a correr el seed con enabled lo prende (idempotente)", async () => {
    await upsertProfile({ personId: "p31", ...AURORA, enabled: false })
    assert.equal(await hasActiveProfile("p31"), false)

    await upsertProfile({ personId: "p31", ...AURORA, enabled: true })
    assert.equal(await hasActiveProfile("p31"), true)
    assert.ok(await findActiveProfile("p31", AURORA.bu, AURORA.track, AURORA.activity))
  })
})

describe("pushManualLoadNow (guardado inmediato)", () => {
  it("empuja en el acto, deja la fila enviada y no repite", async () => {
    const load = await seedPersonAndLoad("p20", "aorue@grupokelsoft.com")
    const { transport, calls } = fakeTransport((call) => {
      if (call.method === "GET") return { body: { values: [["header"]] } }
      return { body: { updates: { updatedRange: "Events!A5:O5" } } }
    })

    assert.equal(await pushManualLoadNow(load.id, { transport, config: CONFIG }), true)
    assert.ok(calls.some((call) => call.url.includes(":append")))

    // Ya no está pending: el segundo intento no pushea (lo tiene el worker o
    // ya salió).
    assert.equal(await pushManualLoadNow(load.id, { transport, config: CONFIG }), false)
  })

  it("sin configuración no reclama la fila: queda pendiente para el worker", async () => {
    const load = await seedPersonAndLoad("p21", "aorue@grupokelsoft.com")
    const { transport } = fakeTransport(() => ({ body: {} }))

    assert.equal(await pushManualLoadNow(load.id, { transport }), false)
    assert.equal(await countPendingSyncs(), 1)
  })

  it("un 500 de Google deja la fila pendiente (invisible para el usuario)", async () => {
    const load = await seedPersonAndLoad("p22", "aorue@grupokelsoft.com")
    const { transport } = fakeTransport(() => ({ status: 500, body: { error: "boom" } }))

    assert.equal(await pushManualLoadNow(load.id, { transport, config: CONFIG }), false)
    assert.equal(await countPendingSyncs(), 1)
  })
})

describe("drainManualLoadsSync", () => {
  it("marca enviado y guarda la fila de la hoja", async () => {
    await seedPersonAndLoad("p10", "aorue@grupokelsoft.com")
    const { transport } = fakeTransport((call) => {
      if (call.method === "GET") return { body: { values: [["header"]] } }
      return { body: { updates: { updatedRange: "Events!A9:O9" } } }
    })

    const summary = await drainManualLoadsSync({ transport, config: CONFIG })

    assert.equal(summary.sent, 1)
    assert.equal(summary.failed, 0)
    assert.equal(summary.pendingAfter, 0)

    const claimed = await claimNextPendingSync()
    assert.equal(claimed, undefined)
  })

  it("un 500 de Google deja la fila pendiente para reintentar", async () => {
    await seedPersonAndLoad("p11", "aorue@grupokelsoft.com")
    const { transport } = fakeTransport(() => ({ status: 500, body: { error: "boom" } }))

    const summary = await drainManualLoadsSync({ transport, config: CONFIG })

    assert.equal(summary.claimed, 1) // no se re-reclama en el mismo pase
    assert.equal(summary.failed, 1)
    assert.equal(summary.pendingAfter, 1)
  })

  it("sin configuración no reclama filas (no quema reintentos)", async () => {
    await seedPersonAndLoad("p12", "aorue@grupokelsoft.com")

    const summary = await drainManualLoadsSync({ config: undefined })

    assert.ok(summary.error)
    assert.equal(summary.claimed, 0)
    assert.equal(summary.pendingAfter, 1)
  })

  it("sin email de la persona no empuja y deja el error registrado", async () => {
    await mutate(
      "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
      ["p13", "canonical-p13", "Sin Email", new Date().toISOString()],
    )
    await seedProfile("p13")
    await upsertLoad({
      personId: "p13",
      workDate: "2026-10-19",
      teamOwner: "T&B and Sports",
      bu: "T&B",
      track: "T&B",
      activity: "reverse_search",
      values: VALUES,
    })
    const { transport, calls } = fakeTransport(() => ({ body: {} }))

    const summary = await drainManualLoadsSync({ transport, config: CONFIG })

    assert.equal(summary.failed, 1)
    assert.equal(calls.length, 0)
  })
})

describe("markLoadSyncError", () => {
  it("agota los reintentos y queda terminal", async () => {
    const load = await upsertLoad({
      personId: "p14",
      workDate: "2026-10-19",
      teamOwner: "T&B and Sports",
      bu: "T&B",
      track: "T&B",
      activity: "reverse_search",
      values: VALUES,
    })
    await mutate("UPDATE manual_task_loads SET sync_status = 'syncing', sync_attempts = 5 WHERE id = ?", [load.id])
    await markLoadSyncError(load.id, "falló")

    const claimed = await claimNextPendingSync()
    assert.equal(claimed, undefined)
  })
})

describe("MANUAL_LOAD_FIELD_KEYS", () => {
  it("cubre las seis columnas numéricas del contrato", () => {
    assert.equal(MANUAL_LOAD_FIELD_KEYS.length, 6)
  })
})
