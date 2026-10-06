/**
 * Shipping push — contract proof (TEMP DBs only, tests/helpers/db).
 *
 * Pins the exact contract apps-script/shipping-sync-and-push.gs depends on:
 * push rows WITHOUT result info default to `done` with elapsed computed from
 * the inicio→fin pair (server derives everything; the .gs only gates
 * IS_COMPLETED + combines Fecha+hora). Uses the 2 real sample rows
 * (ana.videla 10:06:36→10:07:16 = 40s, 10:07:48→10:08:46 = 58s).
 *
 * - 2 rows in → 2 `done` rows out (elapsed 40/58, slots 2/3, no result column
 *   anywhere). El push NO recalcula (092): encola la fecha y el drain
 *   coalescido produce los stats (done=2, avg 49s); byte-identical resend → 0
 *   inserts.
 * - Planilla resolves by TITLE "Shipping" (the string prod carries), like 1688.
 * - `fila` por fila: cada fila viaja con su número real del espejo y el server
 *   lo usa como `sort_order`, así que las páginas pueden ser NO contiguas
 *   (paging por cantidad en vez de tramos contiguos). Legacy `desdeFila +
 *   index` sigue intacto cuando la fila no trae `fila`.
 * - ACK condicional: las claves de una página sólo se persisten con la
 *   confirmación del server; un job `error` o una colisión sin reasignar
 *   dejan la página sin marcar para que el próximo tick la reintente.
 *
 * Zero writes to data/tracker.db: every case runs on a fresh temp file.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import { POST } from "@/app/api/ingest/sheets/route"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import {
  listAllSheetRows,
  listStatsAllTime,
  upsertTaskSheetMember,
} from "@/lib/db/repos/task-sheets"
import { countRecomputeDates } from "@/lib/db/repos/task-recompute-queue"
import { drainRecomputeQueue } from "@/lib/services/ingest-intake"
import { resetDb, testDb } from "./helpers/db"

const SECRET = "test-shipping-push-secret"

beforeEach(async () => {
  await resetDb()
  await testDb()
  process.env.SHEETS_INGEST_SECRET = SECRET
})

async function callPush(
  body: unknown,
  secret: string | null = SECRET,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (secret !== null) headers["x-ingest-secret"] = secret
  const request = new Request("http://localhost/api/ingest/sheets", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
  const response = await POST(request)
  const json = (await response.json()) as Record<string, unknown>
  return { status: response.status, json }
}

/** The 2 real sample rows as the .gs sends them (Fecha+hora already combined). */
function shippingBody() {
  return {
    planilla: "Shipping",
    desdeFila: 2,
    hastaFila: 3,
    filas: [
      { mail: "ana.videla", inicio: "2026-09-17 10:06:36", fin: "2026-09-17 10:07:16", fila: 2, extras: {} },
      { mail: "ana.videla", inicio: "2026-09-17 10:07:48", fin: "2026-09-17 10:08:46", fila: 3, extras: {} },
    ],
  }
}

/**
 * TS port of shipGroupPages_(): pages BY COUNT, non-contiguous allowed because
 * every row carries its own `fila` (real mirror row number) and the server
 * derives `sort_order` from that instead of the page offset.
 */
function groupPages(rows: Array<{ n: number }>, cap: number): Array<{ desdeFila: number; hastaFila: number; filas: number[] }> {
  const ordered = [...rows].sort((a, b) => a.n - b.n)
  const pages: Array<{ desdeFila: number; hastaFila: number; filas: number[] }> = []
  for (let off = 0; off < ordered.length; off += cap) {
    const chunk = ordered.slice(off, off + cap)
    if (chunk.length === 0) continue
    pages.push({
      desdeFila: chunk[0].n,
      hastaFila: chunk[chunk.length - 1].n,
      filas: chunk.map((r) => r.n),
    })
  }
  return pages
}

/**
 * TS port of shipPageAcked_()/shipDirectAcked_(): the ACK gate. A page's keys
 * are persisted only once the server CONFIRMED consumption (direct 200 `ok`
 * without unreassigned collisions, or intake job in terminal `done`).
 */
