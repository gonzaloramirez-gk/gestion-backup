/**
 * Pintado azul barra ↔ justificación en `task-sheet-detail` (2026-09-10).
 *
 * Cubre: normalización de keys (ISO "YYYY-MM-DD HH:MM:SS" vs "HH:MM" —
 * matchear sin normalizar es un bug silencioso), match barra ↔
 * justificación activa, y que anuladas / no-matcheadas / otro miembro NO
 * pintan. Más el core de lectura liviana (gate de sesión + validación).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { listActiveGapJustificationsCore } from "@/lib/actions/gap-justifications-core"
import {
  createJustification,
  voidJustificationById,
} from "@/lib/db/repos/gap-justifications"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import {
  buildJustifiedGapKeys,
  isGapJustified,
  justifiedGapViewKey,
  normalizeGapHM,
} from "@/lib/domain/gap-justification-keys"
import { resetDb, testDb } from "./helpers/db"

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

// ---------------------------------------------------------------------------
// Normalización + match (puro, sin BD)
// ---------------------------------------------------------------------------

describe("gap-justification-keys normalización", () => {
  it("ISO con espacio o T → HH:MM; HH:MM:SS → HH:MM; HH:MM tal cual", () => {
    assert.equal(normalizeGapHM("2026-09-08 10:14:00"), "10:14")
    assert.equal(normalizeGapHM("2026-09-08T10:14:00.000Z"), "10:14")
    assert.equal(normalizeGapHM("10:14:00"), "10:14")
    assert.equal(normalizeGapHM("10:14"), "10:14")
  })

  it("la card (ISO) y la justificación (HH:MM) producen la MISMA key", () => {
    const fromCard = justifiedGapViewKey("2026-09-08", "2026-09-08 10:14:00", "2026-09-08 10:30:00")
    const fromJustification = justifiedGapViewKey("2026-09-08", "10:14", "10:30")
    assert.equal(fromCard, fromJustification)
    assert.equal(fromCard, "2026-09-08|10:14|10:30")
  })

  it("match barra ↔ justificación; no-matcheadas NO pintan", () => {
    const keys = buildJustifiedGapKeys([{ date: "2026-09-08", from: "10:14", to: "10:30", minutes: 16 }])
    // El segmento de barra trae ISO — igual matchea.
    assert.equal(isGapJustified(keys, "2026-09-08", "2026-09-08 10:14:00", "2026-09-08 10:30:00"), true)
    // Otra ventana, otro día o set vacío → severidad original.
    assert.equal(isGapJustified(keys, "2026-09-08", "2026-09-08 11:00:00", "2026-09-08 11:20:00"), false)
    assert.equal(isGapJustified(keys, "2026-09-09", "2026-09-09 10:14:00", "2026-09-09 10:30:00"), false)
    assert.equal(isGapJustified(new Set(), "2026-09-08", "2026-09-08 10:14:00", "2026-09-08 10:30:00"), false)
  })
})

// ---------------------------------------------------------------------------
// Core de lectura liviana (con BD)
// ---------------------------------------------------------------------------

describe("listActiveGapJustificationsCore", () => {
  it("devuelve activas normalizadas a HH:MM; la anulada y la de otro miembro NO pintan", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await seedUser("user-pm", "pm", "pm", null)
    const member = await insertMember("user-sup", {
      name: "Ivan Gomez",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const other = await insertMember("user-sup", {
      name: "Otro Miembro",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-sup", { title: "1688" })
    const date = "2026-09-08"

    await createJustification({
      taskId: task.id,
      memberId: member.id,
      gapDate: date,
      windowFrom: "10:14",
      windowTo: "10:30",
      minutes: 16,
      motive: "1:1 no agendado",
      authorUserId: "user-sup",
    })
    const voided = await createJustification({
      taskId: task.id,
      memberId: member.id,
      gapDate: date,
      windowFrom: "11:00",
      windowTo: "11:20",
      minutes: 20,
      motive: "Vieja",
      authorUserId: "user-sup",
    })
    await voidJustificationById(voided.id, "user-sup")
    await createJustification({
      taskId: task.id,
      memberId: other.id,
      gapDate: date,
      windowFrom: "10:14",
      windowTo: "10:30",
      minutes: 16,
      motive: "De otro",
      authorUserId: "user-sup",
    })

    // La PM también lee (es display de datos que ya ve en el diálogo).
    const result = await listActiveGapJustificationsCore("user-pm", task.id, member.id, date, date)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(result.data, [{ date, from: "10:14", to: "10:30", minutes: 16 }])

    const keys = buildJustifiedGapKeys(result.data)
    assert.equal(isGapJustified(keys, date, `${date} 10:14:00`, `${date} 10:30:00`), true)
    assert.equal(isGapJustified(keys, date, `${date} 11:00:00`, `${date} 11:20:00`), false)
  })

  it("sin sesión o parámetros inválidos se rechaza", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    const noSession = await listActiveGapJustificationsCore("nadie", "task-x", "member-x", "2026-09-08", "2026-09-08")
    assert.equal(noSession.ok, false)

    const badDate = await listActiveGapJustificationsCore("user-sup", "task-x", "member-x", "ayer", "2026-09-08")
    assert.equal(badDate.ok, false)

    const empty = await listActiveGapJustificationsCore("user-sup", "", "member-x", "2026-09-08", "2026-09-08")
    assert.equal(empty.ok, false)
  })
})
