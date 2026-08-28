/**
 * Mapeo dinámico de columnas + archivado de iniciativas (migración 048).
 *
 * Cubre: suggestColumnMap (exacto / case-insensitive / multi-resultado /
 * parcial), syncTaskSheet CON mapa (columnas reales no-aliases, gate de
 * estado, modo multi-resultado genérico), mapa sin rol requerido → error +
 * last_sync_error, regresión legacy (sin mapa siguen los aliases
 * hardcodeados) y archivado (excluida del sync, guard skipped, desarchivar
 * restaura, autorización solo supervisores).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { suggestColumnMap, syncTaskSheet, type SheetColumnMap } from "@/lib/services/task-sheets"
import { archiveTask, createTask, unarchiveTask, updateTask } from "@/lib/services/tasks"
import { insertMember } from "@/lib/db/repos/members"
import {
  getTaskById,
  insertTask,
  listAllTasksWithSheetUrl,
  listArchivedTasksWithSheetUrl,
  setTaskArchived,
  updateTaskSheetColumnMap,
} from "@/lib/db/repos/tasks"
import { listAllSheetRows } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"
import { todayISO } from "@/lib/domain/date"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, role = "supervisor", celula: string | null = "M6"): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [id, username, "hash", role, celula, new Date().toISOString()],
  })
}

/** Stubs global fetch so the sync reads an in-memory CSV instead of Google. */
function stubSheetCsv(csv: string): void {
  globalThis.fetch = (async () => new Response(csv, { status: 200 })) as typeof fetch
}

const SHEET_URL = "https://docs.google.com/spreadsheets/d/columns-test-1/edit?gid=0"

async function seedTaskWithMember(): Promise<{ taskId: string; memberId: string }> {
  await seedUser("user-m6", "m6")
  const member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
  const task = await insertTask("user-m6", { title: "T1", sheetUrl: SHEET_URL })
  return { taskId: task.id, memberId: member.id }
}

const LEGACY_CSV = ["USER,TASK_STATUS,FECHA,FINAL_RESULT", `juan.perez,done,${todayISO()},Hard_Match`].join("\n")

// ---------------------------------------------------------------------------
// suggestColumnMap
// ---------------------------------------------------------------------------

describe("suggestColumnMap", () => {
  it("sugiere aliases exactos (case-insensitive) para cada rol", () => {
    const suggestion = suggestColumnMap([
      "user",
      "fecha",
      "task_status",
      "final_result",
      "timestamp_start",
      "timestamp_end",
      "detail",
      "offering_att_valor_decision",
      "rival_att_valor_decision",
    ])
    assert.equal(suggestion.user, "user")
    assert.equal(suggestion.date, "fecha")
    assert.equal(suggestion.status, "task_status")
    assert.deepEqual(suggestion.results, ["final_result"])
    assert.equal(suggestion.timestampStart, "timestamp_start")
    assert.equal(suggestion.timestampEnd, "timestamp_end")
    assert.equal(suggestion.detail, "detail")
    assert.equal(suggestion.offeringAtt, "offering_att_valor_decision")
    assert.equal(suggestion.rivalAtt, "rival_att_valor_decision")
  })

  it("multi-resultado: sugiere TODAS las columnas RESULTADO_* (Amazon/Temu/Falabella)", () => {
    const suggestion = suggestColumnMap(["USER", "UPDATE DATE", "RESULTADO_AMAZON", "RESULTADO_TEMU", "RESULTADO_FALABELLA"])
    assert.deepEqual(suggestion.results, ["RESULTADO_AMAZON", "RESULTADO_TEMU", "RESULTADO_FALABELLA"])
    assert.equal(suggestion.date, "UPDATE DATE")
  })

  it("fuzzy parcial: un header que CONTIENE el token del alias también matchea", () => {
    const suggestion = suggestColumnMap(["USERNAME", "FECHA_INGRESO", "DECISION_FINAL"])
    assert.equal(suggestion.user, "USERNAME")
    assert.equal(suggestion.date, "FECHA_INGRESO")
    assert.deepEqual(suggestion.results, ["DECISION_FINAL"])
  })

  it("sin match → null (y results vacío)", () => {
    const suggestion = suggestColumnMap(["Foo", "Bar", "Baz"])
    assert.equal(suggestion.user, null)
    assert.equal(suggestion.date, null)
    assert.equal(suggestion.status, null)
    assert.deepEqual(suggestion.results, [])
    assert.equal(suggestion.timestampStart, null)
  })
})