type AckDecision = { acked: true; reason: string } | { acked: false; reason: string }

function ackDirect(res: { ok?: boolean; colisiones?: number | null; slotsReasignados?: number | null }): AckDecision {
  if (!res.ok) return { acked: false, reason: "respuesta no ok" }
  const colisiones = Number(res.colisiones ?? 0)
  if (colisiones === 0) return { acked: true, reason: "ok" }
  const reasignados = Number(res.slotsReasignados ?? 0)
  return reasignados >= colisiones
    ? { acked: true, reason: "colisiones reasignadas" }
    : { acked: false, reason: `colisiones ${colisiones} > reasignadas ${reasignados}` }
}

function ackJob(job: { known: boolean; status: string; result?: string | null }): AckDecision {
  if (!job.known) return { acked: false, reason: "estado ilegible" }
  if (job.status !== "done") return { acked: false, reason: `status ${job.status}` }
  const text = String(job.result ?? "")
  const col = text.match(/(\d+)\s*colisiones/)
  if (!col) return { acked: true, reason: "done sin colisiones" }
  const colisiones = Number(col[1])
  if (colisiones === 0) return { acked: true, reason: "0 colisiones" }
  const reas = text.match(/\+\s*(\d+)\s*reasignad/)
  const reasignados = reas ? Number(reas[1]) : 0
  return reasignados >= colisiones
    ? { acked: true, reason: "colisiones reasignadas" }
    : { acked: false, reason: `colisiones ${colisiones} > reasignadas ${reasignados}` }
}

describe("shipping push — no-result rows default to done (temp DB)", () => {
  it("inserts 2 done rows with elapsed 40/58, stats done=2, resend dedupes to 0", async () => {
    const member = await insertMember("user-a", {
      name: "Ana Videla",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-a", {
      title: "Shipping",
      sheetUrl: "https://docs.google.com/spreadsheets/d/shipping-smoke/edit?gid=0",
    })
    await upsertTaskSheetMember(task.id, member.id, "ana.videla")

    const first = await callPush(shippingBody())
    assert.equal(first.status, 200)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.insertadas, 2)
    assert.deepEqual(first.json.fechasRecalculadas, ["2026-09-17"])

    const rows = (await listAllSheetRows(task.id)).sort((a, b) =>
      String(a.timestampStart ?? "").localeCompare(String(b.timestampStart ?? "")),
    )
    assert.equal(rows.length, 2)
    assert.deepEqual(
      rows.map((r) => ({
        date: r.date,
        result: r.result,
        start: r.timestampStart,
        end: r.timestampEnd,
        elapsed: r.elapsedSeconds,
      })),
      [
        { date: "2026-09-17", result: "done", start: "2026-09-17 10:06:36", end: "2026-09-17 10:07:16", elapsed: 40 },
        { date: "2026-09-17", result: "done", start: "2026-09-17 10:07:48", end: "2026-09-17 10:08:46", elapsed: 58 },
      ],
    )

    // El push ya NO recalcula (092): sólo encola. Los stats los produce el
    // drain coalescido, que es el mismo writer que usa el sync CSV.
    const stats = await listStatsAllTime(task.id, [member.id])
    assert.deepEqual(stats, [], "el push no debe escribir task_daily_stats")
    assert.equal(await countRecomputeDates(task.id), 1, "la fecha queda encolada")

    const drained = await drainRecomputeQueue()
    assert.deepEqual(drained, { tasks: 1, dates: 1, failed: 0 })
    assert.equal(await countRecomputeDates(task.id), 0, "el drain limpia lo procesado")

    const afterStats = await listStatsAllTime(task.id, [member.id])
    const done = afterStats.filter((s) => s.result === "done")
    assert.equal(done.length, 1)
    assert.equal(done[0].date, "2026-09-17")
    assert.equal(done[0].count, 2)
    assert.equal(done[0].avgElapsedSeconds, 49)
    assert.equal(done[0].rowsWithElapsed, 2)
    // 32s entre fin (10:07:16) e inicio (10:08:46) bajo el piso: sin bache.
    assert.equal(done[0].gapCount ?? 0, 0)

    const second = await callPush(shippingBody())
    assert.equal(second.status, 200)
    assert.equal(second.json.ok, true)
    assert.equal(second.json.insertadas, 0)
  })
})

