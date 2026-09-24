/**
 * Agregado persistido del exceso de PLATAFORMA (082, rework-baches F6.5):
 * `recomputeDeliveryDaily` mantiene los buckets en la MISMA carga de filas
 * crudas que `initiative_daily_gap_stats`, con `scope_key = person:<id>` y
 * `task_id = supabase:<schema>`.
 *
 * Cubre: la persistencia con el ancla de persona, la idempotencia al re-sync
 * (no duplica) y el reemplazo por fecha (un día sin exceso borra su bucket).
 *
 * Harness: BD temporal (mismo patrón que tests/initiative-metrics.test.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { listGapExcessBucketsByRange } from "@/lib/db/repos/gap-excess-buckets"
import { recomputeDeliveryDaily, upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertMember } from "@/lib/db/repos/members"
import { resetDb, testDb } from "./helpers/db"

const DATE = "2026-08-25"
const PERSON = "juan.munoz"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number): string {
  return new Date(Date.UTC(2026, 7, 25, hour + 3, minute)).toISOString()
}

async function seedSupervisorAndPerson(): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: ["u-alfa", "alfa", "hash", "Alfa", new Date().toISOString()],
  })
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [PERSON, PERSON, "Juan Muñoz", new Date().toISOString(), `${PERSON}@grupokelsoft.com`],
  })
  await insertMember("u-alfa", {
    name: "Juan Muñoz",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
}

/** 11 entregas de 1 min cada 10 min desde 09:15 → 10 huecos de 9 min (bucket 60, tope). */
async function seedCanonical(eventBase: number): Promise<void> {
  await upsertInitiative({ schemaId: "s1", name: "Init s1" })
  for (let index = 0; index < 11; index++) {
    const endMin = 9 * 60 + 15 + index * 10 + 1
    await upsertDelivery({
      eventId: eventBase + index,
      schemaId: "s1",
      taskId: `t-${index}`,
      rpcUsername: PERSON,
      rpcFullName: null,
      submittedAt: artIso(Math.floor(endMin / 60), endMin % 60),
      durationSeconds: 60,
    })
  }
}

describe("agregado persistido — buckets de exceso de plataforma (082, F6.5)", () => {
  it("persiste el bucket con scope `person:<id>` y es idempotente al re-sync", async () => {
    await seedSupervisorAndPerson()
    await seedCanonical(600)

    const first = await listGapExcessBucketsByRange(DATE, DATE, ["supabase:s1"])
    assert.equal(first.length, 1)
    assert.equal(first[0].scopeKey, "person:juan.munoz")
    assert.equal(first[0].taskId, "supabase:s1")
    assert.equal(first[0].period, "morning")
    assert.equal(first[0].excessSeconds, 3600)

    // Re-sync sin datos nuevos: misma fila (valores), sin duplicar (idempotente).
    await recomputeDeliveryDaily("s1", [DATE])
    const second = await listGapExcessBucketsByRange(DATE, DATE, ["supabase:s1"])
    assert.equal(second.length, 1, "no duplica filas")
    assert.equal(second[0].scopeKey, first[0].scopeKey)
    assert.equal(second[0].period, first[0].period)
    assert.equal(second[0].excessSeconds, 3600)
  })

  it("un día re-sincronizado sin exceso borra su bucket viejo", async () => {
    await seedSupervisorAndPerson()
    await seedCanonical(700)
    assert.equal((await listGapExcessBucketsByRange(DATE, DATE, ["supabase:s1"])).length, 1)

    // Dejar una sola entrega (sin huecos) y re-sincronizar la fecha.
    await db.execute("DELETE FROM initiative_deliveries WHERE schema_id = 's1' AND event_id > 700")
    await recomputeDeliveryDaily("s1", [DATE])
    assert.deepEqual(await listGapExcessBucketsByRange(DATE, DATE, ["supabase:s1"]), [])
  })

  it("sin match de persona no persiste bucket (el overview lo calcula en vivo igual)", async () => {
    await seedSupervisorAndPerson()
    await upsertInitiative({ schemaId: "s1", name: "Init s1" })
    for (let index = 0; index < 11; index++) {
      const endMin = 9 * 60 + 15 + index * 10 + 1
      await upsertDelivery({
        eventId: 800 + index,
        schemaId: "s1",
        taskId: `t-${index}`,
        rpcUsername: "desconocido.sin.match",
        rpcFullName: null,
        submittedAt: artIso(Math.floor(endMin / 60), endMin % 60),
        durationSeconds: 60,
      })
    }
    assert.deepEqual(await listGapExcessBucketsByRange(DATE, DATE, ["supabase:s1"]), [])
  })
})