// ---------------------------------------------------------------------------
// syncTaskSheet CON mapa por tarea
// ---------------------------------------------------------------------------

describe("syncTaskSheet con mapa de columnas", () => {
  const MAPPED_CSV = [
    "Encargado,Día,Estado tarea,Decisión final",
    `juan.perez,${todayISO()},done,Hard_Match`,
    `juan.perez,${todayISO()},pending,Soft_Match`,
  ].join("\n")

  const mappedMap: SheetColumnMap = {
    user: "Encargado",
    date: "Día",
    status: "Estado tarea",
    results: ["Decisión final"],
    timestampStart: null,
    timestampEnd: null,
    detail: null,
    offeringAtt: null,
    rivalAtt: null,
  }

  it("resuelve las columnas REALES (no-aliases) y aplica el gate de estado", async () => {
    const { taskId, memberId } = await seedTaskWithMember()
    await updateTaskSheetColumnMap(taskId, JSON.stringify(mappedMap))
    stubSheetCsv(MAPPED_CSV)

    const summary = await syncTaskSheet(taskId)

    // Solo la fila con estado done cuenta.
    assert.equal(summary.countedRows, 1)
    assert.equal(summary.byResult.hard_match, 1)
    assert.equal(summary.byMember[memberId]?.hardMatch, 1)
    assert.equal(summary.byMember[memberId]?.done, 1)
    const rows = await listAllSheetRows(taskId)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].result, "hard_match")
    assert.equal(rows[0].memberId, memberId)
  })

  it("modo multi-resultado genérico: cada columna cuenta independiente, sin gate de estado", async () => {
    const { taskId, memberId } = await seedTaskWithMember()
    const multiMap: SheetColumnMap = {
      ...mappedMap,
      status: null,
      results: ["Resultado Amazon", "Resultado Temu"],
    }
    await updateTaskSheetColumnMap(taskId, JSON.stringify(multiMap))
    stubSheetCsv([
      "Encargado,Día,Resultado Amazon,Resultado Temu",
      `juan.perez,${todayISO()},Found,Not_Found`,
    ].join("\n"))

    const summary = await syncTaskSheet(taskId)

    // 1 fila → 2 resultados independientes (sin importar el estado).
    assert.equal(summary.countedRows, 2)
    assert.equal(summary.byResult.found, 1)
    assert.equal(summary.byResult.not_found, 1)
    assert.equal(summary.byMember[memberId]?.found, 1)
    assert.equal(summary.byMember[memberId]?.notFound, 1)
  })

  it("mapa sin rol requerido → error claro, cero filas y last_sync_error seteado", async () => {
    const { taskId } = await seedTaskWithMember()
    await updateTaskSheetColumnMap(taskId, JSON.stringify({ ...mappedMap, user: null }))
    stubSheetCsv(MAPPED_CSV)

    await assert.rejects(() => syncTaskSheet(taskId), /requeridas/)

    const reloaded = await getTaskById(taskId)
    assert.match(reloaded?.lastSyncError ?? "", /requeridas/)
    assert.equal((await listAllSheetRows(taskId)).length, 0)
  })

  it("mapa con columna que NO existe en la hoja → error (no filas silenciosas)", async () => {
    const { taskId } = await seedTaskWithMember()
    await updateTaskSheetColumnMap(taskId, JSON.stringify({ ...mappedMap, user: "NoExiste" }))
    stubSheetCsv(MAPPED_CSV)

    await assert.rejects(() => syncTaskSheet(taskId), /requeridas/)
    const reloaded = await getTaskById(taskId)
    assert.match(reloaded?.lastSyncError ?? "", /requeridas/)
  })

  it("mapa con columna OPCIONAL ausente (status mapeado que no existe) → error con el nombre de la columna", async () => {
    const { taskId } = await seedTaskWithMember()
    // El status mapeado apunta a un header que la hoja NO tiene: antes el
    // gate clásico veía "" en todas las filas → cero contadas sin explicación.
    await updateTaskSheetColumnMap(taskId, JSON.stringify({ ...mappedMap, status: "Estado que no existe" }))
    stubSheetCsv(MAPPED_CSV)

    await assert.rejects(() => syncTaskSheet(taskId), /Estado que no existe/)
    const reloaded = await getTaskById(taskId)
    assert.match(reloaded?.lastSyncError ?? "", /Estado que no existe/)
    assert.equal((await listAllSheetRows(taskId)).length, 0)
  })

  it("regresión: tarea SIN mapa sigue sincronizando con los aliases hardcodeados", async () => {
    const { taskId, memberId } = await seedTaskWithMember()
    stubSheetCsv(LEGACY_CSV)

    const summary = await syncTaskSheet(taskId)

    assert.equal(summary.countedRows, 1)
    assert.equal(summary.byResult.hard_match, 1)
    assert.equal(summary.byMember[memberId]?.hardMatch, 1)
  })
})

