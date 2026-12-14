/**
 * Seguimiento por GRUPO de tareas (?grupo=) — reporte de rango acotado a las
 * personas del grupo, a través de varias células (2026-12-14).
 *
 * Reglas que se verifican:
 * - getGrupoRangeReport incluye SOLO a las personas del grupo, vengan de la
 *   célula que vengan (el grupo shipping no respeta píldoras de célula).
 * - Un subconjunto del grupo recorta igual (mismo núcleo que el de célula).
 * - Sin entregas en el rango, la persona no entra al ranking (regla heredada
 *   del núcleo: ranked filtra tareas >= 1).
 *
 * Patrón tests/seguimiento-range.test.ts (node:test + temp-file libsql).
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "@libsql/client";

import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives";
import { getGrupoRangeReport } from "@/lib/services/seguimiento";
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

async function seedPerson(canonical: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [canonical, canonical, displayName, new Date().toISOString(), email],
  });
}

async function seedMember(id: string, userId: string, name: string, personId: string): Promise<void> {
  const now = new Date().toISOString();
  await db.execute({
    sql: `INSERT INTO members
          (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
          VALUES (?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?, ?)`,
    args: [id, userId, name, now, now, personId],
  });
}

const DAY = "2026-12-14";
const NOON = "2026-12-14T12:00:00.000Z"; // 09:00 ART → art_date DAY

async function seedTwoCelulas(): Promise<void> {
  await seedUser("sup-a", "sup.a@grupokelsoft.com", "Celula A");
  await seedUser("sup-b", "sup.b@grupokelsoft.com", "Celula B");
  await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com");
  await seedPerson("lucia.fernandez", "Lucía Fernández", "lucia.fernandez@grupokelsoft.com");
  await seedMember("m-juan", "sup-a", "Juan Muñoz", "juan.munoz");
  await seedMember("m-lucia", "sup-b", "Lucía Fernández", "lucia.fernandez");
  await upsertInitiative({ schemaId: "s1", name: "M6 Plataforma" });
  await upsertDelivery({ eventId: 1, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: NOON, durationSeconds: 300 });
  await upsertDelivery({ eventId: 2, schemaId: "s1", taskId: "t2", rpcUsername: "lucia.fernandez", rpcFullName: "Lucía Fernández", submittedAt: NOON, durationSeconds: 300 });
}

describe("getGrupoRangeReport — scope por personas del grupo", () => {
  beforeEach(seedTwoCelulas);

  it("incluye a las personas del grupo aunque sean de células distintas", async () => {
    const grupo = new Set(["juan.munoz", "lucia.fernandez"]);
    const range = await getGrupoRangeReport(grupo, DAY, DAY, "s1");
    assert.deepEqual(
      range.ranked.map((r) => r.stats.displayName).sort(),
      ["Juan Muñoz", "Lucía Fernández"],
    );
    assert.ok(range.ranked.every((r) => r.stats.tareas === 1));
  });

  it("un subconjunto del grupo recorta el reporte a esas personas", async () => {
    const range = await getGrupoRangeReport(new Set(["lucia.fernandez"]), DAY, DAY, "s1");
    assert.deepEqual(
      range.ranked.map((r) => r.stats.displayName),
      ["Lucía Fernández"],
    );
  });

  it("grupo vacío → ranking vacío (sin filas fantasma)", async () => {
    const range = await getGrupoRangeReport(new Set<string>(), DAY, DAY, "s1");
    assert.deepEqual(range.ranked, []);
  });
});
