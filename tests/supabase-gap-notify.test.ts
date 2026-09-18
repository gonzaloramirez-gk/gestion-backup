/**
 * Detector de baches largos de Supabase — espejo worker-side de
 * detectSheetGaps (tests/task-sheets-detectors.test.ts).
 *
 * Cubre: flag de bache descubierto ≥ 15 min (mismo umbral fijo de sheets),
 * routing al supervisor de la célula + PM con watermark `supa-gap:…`
 * idempotente, e ignorados (coveredBySwitch / micro / sub-umbral /
 * fechas que no son hoy). Patrón tests/seguimiento-celula.test.ts
 * (node:test + temp-file libsql por test vía tests/helpers/db.ts).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { detectSupabaseLongGaps } from "@/lib/services/seguimiento"
import { todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedPerson(canonical: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [canonical, canonical, displayName, new Date().toISOString(), email],
  })
}

async function seedMember(id: string, userId: string, name: string, personId: string): Promise<void> {
  const now = new Date().toISOString()
  await db.execute({
    sql: `INSERT INTO members
          (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
          VALUES (?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?, ?)`,
    args: [id, userId, name, now, now, personId],
  })
}

const TODAY = todayISO()
/** 12:00Z = 09:00 ART del día (fuera de la gracia de almuerzo 12:55–14:05 ART). */
const at = (hourUtc: number, minuteUtc = 0): string =>
  `${TODAY}T${String(hourUtc).padStart(2, "0")}:${String(minuteUtc).padStart(2, "0")}:00.000Z`

async function seedCelulaA(): Promise<void> {
  await seedUser("sup-a", "sup.a@grupokelsoft.com", "Celula A")
  await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
  await seedMember("m-juan", "sup-a", "Juan Muñoz", "juan.munoz")
  await upsertInitiative({ schemaId: "s1", name: "Init 1" })
}

let nextEventId = 1
async function deliver(
  schemaId: string,
  submittedAt: string,
  username = "juan.munoz",
  fullName: string | null = "Juan Muñoz",
): Promise<void> {
  await upsertDelivery({
    eventId: nextEventId++,
    schemaId,
    taskId: `t-${nextEventId}`,
    rpcUsername: username,
    rpcFullName: fullName,
    submittedAt,
    durationSeconds: 60,
  })
}

type NotificationRow = {
  recipient_user_id: string | null
  recipient_role: string | null
  type: string
  severity: string
  metadata: string
  unique_key: string
}

async function listNotifications(): Promise<NotificationRow[]> {
  const result = await db.execute({ sql: "SELECT * FROM notifications ORDER BY created_at ASC" })
  return result.rows as unknown as NotificationRow[]
}

