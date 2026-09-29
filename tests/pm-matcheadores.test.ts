/**
 * PM Matcheadores — roster sort + person merge (pure) y loaders parciales
 * contra libsql temporal (spec pm-matcheadores, design pm-matcheadores).
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@libsql/client";

import { MATCHEADORES_TARDIOS_MIN_MONTH, buildRoster, firstLoginsPerDay, groupByStartMonth, groupRosterByCelula, groupTardiosByCelula, memberIdsOfPerson, monthBounds, monthLabelEs, monthLoginBounds, paginateList, resolveTardiosMonth, shiftMonth, sortNewestFirst, spanLabel, summarizeLateByPerson, utcMinutesOfDay } from "@/lib/domain/pm-matcheadores";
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

describe("sortNewestFirst + paginateList — historial de feedback", () => {
  const entry = (recordDate: string, createdAt: string, createdSequence: number, id: string) => ({
    record: { recordDate, createdAt, createdSequence, id },
  });

  it("ordena del más nuevo al más viejo por recordDate", () => {
    const sorted = sortNewestFirst([
      entry("2026-03-01", "2026-03-01T10:00:00Z", 1, "a"),
      entry("2026-05-10", "2026-05-10T10:00:00Z", 2, "b"),
      entry("2026-04-02", "2026-04-02T10:00:00Z", 3, "c"),
    ]);
    assert.deepEqual(sorted.map((e) => e.record.id), ["b", "c", "a"]);
  });

  it("desempata mismo día por createdAt, createdSequence y por id", () => {
    const sameDay = sortNewestFirst([
      entry("2026-05-10", "2026-05-10T10:00:00Z", 9, "a"),
      entry("2026-05-10", "2026-05-10T12:00:00Z", 1, "b"),
      entry("2026-05-10", "2026-05-10T12:00:00Z", 4, "d"),
      entry("2026-05-10", "2026-05-10T12:00:00Z", 4, "c"),
    ]);
    assert.deepEqual(sameDay.map((e) => e.record.id), ["d", "c", "b", "a"]);
  });

  it("no muta el array de entrada", () => {
    const input = [entry("2026-01-01", "2026-01-01T10:00:00Z", 1, "a"), entry("2026-06-01", "2026-06-01T10:00:00Z", 2, "b")];
    const copy = [...input];
    sortNewestFirst(input);
    assert.deepEqual(input, copy);
  });

  it("pagina y recorta una página fuera de rango a la última con elementos", () => {
    const items = Array.from({ length: 12 }, (_, i) => i + 1);
    assert.deepEqual(paginateList(items, 1, 5).items, [1, 2, 3, 4, 5]);
    assert.deepEqual(paginateList(items, 3, 5).items, [11, 12]);
    const clamped = paginateList(items, 99, 5);
    assert.deepEqual(clamped.items, [11, 12]);
    assert.equal(clamped.page, 3);
    assert.equal(clamped.totalPages, 3);
    assert.equal(clamped.total, 12);
  });

  it("lista vacía devuelve una sola página vacía", () => {
    const empty = paginateList([], 4, 5);
    assert.deepEqual(empty.items, []);
    assert.equal(empty.page, 1);
    assert.equal(empty.totalPages, 1);
  });
});

describe("perfil — contrato read-only", () => {
  it("la página de perfil no importa acciones ni mutaciones", () => {
    const source = readFileSync(join(process.cwd(), "app/pm/matcheadores/[personId]/page.tsx"), "utf-8");
    assert.ok(!source.includes("lib/actions"), "sin imports de lib/actions");
    assert.ok(!source.includes("use server"), "sin server actions");
    assert.ok(!source.includes("approve") && !source.includes("createFeedback"), "sin affordances de escritura");
  });

  it("la página de roster (3 tabs) no importa acciones ni mutaciones", () => {
    const source = readFileSync(join(process.cwd(), "app/pm/matcheadores/page.tsx"), "utf-8");
    assert.ok(!source.includes("lib/actions"), "sin imports de lib/actions");
    assert.ok(!source.includes("use server"), "sin server actions");
  });
});

describe("tabs — meses y bounds del dominio", () => {
  it("monthBounds cubre el mes calendario exacto (incluido febrero bisiesto)", () => {
    assert.deepEqual(monthBounds("2026-09"), { firstDay: "2026-09-01", lastDay: "2026-09-30" });
    assert.deepEqual(monthBounds("2024-02"), { firstDay: "2024-02-01", lastDay: "2024-02-29" });
    assert.deepEqual(monthBounds("2026-02"), { firstDay: "2026-02-01", lastDay: "2026-02-28" });
  });

  it("monthLabelEs rotula en español con mayúscula inicial", () => {
    assert.equal(monthLabelEs("2026-09"), "Septiembre 2026");
    assert.equal(monthLabelEs("2025-01"), "Enero 2025");
  });

  it("monthLoginBounds usa la convención ART [D 11:00Z, D+1 11:00Z)", () => {
    assert.deepEqual(monthLoginBounds("2026-09"), ["2026-09-01T11:00:00.000Z", "2026-10-01T11:00:00.000Z"]);
  });

  it("resolveTardiosMonth sanea y acota (inválido → actual, futuro → actual, piso 2025-01)", () => {
    assert.equal(resolveTardiosMonth(undefined, "2026-09-29"), "2026-09");
    assert.equal(resolveTardiosMonth("no-es-mes", "2026-09-29"), "2026-09");
    assert.equal(resolveTardiosMonth("2026-13", "2026-09-29"), "2026-09");
    assert.equal(resolveTardiosMonth("2026-10", "2026-09-29"), "2026-09");
    assert.equal(resolveTardiosMonth("2024-12", "2026-09-29"), MATCHEADORES_TARDIOS_MIN_MONTH);
    assert.equal(resolveTardiosMonth("2026-08", "2026-09-29"), "2026-08");
  });

  it("shiftMonth mueve meses cruzando años", () => {
    assert.equal(shiftMonth("2026-09", -1), "2026-08");
    assert.equal(shiftMonth("2026-01", -1), "2025-12");
    assert.equal(shiftMonth("2025-12", 1), "2026-01");
  });

  it("spanLabel cuenta días inclusive con singular", () => {
    assert.equal(spanLabel("2026-09-15", "2026-09-15"), "1 día");
    assert.equal(spanLabel("2026-09-15", "2026-09-17"), "3 días");
  });
});

describe("tabs — agrupado de sanciones por mes", () => {
  it("ordena startDate desc y agrupa por mes de inicio (meses desc)", () => {
    const groups = groupByStartMonth([
      { id: "a", startDate: "2026-08-20" },
      { id: "b", startDate: "2026-09-15" },
      { id: "c", startDate: "2026-09-02" },
    ]);
    assert.deepEqual(groups.map((g) => g.month), ["2026-09", "2026-08"]);
    assert.equal(groups[0].label, "Septiembre 2026");
    assert.deepEqual(groups[0].items.map((i) => i.id), ["b", "c"]);
  });
});

describe("tabs — conteo de tardíos por persona", () => {
  // 12:30 UTC = 09:30 ART (LATE_LOGIN_THRESHOLD); el límite es exclusivo.
  const CUTOFF = 12 * 60 + 30;

  it("cuenta solo días tardíos y ordena alfabético es-locale por nombre", () => {
    const summaries = summarizeLateByPerson(
      [
        { personId: "ana", personName: "Ana", artDay: "2026-09-01", firstLogin: "2026-09-01T12:00:00.000Z", picture: null },
        { personId: "ana", personName: "Ana", artDay: "2026-09-02", firstLogin: "2026-09-02T13:00:00.000Z", picture: null },
        { personId: "luis", personName: "Luis", artDay: "2026-09-01", firstLogin: "2026-09-01T14:00:00.000Z", picture: null },
        { personId: "luis", personName: "Luis", artDay: "2026-09-02", firstLogin: "2026-09-02T15:00:00.000Z", picture: null },
        { personId: "sol", personName: "Sol", artDay: "2026-09-01", firstLogin: "2026-09-01T12:00:00.000Z", picture: null },
      ],
      CUTOFF,
    );
    // Ana tiene 1 tardío (el de las 12:00 es a horario), Luis 2, Sol 0 (excluida).
    // El orden es alfabético (Ana antes que Luis) aunque Luis tenga más tardíos.
    assert.deepEqual(summaries.map((s) => s.personId), ["ana", "luis"]);
    assert.equal(summaries[0].lateDays, 1);
    assert.equal(summaries[1].lateDays, 2);
  });

  it("el corte es exclusivo: 12:30 UTC exacto es a horario", () => {
    const summaries = summarizeLateByPerson(
      [{ personId: "p", personName: "P", artDay: "2026-09-01", firstLogin: "2026-09-01T12:30:00.000Z", picture: null }],
      CUTOFF,
    );
    assert.deepEqual(summaries, []);
  });

  it("días duplicados colapsan al primer ingreso más temprano", () => {
    const summaries = summarizeLateByPerson(
      [
        { personId: "p", personName: "P", artDay: "2026-09-01", firstLogin: "2026-09-01T14:00:00.000Z", picture: null },
        { personId: "p", personName: "P", artDay: "2026-09-01", firstLogin: "2026-09-01T12:00:00.000Z", picture: null },
      ],
      CUTOFF,
    );
    assert.deepEqual(summaries, []);
  });
});

describe("tabs — tardíos agrupados por célula", () => {
  const person = (personId: string, label: string, celula: string | null) => ({ personId, label, celula });

  it("ordena grupos de célula 1 a 7 con el mismo es-locale plano del roster", () => {
    const groups = groupTardiosByCelula(
      ["3", "1", "7", "2", "6", "4", "5"].map((celula) => person(`p-${celula}`, `Persona ${celula}`, celula)),
    );
    assert.deepEqual(
      groups.map((g) => g.celula),
      ["1", "2", "3", "4", "5", "6", "7"],
    );
  });

  it("ordena alfabético es-locale dentro de cada célula", () => {
    const groups = groupTardiosByCelula([
      person("b", "Zoe", "2"),
      person("a", "Ana", "2"),
      person("c", "Ángel", "1"),
      person("d", "Bruno", "1"),
    ]);
    assert.deepEqual(groups.map((g) => g.celula), ["1", "2"]);
    assert.deepEqual(groups[0].rows.map((r) => r.personId), ["c", "d"]);
    assert.deepEqual(groups[1].rows.map((r) => r.personId), ["a", "b"]);
  });

  it("la célula nula cae al final bajo Sin célula", () => {
    const groups = groupTardiosByCelula([
      person("s", "Sol", null),
      person("m", "Ana", "3"),
      person("z", "Zoe", null),
    ]);
    assert.deepEqual(groups.map((g) => g.celula), ["3", "Sin célula"]);
    assert.deepEqual(groups[1].rows.map((r) => r.personId), ["s", "z"]);
  });
});
