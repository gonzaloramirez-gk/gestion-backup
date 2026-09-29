/**
 * PM Matcheadores — roster sort + person merge (pure) y loaders parciales
 * contra libsql temporal (spec pm-matcheadores, design pm-matcheadores).
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@libsql/client";

import { buildRoster, firstLoginsPerDay, groupRosterByCelula, memberIdsOfPerson, utcMinutesOfDay } from "@/lib/domain/pm-matcheadores";
import { getPersonById } from "@/lib/db/repos/people";
import { listMembersByPersonIds } from "@/lib/db/repos/members";
import { listLogsByPerson } from "@/lib/db/repos/login-logs";
import { listSanctionsUpTo } from "@/lib/db/repos/timeoff";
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

async function seedMember(id: string, userId: string, personId: string | null, name: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?)",
    args: [id, userId, personId, name, "2026-01-01", "2026-01-01"],
  });
}

describe("buildRoster — orden celula+nombre", () => {
  it("ordena por celula y luego por nombre con locale es", () => {
    const roster = buildRoster([
      { personId: "b", name: "Zoe", displayName: "Zoe", celula: "M6", id: "m-b" },
      { personId: "a", name: "Ana", displayName: "Ana", celula: "M6", id: "m-a" },
      { personId: "c", name: "Luis", displayName: "Luis", celula: "M9", id: "m-c" },
    ]);
    assert.deepEqual(roster.map((r) => r.personId), ["a", "b", "c"]);
  });

  it("celula null usa el nombre propio como fallback y no rompe el orden", () => {
    const roster = buildRoster([
      { personId: "s", name: "Sol", displayName: "Sol", celula: null, id: "m-s" },
      { personId: "m", name: "Ana", displayName: "Ana", celula: "M6", id: "m-m" },
    ]);
    assert.equal(roster[0].personId, "m");
    assert.equal(roster[1].personId, "s");
  });

  it("saltea filas sin personId y colapsa N filas en una", () => {
    const roster = buildRoster([
      { personId: null, name: "Homonimo", displayName: null, celula: "M6", id: "m-h" },
      { personId: "p", name: "Juan", displayName: "Juan Perez", celula: "M6", id: "m-1" },
      { personId: "p", name: "Juan", displayName: "Juan Perez", celula: "M9", id: "m-2" },
    ]);
    assert.equal(roster.length, 1);
    assert.deepEqual(roster[0].memberIds, ["m-1", "m-2"]);
    assert.equal(roster[0].label, "Juan Perez");
  });
});

describe("groupRosterByCelula + memberIdsOfPerson", () => {
  it("agrupa por celula con conteo y mapea persona a N members", async () => {
    await seedUser("u-6", "m6", "M6");
    await seedUser("u-9", "m9", "M9");
    await seedPerson("juan.perez", "Juan Perez");
    await seedMember("member-1", "u-6", "juan.perez", "Juan");
    await seedMember("member-2", "u-9", "juan.perez", "Juan");

    const members = await listMembersByPersonIds(["juan.perez"]);
    assert.equal(members.length, 2);
    assert.deepEqual(memberIdsOfPerson(members, "juan.perez").sort(), ["member-1", "member-2"]);

    const groups = groupRosterByCelula(buildRoster(members.map((m) => ({
      personId: m.personId,
      name: m.name,
      displayName: "Juan Perez",
      celula: m.userId === "u-6" ? "M6" : "M9",
      id: m.id,
    }))));
    assert.equal(groups.length, 1);
    assert.equal(groups[0].rows.length, 1);
    assert.deepEqual(groups[0].rows[0].memberIds.sort(), ["member-1", "member-2"]);
  });
});

describe("perfil — persona desconocida y fuentes parciales", () => {
  it("persona desconocida resuelve a undefined (ruta muestra not-found + back link)", async () => {
    assert.equal(await getPersonById("nadie.conocido"), undefined);
  });

  it("persona válida sin datos devuelve bloques vacíos", async () => {
    await seedUser("u-6", "m6", "M6");
    await seedPerson("sola.persona", "Sola Persona");
    await seedMember("member-sola", "u-6", "sola.persona", "Sola");

    const person = await getPersonById("sola.persona");
    assert.ok(person);
    const members = await listMembersByPersonIds(["sola.persona"]);
    assert.equal(members.length, 1);
    const logs = await listLogsByPerson("sola.persona", { offset: 0, limit: 2000 });
    assert.equal(logs.total, 0);
    const sanctions = await listSanctionsUpTo("2026-09-29");
    assert.deepEqual(sanctions.filter((s) => s.memberId === "member-sola"), []);
  });

  it("primer ingreso por día ART con corte 09:30 (12:30 UTC)", () => {
    const days = firstLoginsPerDay([
      { loggedInAt: "2026-09-29T12:00:00.000Z" },
      { loggedInAt: "2026-09-29T15:00:00.000Z" },
      { loggedInAt: "2026-09-28T13:00:00.000Z" },
    ]);
    assert.deepEqual(days.map((d) => d.artDay), ["2026-09-28", "2026-09-29"]);
    assert.equal(days[0].firstLoginAt, "2026-09-28T13:00:00.000Z");
    assert.ok(utcMinutesOfDay("2026-09-28T13:00:00.000Z") > 12 * 60 + 30);
    assert.ok(!(utcMinutesOfDay("2026-09-29T12:00:00.000Z") > 12 * 60 + 30));
  });
});

describe("perfil — contrato read-only", () => {
  it("la página de perfil no importa acciones ni mutaciones", () => {
    const source = readFileSync(join(process.cwd(), "app/pm/matcheadores/[personId]/page.tsx"), "utf-8");
    assert.ok(!source.includes("lib/actions"), "sin imports de lib/actions");
    assert.ok(!source.includes("use server"), "sin server actions");
    assert.ok(!source.includes("approve") && !source.includes("createFeedback"), "sin affordances de escritura");
  });
});