describe("detectSupabaseLongGaps — espejo de sheets sobre timelines", () => {
  beforeEach(() => {
    nextEventId = 1
  })

  it("bache descubierto de 59 min (≥900s) → notifica al supervisor + PM con payload de gap", async () => {
    await seedCelulaA()
    await deliver("s1", at(12))
    await deliver("s1", at(13))

    const notified = await detectSupabaseLongGaps(TODAY)

    assert.equal(notified, 1)
    const rows = await listNotifications()
    assert.equal(rows.length, 2)
    assert.equal(rows[0].recipient_user_id, "sup-a")
    assert.equal(rows[1].recipient_role, "pm")
    assert.ok(rows.every((r) => r.type === "gap" && r.severity === "warning"))
    const metadata = JSON.parse(rows[0].metadata) as {
      taskTitle: string
      memberName: string
      celula: string | null
      seconds: number
      severity: string
      date: string
    }
    assert.equal(metadata.memberName, "Juan Muñoz")
    assert.equal(metadata.celula, "Celula A")
    assert.equal(metadata.seconds, 59 * 60)
    assert.equal(metadata.severity, "descanso-largo")
    assert.equal(metadata.date, TODAY)
    assert.equal(metadata.taskTitle, "Init 1")
    assert.ok(rows[0].unique_key.startsWith(`supa-gap:Celula A:m-juan:${TODAY}:`))
  })

  it("watermark estable: una segunda corrida (mismas entregas) no re-notifica", async () => {
    await seedCelulaA()
    await deliver("s1", at(12))
    await deliver("s1", at(13))

    assert.equal(await detectSupabaseLongGaps(TODAY), 1)
    // El contador cuenta baches recién avisados: la re-corrida idempotente
    // devuelve 0 (no solo evita filas duplicadas).
    assert.equal(await detectSupabaseLongGaps(TODAY), 0)
    assert.equal((await listNotifications()).length, 2)
  })

  it("bache explicado por cambio de iniciativa (coveredBySwitch) → no notifica", async () => {
    await seedCelulaA()
    await upsertInitiative({ schemaId: "s2", name: "Init 2" })
    await deliver("s1", at(12))
    await deliver("s2", at(13))

    assert.equal(await detectSupabaseLongGaps(TODAY), 0)
    assert.equal((await listNotifications()).length, 0)
  })

  it("micro-bache (3 min, ruido) → no notifica", async () => {
    await seedCelulaA()
    await deliver("s1", at(12))
    await deliver("s1", at(12, 4))

    assert.equal(await detectSupabaseLongGaps(TODAY), 0)
    assert.equal((await listNotifications()).length, 0)
  })

  it("descanso bajo el umbral (9 min < 900s, con hasRealGap) → no notifica", async () => {
    await seedCelulaA()
    await deliver("s1", at(12))
    await deliver("s1", at(12, 10))

    assert.equal(await detectSupabaseLongGaps(TODAY), 0)
    assert.equal((await listNotifications()).length, 0)
  })

  it("descanso sobre el umbral (19 min ≥ 900s) → notifica (el corte es por segundos, no por nombre de severidad)", async () => {
    await seedCelulaA()
    await deliver("s1", at(12))
    await deliver("s1", at(12, 20))

    assert.equal(await detectSupabaseLongGaps(TODAY), 1)
    const rows = await listNotifications()
    assert.equal(rows.length, 2)
    const metadata = JSON.parse(rows[0].metadata) as { seconds: number; severity: string }
    assert.equal(metadata.seconds, 19 * 60)
    assert.equal(metadata.severity, "descanso")
  })

  it("tarea dejada abierta de un día para el otro (span cruza medianoche) → no es bache ni notifica", async () => {
    await seedCelulaA()
    // 12:24Z = 09:24 ART con 16 h 18 min de duración ⇒ inicio ayer 17:06 ART.
    // Antes del guard de `toInterval`, ese span se contaba como self-bache de
    // ~16 h y el detector notificaba (y el DM de Slack decía "entre tareas").
    await upsertDelivery({
      eventId: nextEventId++,
      schemaId: "s1",
      taskId: "t-overnight",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: at(12, 24),
      durationSeconds: 16 * 3600 + 18 * 60,
    })

    assert.equal(await detectSupabaseLongGaps(TODAY), 0)
    assert.equal((await listNotifications()).length, 0)
  })

  it("solo HOY: baches de otra fecha no notifican y otra fecha no corre", async () => {
    await seedCelulaA()
    // Par con bache largo pero en 2020: el detector de hoy no lo ve…
    await upsertDelivery({
      eventId: 91,
      schemaId: "s1",
      taskId: "t-old-1",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: "2020-01-05T12:00:00.000Z",
      durationSeconds: 60,
    })
    await upsertDelivery({
      eventId: 92,
      schemaId: "s1",
      taskId: "t-old-2",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: "2020-01-05T13:00:00.000Z",
      durationSeconds: 60,
    })

    assert.equal(await detectSupabaseLongGaps(TODAY), 0)
    assert.equal(await detectSupabaseLongGaps("2020-01-05"), 0)
    assert.equal((await listNotifications()).length, 0)
  })
})
