/**
 * PM Matcheadores acciones — gear menu (desvincular + sancionar).
 *
 * - Roster grouping stays intact (sort contract from pm-matcheadores).
 * - Desvincular removes ALL members rows of a person but keeps people.
 * - Sancionar creates an approved sanction time_off visible via
 *   listSanctionsUpTo (same desde/hasta + motivo shape as the supervisor
 *   TimeOffForm).
 * - Route input validation runs before auth (licenses-week pattern).
 * - Server pages stay free of lib/actions/use server imports.
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@libsql/client";

import { buildRoster, groupRosterByCelula } from "@/lib/domain/pm-matcheadores";
import { getPersonById } from "@/lib/db/repos/people";
import { deleteMembersByPersonId, listMembersByPersonIds } from "@/lib/db/repos/members";
import { insertTimeOff, listSanctionsCovering, listSanctionsUpTo } from "@/lib/db/repos/timeoff";
import { parseSanctionInput } from "@/app/api/pm/sanciones/route";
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

describe("acciones — roster grouping intact", () => {
  it("groups by celula sorted es-locale with one row per person", () => {
    const groups = groupRosterByCelula(
      buildRoster([
        { personId: "b", name: "Zoe", displayName: "Zoe", celula: "M6", id: "m-b" },
        { personId: "a", name: "Ana", displayName: "Ana", celula: "M6", id: "m-a" },
      ]),
    );
    assert.equal(groups.length, 1);
    assert.equal(groups[0].celula, "M6");
    assert.deepEqual(groups[0].rows.map((r) => r.personId), ["a", "b"]);
  });
});

describe("acciones — desvincular keeps people", () => {
  it("removes N members rows but keeps the people row", async () => {
    await seedUser("u-6", "m6", "M6");
    await seedUser("u-9", "m9", "M9");
    await seedPerson("juan.perez", "Juan Perez");
    await seedMember("member-1", "u-6", "juan.perez", "Juan");
    await seedMember("member-2", "u-9", "juan.perez", "Juan");
    await seedPerson("ana.gomez", "Ana Gomez");
    await seedMember("member-3", "u-6", "ana.gomez", "Ana");

    const removed = await deleteMembersByPersonId("juan.perez");
    assert.equal(removed, 2);
    assert.deepEqual(await listMembersByPersonIds(["juan.perez"]), []);
    // The people row (and its history) survives the unlink.
    assert.ok(await getPersonById("juan.perez"));
    // Other people are untouched.
    assert.equal((await listMembersByPersonIds(["ana.gomez"])).length, 1);
  });

  it("unknown person removes nothing", async () => {
    assert.equal(await deleteMembersByPersonId("nadie.conocido"), 0);
  });
});

describe("acciones — sancionar creates approved time_off", () => {
  it("sanction on the owner member is approved and visible via listSanctionsUpTo", async () => {
    await seedUser("u-6", "m6", "M6");
    await seedUser("u-9", "m9", "M9");
    await seedPerson("juan.perez", "Juan Perez");
    await seedMember("member-1", "u-6", "juan.perez", "Juan");
    await seedMember("member-2", "u-9", "juan.perez", "Juan");

    const members = await listMembersByPersonIds(["juan.perez"]);
    assert.equal(members.length, 2);
    const owner = [...members].sort((a, b) => a.id.localeCompare(b.id))[0];

    const created = await insertTimeOff(owner.userId, {
      memberId: owner.id,
      startDate: "2026-09-26",
      endDate: "2026-09-28",
      type: "sanction",
      note: "Tardanza reiterada",
    });
    assert.equal(created.type, "sanction");
    assert.equal(created.status, "approved");

    const sanctions = await listSanctionsUpTo("2026-09-30");
    assert.ok(sanctions.some((s) => s.memberId === owner.id));
    const covering = await listSanctionsCovering(["juan.perez"], "2026-09-27");
    assert.ok(covering.some((s) => s.memberId === owner.id));
  });
});

describe("acciones — parseSanctionInput validates before auth", () => {
  it("accepts desde/hasta + motivo", () => {
    const parsed = parseSanctionInput({
      personId: "juan.perez",
      startDate: "2026-09-26",
      endDate: "2026-09-28",
      note: "Tardanza reiterada",
    });
    assert.equal(parsed.ok, true);
  });

  it("rejects missing motivo, bad dates and inverted range", () => {
    for (const body of [
      { personId: "juan.perez", startDate: "2026-09-26", endDate: "2026-09-28", note: "   " },
      { personId: "juan.perez", startDate: "2026-09-26", endDate: "2026-09-28" },
      { personId: "juan.perez", startDate: "no-fecha", endDate: "2026-09-28", note: "x" },
      { personId: "juan.perez", startDate: "2026-09-28", endDate: "2026-09-26", note: "x" },
      { personId: "", startDate: "2026-09-26", endDate: "2026-09-28", note: "x" },
    ]) {
      const parsed = parseSanctionInput(body);
      assert.equal(parsed.ok, false);
    }
  });
});

describe("acciones — wiring contract", () => {
  it("roster slots the gear menu next to the profile link", () => {
    const source = readFileSync(join(process.cwd(), "components/feature/matcheadores-roster.tsx"), "utf-8");
    assert.ok(source.includes("MatcheadorActionsMenu"), "roster renders the gear menu");
  });

  it("menu offers Desvincular + Sancionar backed by the PM routes", () => {
    const source = readFileSync(join(process.cwd(), "components/feature/matcheador-actions-menu.tsx"), "utf-8");
    assert.ok(source.includes("Desvincular"), "menu offers desvincular");
    assert.ok(source.includes("Sancion") || source.includes("Sanción"), "menu offers sancionar");
    assert.ok(source.includes("/api/pm/matcheadores/"), "menu calls the desvincular route");
    assert.ok(source.includes("/api/pm/sanciones"), "menu calls the sanciones route");
  });

  it("PM routes sit behind requirePm", () => {
    for (const file of ["app/api/pm/matcheadores/[personId]/route.ts", "app/api/pm/sanciones/route.ts"]) {
      const source = readFileSync(join(process.cwd(), file), "utf-8");
      assert.ok(source.includes("requirePm"), `${file} requires PM`);
    }
  });

  it("server pages stay free of mutations", () => {
    for (const file of ["app/pm/matcheadores/page.tsx", "app/pm/matcheadores/[personId]/page.tsx"]) {
      const source = readFileSync(join(process.cwd(), file), "utf-8");
      assert.ok(!source.includes("lib/actions"), `${file} sin imports de lib/actions`);
      assert.ok(!source.includes("use server"), `${file} sin server actions`);
    }
  });
});
