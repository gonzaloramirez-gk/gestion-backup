/**
 * Notificaciones de bache — 2026-10-30.
 *
 * - S2: el gate de Slack baja a 15 min (900 s) para baches cerrados.
 * - S3/S4: alerta de bache ACUMULADO a los 40 min, calculada con el MISMO
 *   `loadBachesOverview` de `/members/baches?desde=hoy&hasta=hoy` (todas las
 *   iniciativas): el número que dispara es el `netSeconds` que ve el supervisor.
 * - S5: idempotente por persona/día.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  ACCUMULATED_BACHE_MIN_SECONDS,
  SLACK_BACHE_MIN_SECONDS,
  buildAccumulatedBacheMessage,
} from "@/lib/domain/baches"
import { todayISO } from "@/lib/domain/date"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { loadBachesOverview } from "@/lib/services/baches-overview"
import {
  accumulatedBacheBreakdown,
  detectAccumulatedBache,
} from "@/lib/services/bache-accumulated"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

describe("S2 — umbrales", () => {
  it("Slack por bache cerrado arranca a los 15 min y el acumulado a los 40", () => {
    assert.equal(SLACK_BACHE_MIN_SECONDS, 15 * 60)
    assert.equal(ACCUMULATED_BACHE_MIN_SECONDS, 40 * 60)
  })

  it("copy del acumulado: total + desglose mayor primero", () => {
    assert.equal(
      buildAccumulatedBacheMessage("Juan Perez", 45 * 60, [
        { initiative: "Precios", seconds: 30 * 60 },
        { initiative: "Tag", seconds: 15 * 60 },
      ]),
      "Juan Perez acumuló 45 minutos de bache hoy (Precios 30 min · Tag 15 min)",
    )
  })
})

describe("S3/S4 — desglose por iniciativa", () => {
  it("usa person.tasks (misma agrupación del overview), descarta ceros y ordena", () => {
    const breakdown = accumulatedBacheBreakdown({
      tasks: [
        { taskTitle: "Tag", netSeconds: 600 },
        { taskTitle: "Precios", netSeconds: 1800 },
        { taskTitle: "Sin bache", netSeconds: 0 },
      ] as never,
    })
    assert.deepEqual(breakdown, [
      { initiative: "Precios", seconds: 1800 },
      { initiative: "Tag", seconds: 600 },
    ])
  })
})

describe("S3/S5 — detector sobre el overview de hoy", () => {
  const TODAY = todayISO()
  const at = (hourUtc: number, minuteUtc = 0): string =>
    `${TODAY}T${String(hourUtc).padStart(2, "0")}:${String(minuteUtc).padStart(2, "0")}:00.000Z`

  async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, 'hash', 'supervisor', ?, ?)",
      args: [id, username, celula, new Date().toISOString()],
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

  let nextEventId = 1
  async function deliver(submittedAt: string, schemaId = "s1", username = "juan.munoz"): Promise<void> {
    await upsertDelivery({
      eventId: nextEventId++,
      schemaId,
      taskId: `t-${nextEventId}`,
      rpcUsername: username,
      rpcFullName: "Juan Muñoz",
      submittedAt,
      durationSeconds: 60,
    })
  }
  async function seedCelula(): Promise<void> {
    nextEventId = 1
    await seedUser("sup-a", "sup.a@grupokelsoft.com", "Celula A")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedMember("m-juan", "sup-a", "Juan Muñoz", "juan.munoz")
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
  }
  async function notifications(): Promise<Array<Record<string, unknown>>> {
    const result = await db.execute("SELECT * FROM notifications ORDER BY created_at ASC")
    return result.rows as unknown as Array<Record<string, unknown>>
  }

  it("59 min acumulados → in-app al supervisor + PM, mismo número que el overview, y no re-notifica", async () => {
    await seedCelula()
    await deliver(at(12))
    await deliver(at(13))

    // La fuente: lo que muestra /members/baches para hoy (todas las iniciativas).
    const groups = await loadBachesOverview(TODAY, TODAY, null)
    const person = groups.flatMap((group) => group.persons).find((entry) => entry.key === "juan.munoz")
    assert.ok(person, "la persona aparece en el overview de hoy")
    assert.equal(person.netSeconds, 59 * 60)

    assert.equal(await detectAccumulatedBache(TODAY), 1)
    const rows = await notifications()
    assert.equal(rows.length, 2, "supervisor + PM")
    assert.equal(rows[0]!.type, "bache-accumulated")
    assert.equal(rows[0]!.recipient_user_id, "sup-a")
    assert.equal(rows[1]!.recipient_role, "pm")
    const meta = JSON.parse(String(rows[0]!.metadata)) as {
      seconds: number
      byInitiative: Array<{ initiative: string; seconds: number }>
      memberName: string
    }
    assert.equal(meta.seconds, person.netSeconds, "el disparador es el número del overview")
    assert.equal(meta.memberName, "Juan Muñoz")
    assert.deepEqual(meta.byInitiative, [{ initiative: "Init 1", seconds: 59 * 60 }])
    assert.match(String(rows[0]!.unique_key), /^bache-acc:juan\.munoz:\d{4}-\d{2}-\d{2}:user:sup-a$/)

    assert.equal(await detectAccumulatedBache(TODAY), 0, "idempotente por persona/día")
    assert.equal((await notifications()).length, 2)
  })

  it("20 min acumulados → no alerta (borde inferior)", async () => {
    await seedCelula()
    await deliver(at(12))
    await deliver(at(12, 21))

    assert.equal(await detectAccumulatedBache(TODAY), 0)
    assert.equal((await notifications()).length, 0)
  })

  it("una fecha que no es hoy no alerta", async () => {
    await seedCelula()
    await deliver(at(12))
    await deliver(at(13))

    assert.equal(await detectAccumulatedBache("2020-01-05"), 0)
    assert.equal((await notifications()).length, 0)
  })
})
