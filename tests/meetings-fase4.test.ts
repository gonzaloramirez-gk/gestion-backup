/**
 * Fase 4 google-calendar-meetings — notificaciones de reuniones.
 *
 * 100% offline (deps inyectados). Cubre: "en reunión ahora" notifica las
 * reuniones activas con dedupe por uniqueKey (segunda llamada no re-notifica),
 * reunión futura no notifica, y "nueva reunión" se dispara en el refresh.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { detectMeetingsNow, refreshMeetingsForPerson } from "@/lib/services/google-meetings"
import { replaceMeetingsForDay } from "@/lib/db/repos/meetings"
import { setGoogleRefreshToken } from "@/lib/db/repos/people"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  process.env.MEETINGS_ENC_KEY = "test-meetings-key-1234567890"
})

async function seedPerson(canonical: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [canonical, canonical, "Nombre Test", new Date().toISOString(), `${canonical}@grupokelsoft.com`],
  })
}

async function countByType(type: string): Promise<number> {
  const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications WHERE type = ?", args: [type] })
  return Number((rows.rows[0] as unknown as { n: number }).n)
}

describe("detectMeetingsNow — 'en reunión en este momento'", () => {
  it("notifica las reuniones activas (fallback org-wide) y dedupe por evento", async () => {
    await seedPerson("juan.perez")
    const now = new Date("2026-08-20T15:00:00.000Z") // 12:00 ART
    await replaceMeetingsForDay("juan.perez", "2026-08-20", [
      {
        googleEventId: "ev-1",
        title: "Daily",
        start: new Date(now.getTime() - 10 * 60 * 1000).toISOString(),
        end: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
        status: "confirmed",
      },
    ])

    const first = await detectMeetingsNow(now)
    // 1 reunión notificada → devuelve 1; materializa 2 filas (role supervisor + role pm).
    assert.equal(first, 1)
    assert.equal(await countByType("meeting-now"), 2)

    // Segundo tick (misma reunión activa): el uniqueKey es idempotente →
    // NO se duplican filas (el retorno cuenta intentos, no inserciones).
    await detectMeetingsNow(now)
    assert.equal(await countByType("meeting-now"), 2)
  })

  it("reunión futura (más de 5 min) → no notifica", async () => {
    await seedPerson("juan.perez")
    const now = new Date("2026-08-20T15:00:00.000Z")
    await replaceMeetingsForDay("juan.perez", "2026-08-20", [
      {
        googleEventId: "ev-1",
        title: "Más tarde",
        start: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
        end: new Date(now.getTime() + 90 * 60 * 1000).toISOString(),
        status: "confirmed",
      },
    ])

    const notified = await detectMeetingsNow(now)
    assert.equal(notified, 0)
    assert.equal(await countByType("meeting-now"), 0)
  })
})

describe("meeting:new — 'tiene una reunión programada'", () => {
  it("el refresh notifica las reuniones nuevas", async () => {
    await seedPerson("juan.perez")
    await setGoogleRefreshToken("juan.perez", "rt-valid")

    await refreshMeetingsForPerson("juan.perez", {
      getCalendarAccessToken: async () => "access-token",
      listDayEvents: async () => [
        { id: "ev-1", title: "Sync semanal", start: "2026-08-20T14:00:00.000Z", end: "2026-08-20T15:00:00.000Z", status: "confirmed" },
      ],
    })

    assert.equal(await countByType("meeting-new"), 2) // role supervisor + role pm
    const rows = await db.execute({ sql: "SELECT metadata FROM notifications WHERE type = 'meeting-new' LIMIT 1" })
    const metadata = JSON.parse((rows.rows[0] as unknown as { metadata: string }).metadata) as {
      memberName: string
      title: string
    }
    assert.equal(metadata.memberName, "Nombre Test")
    assert.equal(metadata.title, "Sync semanal")
  })

  it("un segundo refresh con las mismas reuniones no re-notifica", async () => {
    await seedPerson("juan.perez")
    await setGoogleRefreshToken("juan.perez", "rt-valid")
    const deps = {
      getCalendarAccessToken: async () => "access-token",
      listDayEvents: async () => [
        { id: "ev-1", title: "Sync", start: "2026-08-20T14:00:00.000Z", end: "2026-08-20T15:00:00.000Z", status: "confirmed" },
      ],
    }

    await refreshMeetingsForPerson("juan.perez", deps)
    await refreshMeetingsForPerson("juan.perez", deps)
    assert.equal(await countByType("meeting-new"), 2)
  })
})
