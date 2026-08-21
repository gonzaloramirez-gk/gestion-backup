/**
 * Fase 2 google-calendar-meetings — refresh de reuniones + persistencia.
 *
 * 100% offline: se inyectan listDayEvents/getCalendarAccessToken falsos
 * (seam de deps) para no tocar Google. Cubre: replaceMeetingsForDay
 * transaccional (nuevas / borrado de las que ya no vienen), refreshMeetingsForPerson
 * persiste y devuelve nuevas, token revocado → limpia + status revoked, y
 * persona sin calendario → no-op.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { refreshMeetingsForPerson, type RefreshResult } from "@/lib/services/google-meetings"
import { isoToDaySeconds } from "@/lib/services/task-sheets"
import { listMeetingsByPersonsInRange, listMeetingsByPersonAndDay, replaceMeetingsForDay, type MeetingInput } from "@/lib/db/repos/meetings"
import { getGoogleRefreshToken, setGoogleRefreshToken } from "@/lib/db/repos/people"
import { RevokedTokenError } from "@/lib/services/calendar"
import { todayISO } from "@/lib/domain/date"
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
    args: [canonical, canonical, "Nombre", new Date().toISOString(), `${canonical}@grupokelsoft.com`],
  })
}

const EVENT_INPUT = (googleEventId: string, title: string, start: string, end: string): MeetingInput => ({
  googleEventId,
  title,
  start,
  end,
  status: "confirmed",
})

const CALENDAR_EVENT = (id: string, title: string, start: string, end: string) => ({
  id,
  title,
  start,
  end,
  status: "confirmed",
})

describe("replaceMeetingsForDay — persistencia transaccional", () => {
  it("reemplaza las reuniones del día y devuelve las nuevas", async () => {
    await seedPerson("juan.perez")
    const first = await replaceMeetingsForDay("juan.perez", "2026-08-20", [
      EVENT_INPUT("ev-1", "Sync", "2026-08-20T14:00:00-03:00", "2026-08-20T15:00:00-03:00"),
    ])
    assert.deepEqual(first.newEventIds, ["ev-1"])

    // Segundo refresh: ev-2 es nueva, ev-1 ya estaba.
    const second = await replaceMeetingsForDay("juan.perez", "2026-08-20", [
      EVENT_INPUT("ev-1", "Sync", "2026-08-20T14:00:00-03:00", "2026-08-20T15:00:00-03:00"),
      EVENT_INPUT("ev-2", "Reunión", "2026-08-20T16:00:00-03:00", "2026-08-20T17:00:00-03:00"),
    ])
    assert.deepEqual(second.newEventIds, ["ev-2"])

    const meetings = await listMeetingsByPersonAndDay("juan.perez", "2026-08-20")
    assert.equal(meetings.length, 2)
  })

  it("borra las reuniones del día que ya no vienen (canceladas)", async () => {
    await seedPerson("juan.perez")
    await replaceMeetingsForDay("juan.perez", "2026-08-20", [
      EVENT_INPUT("ev-1", "Sync", "2026-08-20T14:00:00-03:00", "2026-08-20T15:00:00-03:00"),
      EVENT_INPUT("ev-2", "Reunión", "2026-08-20T16:00:00-03:00", "2026-08-20T17:00:00-03:00"),
    ])
    // ev-2 se canceló → el próximo refresh solo trae ev-1.
    await replaceMeetingsForDay("juan.perez", "2026-08-20", [
      EVENT_INPUT("ev-1", "Sync", "2026-08-20T14:00:00-03:00", "2026-08-20T15:00:00-03:00"),
    ])
    const meetings = await listMeetingsByPersonAndDay("juan.perez", "2026-08-20")
    assert.deepEqual(
      meetings.map((m) => m.googleEventId),
      ["ev-1"],
    )
  })
})

describe("refreshMeetingsForPerson — orquestación", () => {
  it("persiste los eventos y devuelve las nuevas (listDayEvents inyectado)", async () => {
    await seedPerson("juan.perez")
    await setGoogleRefreshToken("juan.perez", "rt-valid")

    const result = await refreshMeetingsForPerson("juan.perez", {
      getCalendarAccessToken: async () => "access-token",
      listDayEvents: async () => [
        CALENDAR_EVENT("ev-1", "Daily", "2026-08-20T14:00:00-03:00", "2026-08-20T14:30:00-03:00"),
      ],
    })

    assert.equal(result.status, "linked")
    assert.equal(result.meetings, 1)
    assert.deepEqual(result.newEventIds, ["ev-1"])

    const stored = await listMeetingsByPersonAndDay("juan.perez", todayISO())
    assert.equal(stored.length, 1)
    assert.equal(stored[0].title, "Daily")
  })

  it("persona sin calendario vinculado → no-op", async () => {
    await seedPerson("juan.perez")
    const result = await refreshMeetingsForPerson("juan.perez", {
      getCalendarAccessToken: async () => "access-token",
      listDayEvents: async () => [CALENDAR_EVENT("ev-1", "Daily", "2026-08-20T14:00:00-03:00", "2026-08-20T14:30:00-03:00")],
    })
    assert.equal(result.status, "none")
  })

  it("token revocado → limpia la vinculación y devuelve revoked", async () => {
    await seedPerson("juan.perez")
    await setGoogleRefreshToken("juan.perez", "rt-bad")

    let result: RefreshResult
    try {
      result = await refreshMeetingsForPerson("juan.perez", {
        getCalendarAccessToken: async () => {
          throw new RevokedTokenError()
        },
        listDayEvents: async () => [],
      })
    } catch (error) {
      // Si algo no salió como esperado, el test debe fallar con detalle.
      result = { status: "error", meetings: 0, newEventIds: [] }
      throw error
    }

    assert.equal(result.status, "revoked")
    assert.equal(await getGoogleRefreshToken("juan.perez"), null)
  })
})

describe("isoToDaySeconds — conversión UTC → ART (bug de timezone)", () => {
  it("una reunión de 14:15 ART (guardada como 17:15Z) mapea al segmento ART 14:15", () => {
    // 14:15 ART = 17:15 UTC → segundos del día ART = 14*3600 + 15*60.
    assert.equal(isoToDaySeconds("2026-08-21T17:15:00.000Z"), 14 * 3600 + 15 * 60)
  })

  it("una reunión de 00:30 ART (guardada como 03:30Z) mapea al segmento ART 00:30", () => {
    assert.equal(isoToDaySeconds("2026-08-21T03:30:00.000Z"), 0 * 3600 + 30 * 60)
  })

  it("una reunión de 23:00 ART (guardada como 02:00Z del día siguiente) mapea al segmento ART 23:00", () => {
    // 23:00 ART = 02:00Z del día siguiente (ART=UTC-3).
    assert.equal(isoToDaySeconds("2026-08-22T02:00:00.000Z"), 23 * 3600)
  })
})

describe("listMeetingsByPersonsInRange — calendario admin", () => {
  it("trae reuniones de varias personas dentro del rango de fechas", async () => {
    await seedPerson("juan.perez")
    await seedPerson("maria.gomez")
    await replaceMeetingsForDay("juan.perez", "2026-08-20", [
      EVENT_INPUT("ev-1", "Daily", "2026-08-20T14:00:00-03:00", "2026-08-20T15:00:00-03:00"),
    ])
    await replaceMeetingsForDay("maria.gomez", "2026-08-21", [
      EVENT_INPUT("ev-2", "Review", "2026-08-21T16:00:00-03:00", "2026-08-21T17:00:00-03:00"),
    ])

    const inRange = await listMeetingsByPersonsInRange(["juan.perez", "maria.gomez"], "2026-08-01", "2026-08-31")
    assert.equal(inRange.length, 2)

    const outOfRange = await listMeetingsByPersonsInRange(["juan.perez", "maria.gomez"], "2026-09-01", "2026-09-30")
    assert.equal(outOfRange.length, 0)
  })
})