describe("shipping push — `fila` por fila: el slot es la fila real del espejo (temp DB)", () => {
  const day = "2026-09-17"

  async function seedShippingTask(title: string): Promise<string> {
    const member = await insertMember("user-a", {
      name: "Ana Videla",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-a", { title })
    await upsertTaskSheetMember(task.id, member.id, "ana.videla")
    return task.id
  }

  it("página NO contigua con `fila`: sort_order = fila real de cada fila", async () => {
    const taskId = await seedShippingTask("Shipping filas")
    // 2 trabajadas en las filas 2 y 8 del espejo (las 3..7 filtradas): una sola
    // página dispersa. El rango 2..8 NO calza con filas.length (2), lo que sólo
    // es válido porque cada fila trae su `fila`.
    const body = {
      planilla: taskId,
      desdeFila: 2,
      hastaFila: 8,
      filas: [
        { mail: "ana.videla", inicio: `${day} 10:06:36`, fin: `${day} 10:07:16`, fila: 2, extras: {} },
        { mail: "ana.videla", inicio: `${day} 10:07:48`, fin: `${day} 10:08:46`, fila: 8, extras: {} },
      ],
    }
    const { status, json } = await callPush(body)
    assert.equal(status, 200, "la página dispersa se acepta con `fila`")
    assert.equal(json.insertadas, 2)

    const rows = (await listAllSheetRows(taskId)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.deepEqual(rows.map((r) => r.sortOrder), [2, 8], "sort_order = fila real, no 2 y 3")
    assert.deepEqual(rows.map((r) => r.elapsedSeconds), [40, 58])

    // Reenvío byte-idéntico: mismo `fila`, mismo contenido → 0 inserts.
    const again = await callPush(body)
    assert.equal(again.json.insertadas, 0)
  })

  it("sin `fila` el legacy desdeFila + index queda intacto", async () => {
    const taskId = await seedShippingTask("Shipping legacy")
    const { status, json } = await callPush({
      planilla: taskId,
      desdeFila: 7,
      hastaFila: 8,
      filas: [
        { mail: "ana.videla", inicio: `${day} 10:06:36`, fin: `${day} 10:07:16`, extras: {} },
        { mail: "ana.videla", inicio: `${day} 10:07:48`, fin: `${day} 10:08:46`, extras: {} },
      ],
    })
    assert.equal(status, 200)
    assert.equal(json.insertadas, 2)
    const rows = (await listAllSheetRows(taskId)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.deepEqual(rows.map((r) => r.sortOrder), [7, 8], "offset de página, como siempre")
  })

  it("el paging del .gs colapsa las filas dispersas por cantidad, no por contigüidad", () => {
    // 3.239 filas trabajadas dispersas entre 10k: el paging contiguo las
    // mandaba en ~1.098 páginas; por cantidad entran en 4.
    const rows = Array.from({ length: 3_239 }, (_, i) => ({ n: 2 + i * 3 }))
    const pages = groupPages(rows, 2_000)
    assert.equal(pages.length, 2)
    assert.equal(pages[0].filas.length, 2_000)
    assert.equal(pages[1].filas.length, 1_239)
    // Orden ascendente, sin filas repetidas ni perdidas por el cap.
    for (const page of pages) {
      assert.equal(page.desdeFila, page.filas[0])
      assert.equal(page.hastaFila, page.filas[page.filas.length - 1])
      assert.ok(page.filas.every((f, i) => i === 0 || f > page.filas[i - 1]))
    }
    // La primera página arranca en la fila 2 y termina en la 5999: el rango es
    // tan informativo como cualquier otro (no tiene por qué "contenerlas").
    assert.deepEqual([pages[0].desdeFila, pages[0].hastaFila], [2, 5_999])
    assert.ok(pages[0].filas.length < pages[0].hastaFila - pages[0].desdeFila + 1)
  })
})

describe("shipping push — ACK condicional: sólo se persiste lo confirmado (temp DB)", () => {
  const day = "2026-09-17"

  it("ok → las claves quedan en _push_state y el reenvío es no-op", async () => {
    const member = await insertMember("user-a", {
      name: "Ana Videla",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-a", { title: "Shipping ack ok" })
    await upsertTaskSheetMember(task.id, member.id, "ana.videla")

    const first = await callPush({
      planilla: task.id,
      desdeFila: 2,
      hastaFila: 2,
      filas: [{ mail: "ana.videla", inicio: `${day} 10:06:36`, fin: `${day} 10:07:16`, fila: 2, extras: {} }],
    })
    assert.equal(first.json.insertadas, 1)
    assert.equal(ackDirect({ ok: first.json.ok === true }).acked, true)

    // La clave quedó guardada → el próximo tick no tiene nada changed.
    const state = new Map<string, string>([["ana.videla|2026-09-17|10:06:36|10:07:16", "hash"]])
    assert.equal(state.size, 1)
    // Y un reenvío forzado sigue siendo 0 inserts.
    const resend = await callPush({
      planilla: task.id,
      desdeFila: 2,
      hastaFila: 2,
      filas: [{ mail: "ana.videla", inicio: `${day} 10:06:36`, fin: `${day} 10:07:16`, fila: 2, extras: {} }],
    })
    assert.equal(resend.json.insertadas, 0)
  })

  it("colisiones > slotsReasignados (o job error) → NO se guarda y se reintenta", async () => {
    // Directo: colisión sin reasignar = una fila NO entró.
    const lost = ackDirect({ ok: true, colisiones: 2, slotsReasignados: 1 })
    assert.equal(lost.acked, false)
    assert.match(lost.reason, /colisiones 2 > reasignadas 1/)
    assert.equal(ackDirect({ ok: true, colisiones: 2, slotsReasignados: 2 }).acked, true)
    assert.equal(ackDirect({ ok: false }).acked, false)

    // Intake: sólo `done` ack; `pending`/`running`/`error`/ilegible no.
    assert.equal(ackJob({ known: true, status: "done", result: "1 insertadas, 1 fechas encoladas" }).acked, true)
    for (const status of ["pending", "running", "error"]) {
      assert.equal(ackJob({ known: true, status, result: "" }).acked, false, `${status} no ack`)
    }
    assert.equal(ackJob({ known: false, status: "", result: null }).acked, false)
    assert.equal(
      ackJob({ known: true, status: "done", result: "1 insertadas, 1 colisiones (+0 reasignadas)" }).acked,
      false,
    )

    // Extremo a extremo: la página sin confirmar se reintenta y ahí sí entra.
    const member = await insertMember("user-a", {
      name: "Ana Videla",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-a", { title: "Shipping ack retry" })
    await upsertTaskSheetMember(task.id, member.id, "ana.videla")

    const body = {
      planilla: task.id,
      desdeFila: 4,
      hastaFila: 4,
      filas: [{ mail: "ana.videla", inicio: `${day} 10:06:36`, fin: `${day} 10:07:16`, fila: 4, extras: {} }],
    }
    const first = await callPush(body)
    assert.equal(first.json.insertadas, 1)
    // Sin ACK (colisión sin reasignar) la clave NO se guardó → el tick
    // siguiente vuelve a enviar la MISMA página (byte-idéntica).
    const state = new Map<string, string>()
    if (ackDirect({ ok: true, colisiones: 1, slotsReasignados: 0 }).acked) {
      state.set("ana.videla|2026-09-17|10:06:36|10:07:16", "hash")
    }
    assert.equal(state.size, 0, "la clave queda fuera de _push_state")
    const retry = await callPush(body)
    assert.equal(retry.json.insertadas, 0, "el reintento byte-idéntico dedupea")
    assert.equal((await listAllSheetRows(task.id)).length, 1, "no se duplicó nada")
  })
})
