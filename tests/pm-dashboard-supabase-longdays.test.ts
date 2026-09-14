/**
 * Fix aliasing byPersonDay (2026-09-14) — regression.
 *
 * Bug: lib/services/pm-dashboard.ts guardaba en `byPersonDay` la REFERENCIA al
 * `personAgg` acumulativo y `longBacheDays` contaba valores globales por schema:
 * - mismo día/dos schemas con leaders distintos se contaminaban en el conteo,
 * - dos días <30' cada uno pero con acumulado >=30' contaban 2 largas.
 *
 * Fix: snapshot por día ({ seconds: gapsSeconds, days: 1 }) + conteo por persona
 * (clave personId|día). Dos schemas mismo día, leaders distintos.
 *
 * Offline: node:test contra BD libsql en archivo temp (tests/helpers/db).
 * Nunca toca data/tracker.db (prod).
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Client } from "@libsql/client";

import { getPmDashboard } from "@/lib/services/pm-dashboard";
import { resetDb, testDb } from "./helpers/db";

let db: Client;

beforeEach(async () => {
  await resetDb();
  db = await testDb();
});

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  });
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  });
}

async function seedMember(id: string, userId: string, personId: string, name: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
    args: [id, userId, personId, name],
  });
}

async function seedDelivery(
  schemaId: string,
  eventId: number,
  rpcUsername: string,
  rpcFullName: string,
  submittedAt: string,
  artDate: string,
  durationSeconds: number,
): Promise<void> {
  const now = new Date().toISOString();
  await db.execute({
    sql: "INSERT OR IGNORE INTO initiatives (schema_id, name, team_owner, bu, track, created_at, updated_at) VALUES (?, ?, NULL, NULL, NULL, ?, ?)",
    args: [schemaId, schemaId, now, now],
  });
  await db.execute({
    sql: `INSERT INTO initiative_deliveries
          (schema_id, event_id, task_id, rpc_user_id, rpc_username, rpc_full_name, task_type, submitted_at, art_date, duration_seconds, attempt_number, team_owner, bu, track, activity)
          VALUES (?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, 1, NULL, NULL, NULL, NULL)`,
    args: [schemaId, eventId, `task-${schemaId}-${eventId}`, rpcUsername, rpcFullName, submittedAt, artDate, durationSeconds],
  });
}

const DAY1 = "2026-08-12";
const DAY2 = "2026-08-13";

describe("pm-dashboard supabase longBacheDays — snapshot por día + conteo por persona", () => {
  it("dos schemas mismo día, leaders distintos: sin aliasing ni inflado por schema", async () => {
    await seedUser("user-m6", "m6", "M6");
    await seedPerson("juan.perez", "Juan Perez");
    await seedPerson("ana.gomez", "Ana Gomez");
    await seedPerson("lucia.fernandez", "Lucia Fernandez");
    await seedMember("member-juan", "user-m6", "juan.perez", "Juan Perez");
    await seedMember("member-ana", "user-m6", "ana.gomez", "Ana Gomez");
    await seedMember("member-lucia", "user-m6", "lucia.fernandez", "Lucia Fernandez");

    // s1 / Juan: 20' en DAY1 + 20' en DAY2 (ningún día largo, acumulado 40').
    // Tareas cortas (2') para no emitir self (>=10').
    await seedDelivery("s1", 1, "juan.perez", "Juan Perez", `${DAY1}T10:00:00.000Z`, DAY1, 120);
    await seedDelivery("s1", 2, "juan.perez", "Juan Perez", `${DAY1}T10:22:00.000Z`, DAY1, 120);
    await seedDelivery("s1", 3, "juan.perez", "Juan Perez", `${DAY2}T10:00:00.000Z`, DAY2, 120);
    await seedDelivery("s1", 4, "juan.perez", "Juan Perez", `${DAY2}T10:22:00.000Z`, DAY2, 120);
    // s1 / Ana: 40' en DAY1 (1 día largo).
    await seedDelivery("s1", 5, "ana.gomez", "Ana Gomez", `${DAY1}T10:00:00.000Z`, DAY1, 120);
    await seedDelivery("s1", 6, "ana.gomez", "Ana Gomez", `${DAY1}T10:42:00.000Z`, DAY1, 120);
    // s2 / Lucía: 10' en DAY1 (mismo día, otro schema, otro leader, no largo).
    await seedDelivery("s2", 7, "lucia.fernandez", "Lucia Fernandez", `${DAY1}T10:00:00.000Z`, DAY1, 120);
    await seedDelivery("s2", 8, "lucia.fernandez", "Lucia Fernandez", `${DAY1}T10:12:00.000Z`, DAY1, 120);

    const data = await getPmDashboard({ desde: DAY1, hasta: DAY2, celula: null });

    const s1 = data.gapInsights.find((g) => g.taskId === "supabase:s1");
    assert.ok(s1, "debe existir insight supabase:s1");
    const juan = s1.leaders.find((l) => l.personName === "Juan Perez");
    const ana = s1.leaders.find((l) => l.personName === "Ana Gomez");
    assert.ok(juan && ana, "s1 debe tener a Juan y Ana como leaders distintos");
    // Juan: 20+20=40' en 2 jornadas, ninguna larga.
    assert.equal(juan.minutes, 40);
    assert.equal(juan.bacheDays, 2);
    assert.equal(juan.longBacheDays, 0);
    // Ana: 40' en 1 jornada larga.
    assert.equal(ana.minutes, 40);
    assert.equal(ana.bacheDays, 1);
    assert.equal(ana.longBacheDays, 1);
    // Agregado por schema: 3 jornadas, 1 larga (sin inflado global).
    assert.equal(s1.bacheDays, 3);
    assert.equal(s1.longBacheDays, 1);

    const s2 = data.gapInsights.find((g) => g.taskId === "supabase:s2");
    assert.ok(s2, "debe existir insight supabase:s2 (mismo día, otro schema)");
    const lucia = s2.leaders.find((l) => l.personName === "Lucia Fernandez");
    assert.ok(lucia);
    assert.equal(lucia.minutes, 10);
    assert.equal(lucia.bacheDays, 1);
    assert.equal(lucia.longBacheDays, 0);
    assert.equal(s2.longBacheDays, 0);
  });
});