// ---------------------------------------------------------------------------
// Persistencia del mapa (createTask / updateTask)
// ---------------------------------------------------------------------------

describe("persistencia de sheet_column_map (servicio)", () => {
  const map: SheetColumnMap = {
    user: "Encargado",
    date: "Día",
    status: "Estado tarea",
    results: ["Decisión final"],
    timestampStart: null,
    timestampEnd: null,
    detail: null,
    offeringAtt: null,
    rivalAtt: null,
  }

  it("createTask persiste el mapa como JSON crudo; updateTask con null lo limpia", async () => {
    await seedUser("user-m6", "m6")
    const task = await createTask("user-m6", { title: "T1", sheetUrl: SHEET_URL, sheetColumnMap: map })

    const parsed = JSON.parse(task.sheetColumnMap!) as SheetColumnMap
    assert.equal(parsed.user, "Encargado")
    assert.deepEqual(parsed.results, ["Decisión final"])

    const cleared = await updateTask(task.id, { sheetColumnMap: null })
    assert.equal(cleared.sheetColumnMap, null)
  })

  it("mapa inválido (sin usuario/fecha o sin resultados) → error de validación", async () => {
    await seedUser("user-m6", "m6")
    await assert.rejects(
      () => createTask("user-m6", { title: "T", sheetUrl: SHEET_URL, sheetColumnMap: { ...map, user: null } }),
      /necesita usuario y fecha/,
    )
    await assert.rejects(
      () => createTask("user-m6", { title: "T", sheetUrl: SHEET_URL, sheetColumnMap: { ...map, results: [] } }),
      /al menos un resultado/,
    )
  })
})

// ---------------------------------------------------------------------------
// Archivado de iniciativas
// ---------------------------------------------------------------------------

describe("archivado de iniciativas", () => {
  it("archivada: excluida del sync, sync devuelve skipped sin tocar filas; desarchivar restaura", async () => {
    const { taskId } = await seedTaskWithMember()
    stubSheetCsv(LEGACY_CSV)

    await setTaskArchived(taskId, new Date().toISOString())

    // Excluida del listado del cron; visible en el listado de archivadas.
    assert.ok(!(await listAllTasksWithSheetUrl()).some((t) => t.id === taskId))
    assert.ok((await listArchivedTasksWithSheetUrl()).some((t) => t.id === taskId))

    // Guard: el sync (manual o carrera) devuelve skipped y no inserta nada.
    const summary = await syncTaskSheet(taskId)
    assert.equal(summary.skipped, true)
    assert.equal(summary.countedRows, 0)
    assert.equal((await listAllSheetRows(taskId)).length, 0)

    // Desarchivar restaura el sync normal.
    await setTaskArchived(taskId, null)
    const restored = await syncTaskSheet(taskId)
    assert.equal(restored.skipped, undefined)
    assert.equal(restored.countedRows, 1)
    assert.equal((await listAllSheetRows(taskId)).length, 1)
  })

  it("archiveTask/unarchiveTask: solo supervisores (la PM es rechazada)", async () => {
    await seedUser("user-m6", "m6", "supervisor", "M6")
    await seedUser("user-pm", "pm", "pm", null)
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: SHEET_URL })

    await assert.rejects(() => archiveTask("user-pm", task.id), /No autorizado/)
    await assert.rejects(() => unarchiveTask("user-pm", task.id), /No autorizado/)

    const archived = await archiveTask("user-m6", task.id)
    assert.ok(archived.archivedAt)
    const restored = await unarchiveTask("user-m6", task.id)
    assert.equal(restored.archivedAt, null)
    assert.equal(restored.id, task.id)
  })
})