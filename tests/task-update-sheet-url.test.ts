/**
 * updateTask — quitar la planilla de una tarea (temp DBs only).
 *
 * Regresión: el guard trataba `sheetUrl: null` como "URL inválida", así que era
 * IMPOSIBLE vaciar la URL (necesario para una planilla push-only sin hoja
 * accesible). Ahora `null`/"" limpia y sólo un string no vacío que no parsea
 * se rechaza.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import { getTaskById, insertTask } from "@/lib/db/repos/tasks"
import { updateTask } from "@/lib/services/tasks"
import { resetDb, testDb } from "./helpers/db"

const SHEET_URL = "https://docs.google.com/spreadsheets/d/abc123/edit?gid=0"

beforeEach(async () => {
  await resetDb()
  await testDb()
})

describe("updateTask — quitar la planilla", () => {
  it("sheetUrl: null limpia la URL (no la trata como inválida)", async () => {
    const task = await insertTask("user-a", { title: "T", sheetUrl: SHEET_URL })
    assert.equal((await getTaskById(task.id))?.sheetUrl, SHEET_URL)

    await updateTask(task.id, { sheetUrl: null })

    assert.equal((await getTaskById(task.id))?.sheetUrl, null)
  })

  it("sheetUrl: \"\" también limpia", async () => {
    const task = await insertTask("user-a", { title: "T", sheetUrl: SHEET_URL })
    await updateTask(task.id, { sheetUrl: "" })
    assert.equal((await getTaskById(task.id))?.sheetUrl, null)
  })

  it("un string no vacío que no es planilla SIGUE rechazándose", async () => {
    const task = await insertTask("user-a", { title: "T", sheetUrl: SHEET_URL })
    await assert.rejects(
      () => updateTask(task.id, { sheetUrl: "no-es-una-url" }),
      /no es una planilla de Google Sheets válida/,
    )
    assert.equal((await getTaskById(task.id))?.sheetUrl, SHEET_URL)
  })
})
