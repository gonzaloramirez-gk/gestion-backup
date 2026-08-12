/**
 * Backfill de personas — migration 027 data pass (lib/db/backfill-people.ts).
 * Task 1.8: cross-celula share → 1 person both linked; same-celula homonyms
 * → both NULL + logged; idempotent re-run; unnormalizable skipped;
 * reclusterCelula self-heals on member insert.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { backfillPeople } from "@/lib/db/backfill-people"
import { insertMember, updateMember } from "@/lib/db/repos/members"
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

async function seedMember(userId: string, name: string): Promise<string> {
  const id = `member-${Math.random().toString(36).slice(2, 10)}`
  await db.execute({
    sql: `INSERT INTO members (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at)
          VALUES (?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')`,
    args: [id, userId, name],
  })
  return id
}

async function personIdOfMember(memberId: string): Promise<string | null> {
  const result = await db.execute({ sql: "SELECT person_id FROM members WHERE id = ?", args: [memberId] })
  return (result.rows[0] as unknown as { person_id: string | null }).person_id
}

async function countPeople(): Promise<number> {
  const result = await db.execute("SELECT COUNT(*) AS n FROM people")
  return Number((result.rows[0] as unknown as { n: number }).n)
}

describe("backfillPeople", () => {
  it("shares ONE person across celulas (cross-celula rotation)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedUser("user-shipping", "shipping", "Shipping")
    const m6Member = await seedMember("user-m6", "Juan Perez")
    const shippingMember = await seedMember("user-shipping", "Juan Pérez")

    const result = await backfillPeople(db)

    assert.equal(result.linked, 2)
    assert.equal(result.duplicates, 0)
    assert.equal(await countPeople(), 1)
    assert.equal(await personIdOfMember(m6Member), "juan.perez")
    assert.equal(await personIdOfMember(shippingMember), "juan.perez")
  })

  it("keeps same-celula homonyms NULL and logs them", async () => {
    await seedUser("user-m6", "m6", "M6")
    const memberA = await seedMember("user-m6", "Juan Pérez")
    const memberB = await seedMember("user-m6", "juan perez")

    const result = await backfillPeople(db)

    assert.equal(result.linked, 0)
    assert.equal(result.duplicates, 1)
    // No person row is created for an ambiguous cluster.
    assert.equal(await countPeople(), 0)
    assert.equal(await personIdOfMember(memberA), null)
    assert.equal(await personIdOfMember(memberB), null)
  })

  it("is idempotent (second run skips once people exist)", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await seedMember("user-m6", "Juan Perez")

    const first = await backfillPeople(db)
    const second = await backfillPeople(db)

    assert.equal(first.linked, 1)
    assert.equal(second.skippedRun, true)
    assert.equal(second.linked, 0)
    assert.equal(await countPeople(), 1)
    assert.equal(await personIdOfMember(member), "juan.perez")
  })

  it("skips members whose name does not normalize", async () => {
    await seedUser("user-m6", "m6", "M6")
    const weird = await seedMember("user-m6", "@")
    const normal = await seedMember("user-m6", "Juan Perez")

    const result = await backfillPeople(db)

    assert.equal(result.skipped, 1)
    assert.equal(result.linked, 1)
    assert.equal(await personIdOfMember(weird), null)
    assert.equal(await personIdOfMember(normal), "juan.perez")
  })

  it("links members added AFTER the boot backfill (manual invocation)", async () => {
    // Boot already ran the backfill on an empty table (no-op, no people).
    await seedUser("user-m6", "m6", "M6")
    const member = await seedMember("user-m6", "Juan Perez")
    await backfillPeople(db)

    assert.equal(await personIdOfMember(member), "juan.perez")
  })
})

describe("reclusterCelula (member insert/update)", () => {
  it("links a new member to its person on insert", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", {
      name: "Juan Perez",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    assert.equal(member.personId, "juan.perez")
  })

  it("NULLs both homonyms when a second same-name member joins the celula", async () => {
    await seedUser("user-m6", "m6", "M6")
    const first = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.equal(first.personId, "juan.perez")

    const second = await insertMember("user-m6", { name: "Juan Pérez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-02" })
    assert.equal(second.personId, null)

    // The first member lost its link too: ambiguity in the celula → NULL.
    const reloaded = await db.execute({ sql: "SELECT person_id FROM members WHERE id = ?", args: [first.id] })
    assert.equal((reloaded.rows[0] as unknown as { person_id: string | null }).person_id, null)
  })

  it("self-heals after a homonym leaves the celula (update re-links)", async () => {
    await seedUser("user-m6", "m6", "M6")
    const first = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const second = await insertMember("user-m6", { name: "Juan Pérez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-02" })
    assert.equal(second.personId, null)

    // Homonym leaves the celula; the next member update re-clusters and the
    // survivor gets its person link back.
    await db.execute({ sql: "DELETE FROM members WHERE id = ?", args: [second.id] })
    const updated = await updateMember("user-m6", first.id, {
      name: "Juan Perez",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    assert.equal(updated?.personId, "juan.perez")
  })
})

