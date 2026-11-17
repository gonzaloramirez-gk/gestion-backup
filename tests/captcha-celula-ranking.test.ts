/**
 * Personal (mis-tareas) captcha ranking — the employee only sees their own
 * celula's Completed + Banned ranking. Covers the email scoping gate (the
 * permission boundary), the manual-link rescue and the test-account
 * exclusion, plus the service end-to-end against a temp DB.
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "@libsql/client";

import {
  CAPTCHA_EXCLUDED_RANKERS,
  captchaCelulaEmails,
  isExcludedCaptchaRanker,
  toCaptchaUserTasks,
  type CaptchaRosterEntry,
} from "../lib/domain/captcha";
import { getCaptchaCelulaRankings, getCaptchaCelulaUserTasks } from "../lib/services/captcha-celula";
import { resetDb, testDb } from "./helpers/db";

const rosterBase: CaptchaRosterEntry[] = [
  { email: "ana@k.com", personId: "p-ana", displayName: "Ana", picture: null, celula: "Celula 5" },
  { email: "Bruno@K.com", personId: "p-bruno", displayName: "Bruno", picture: null, celula: "Celula 5" },
  { email: "carla@k.com", personId: "p-carla", displayName: "Carla", picture: null, celula: "Celula 4" },
];

describe("captcha celula email scope", () => {
  it("returns only the target celula's member emails, normalized and deduped", () => {
    const emails = captchaCelulaEmails(rosterBase, new Map(), ["Celula 5"]);
    assert.deepEqual(emails, ["ana@k.com", "bruno@k.com"]);
  });

  it("adds manual-link emails that resolve to a person in the target celula", () => {
    const links = new Map([["bruno.personal@mail.com", "p-bruno"]]);
    const emails = captchaCelulaEmails(rosterBase, links, ["Celula 5"]);
    assert.ok(emails.includes("bruno.personal@mail.com"));
  });

  it("never leaks manual links that resolve to another celula", () => {
    const links = new Map([["carla.personal@mail.com", "p-carla"]]);
    const emails = captchaCelulaEmails(rosterBase, links, ["Celula 5"]);
    assert.deepEqual(emails, ["ana@k.com", "bruno@k.com"]);
  });

  it("drops a roster email when the manual link points to another celula", () => {
    const links = new Map([["ana@k.com", "p-carla"]]);
    const emails = captchaCelulaEmails(rosterBase, links, ["Celula 5"]);
    assert.deepEqual(emails, ["bruno@k.com"]);
  });

  it("keeps the automatic roster match when the manual link has no member row", () => {
    // p-gone existe en people pero no en members: el join automático manda.
    const links = new Map([["ana@k.com", "p-gone"]]);
    const emails = captchaCelulaEmails(rosterBase, links, ["Celula 5"]);
    assert.deepEqual(emails, ["ana@k.com", "bruno@k.com"]);
  });

  it("excludes the test account in Celula 5 from the scope", () => {
    const roster: CaptchaRosterEntry[] = [
      ...rosterBase,
      { email: "test@k.com", personId: "p-test", displayName: "test", picture: null, celula: "Celula 5" },
    ];
    const links = new Map([["test.personal@mail.com", "p-test"]]);
    const emails = captchaCelulaEmails(roster, links, ["Celula 5"]);
    assert.deepEqual(emails, ["ana@k.com", "bruno@k.com"]);
  });

  it("returns nothing when the celula has no roster email", () => {
    assert.deepEqual(captchaCelulaEmails(rosterBase, new Map(), []), []);
    assert.deepEqual(captchaCelulaEmails([], new Map(), ["Celula 5"]), []);
  });

  it("matches the test account by name + celula, case-insensitive", () => {
    assert.equal(CAPTCHA_EXCLUDED_RANKERS.length, 1);
    assert.equal(isExcludedCaptchaRanker("Test", "Celula 5"), true);
    assert.equal(isExcludedCaptchaRanker("test", "Celula 3"), false);
    assert.equal(isExcludedCaptchaRanker("test", null), false);
    assert.equal(isExcludedCaptchaRanker("ana", "Celula 5"), false);
  });

  it("maps raw rows to dialog tasks with wait/resolve and claimed order", () => {
    const tasks = toCaptchaUserTasks([
      {
        id: "late",
        phone_id: "p2",
        host: "armcloud",
        completion_reason: "phone_banned",
        created_at: 1000,
        claimed_at: 1010,
        completed_at: 1030,
      },
      {
        id: "early",
        phone_id: "p1",
        host: "armcloud",
        completion_reason: "solved",
        created_at: 900,
        claimed_at: 905,
        completed_at: 920,
      },
      {
        id: "broken",
        phone_id: null,
        host: null,
        completion_reason: "timed_out",
        created_at: null,
        claimed_at: null,
        completed_at: null,
      },
    ]);

    assert.deepEqual(
      tasks.map((task) => [task.id, task.waitSeconds, task.resolveSeconds]),
      [
        ["broken", null, null],
        ["early", 5, 15],
        ["late", 10, 20],
      ],
    );
    assert.equal(tasks[1]!.claimedIso, new Date(905_000).toISOString());
  });
});

let db: Client;

beforeEach(async () => {
  await resetDb();
  db = await testDb();
});

const NOW = "2026-10-20T12:00:00.000Z";

async function seedUser(id: string, celula: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, 'x', 'supervisor', ?, ?)",
    args: [id, id, celula, NOW],
  });
}

async function seedPerson(id: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, google_email, created_at) VALUES (?, ?, ?, ?, ?)",
    args: [id, id, displayName, email, NOW],
  });
}

async function seedMember(id: string, userId: string, personId: string, name: string): Promise<void> {
  await db.execute({
    sql: `INSERT INTO members
            (id, user_id, name, role, display_color, status, joined_at, checkin_freq_days, next_checkin_at, person_id)
          VALUES (?, ?, ?, '', '#0a84ff', 'active', ?, 30, ?, ?)`,
    args: [id, userId, name, NOW, NOW, personId],
  });
}

async function seedTask(
  id: string,
  email: string,
  artDate: string,
  reason: "solved" | "phone_banned" | "timed_out",
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO captcha_tasks (id, completion_reason, completed_by, art_date, fetched_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [id, reason, email.toLowerCase(), artDate, NOW],
  });
}

async function seedTeam(): Promise<void> {
  await seedUser("user-c5", "Celula 5");
  await seedUser("user-c4", "Celula 4");
  await seedPerson("p-ana", "Ana", "ana@k.com");
  await seedPerson("p-bruno", "Bruno", "bruno@k.com");
  await seedPerson("p-carla", "Carla", "carla@k.com");
  await seedPerson("p-test", "test", "test@k.com");
  await seedMember("m-ana", "user-c5", "p-ana", "Ana");
  await seedMember("m-bruno", "user-c5", "p-bruno", "Bruno");
  await seedMember("m-test", "user-c5", "p-test", "test");
  await seedMember("m-carla", "user-c4", "p-carla", "Carla");
}

describe("getCaptchaCelulaRankings", () => {
  it("ranks only the viewer's celula and excludes the test account", async () => {
    await seedTeam();
    await seedTask("a1", "ana@k.com", "2026-10-20", "solved");
    await seedTask("a2", "ana@k.com", "2026-10-20", "solved");
    await seedTask("a3", "ana@k.com", "2026-10-20", "solved");
    await seedTask("a4", "ana@k.com", "2026-10-20", "phone_banned");
    await seedTask("b1", "bruno@k.com", "2026-10-20", "solved");
    await seedTask("b2", "bruno@k.com", "2026-10-20", "solved");
    await seedTask("b3", "bruno@k.com", "2026-10-20", "solved");
    await seedTask("b4", "bruno@k.com", "2026-10-20", "timed_out");
    await seedTask("t1", "test@k.com", "2026-10-20", "solved");
    await seedTask("t2", "test@k.com", "2026-10-20", "solved");
    await seedTask("t3", "test@k.com", "2026-10-20", "solved");
    await seedTask("c1", "carla@k.com", "2026-10-20", "solved");
    await seedTask("c2", "carla@k.com", "2026-10-20", "solved");

    const result = await getCaptchaCelulaRankings({
      personId: "p-ana",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });

    assert.equal(result.length, 1);
    const [celula5] = result;
    assert.equal(celula5!.celula, "Celula 5");
    assert.deepEqual(
      celula5!.ranking.map((row) => [row.displayName, row.completed, row.banned, row.timedOut]),
      [
        ["Ana", 3, 1, 0],
        ["Bruno", 3, 0, 1],
      ],
    );
    assert.deepEqual(celula5!.totals, { taken: 8, completed: 6, banned: 1, timedOut: 1 });
  });

  it("applies the desde/hasta range and ignores other dates", async () => {
    await seedTeam();
    await seedTask("a1", "ana@k.com", "2026-10-19", "solved");
    await seedTask("a2", "ana@k.com", "2026-10-20", "solved");
    await seedTask("a3", "ana@k.com", "2026-10-21", "solved");

    const result = await getCaptchaCelulaRankings({
      personId: "p-ana",
      desde: "2026-10-20",
      hasta: "2026-10-21",
    });

    assert.equal(result[0]!.ranking[0]!.completed, 2);
    assert.equal(result[0]!.totals.taken, 2);
  });

  it("rescues an email linked by hand to a person in the celula", async () => {
    await seedTeam();
    await db.execute({
      sql: "INSERT INTO captcha_email_links (email, person_id, created_by, created_at) VALUES (?, ?, NULL, ?)",
      args: ["bruno.personal@mail.com", "p-bruno", NOW],
    });
    await seedTask("b1", "bruno.personal@mail.com", "2026-10-20", "solved");

    const result = await getCaptchaCelulaRankings({
      personId: "p-ana",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });

    assert.deepEqual(
      result[0]!.ranking.map((row) => [row.displayName, row.completed]),
      [["Bruno", 1]],
    );
  });

  it("drops a roster email re-linked by hand to a person in another celula", async () => {
    await seedTeam();
    // ana@k.com belongs to the Celula 5 roster but the manual link (which wins
    // over the automatic match) points it at Carla, in Celula 4.
    await db.execute({
      sql: "INSERT INTO captcha_email_links (email, person_id, created_by, created_at) VALUES (?, ?, NULL, ?)",
      args: ["ana@k.com", "p-carla", NOW],
    });
    await seedTask("a1", "ana@k.com", "2026-10-20", "solved");

    const result = await getCaptchaCelulaRankings({
      personId: "p-ana",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });

    assert.deepEqual(result[0]!.ranking, []);
    assert.deepEqual(result[0]!.totals, { taken: 0, completed: 0, banned: 0, timedOut: 0 });
  });

  it("keeps the roster match when a manual link dangles to a person without a member", async () => {
    await seedTeam();
    await seedPerson("p-gone", "Gone", "gone@k.com");
    await db.execute({
      sql: "INSERT INTO captcha_email_links (email, person_id, created_by, created_at) VALUES (?, ?, NULL, ?)",
      args: ["ana@k.com", "p-gone", NOW],
    });
    await seedTask("a1", "ana@k.com", "2026-10-20", "solved");

    const result = await getCaptchaCelulaRankings({
      personId: "p-ana",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });
    assert.deepEqual(
      result[0]!.ranking.map((row) => [row.displayName, row.completed]),
      [["Ana", 1]],
    );

    const detail = await getCaptchaCelulaUserTasks({
      personId: "p-ana",
      email: "ana@k.com",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });
    assert.equal(detail.ok, true);
  });

  it("never serializes another celula into the payload", async () => {
    await seedTeam();
    await seedTask("a1", "ana@k.com", "2026-10-20", "solved");
    await seedTask("c1", "carla@k.com", "2026-10-20", "solved");

    const result = await getCaptchaCelulaRankings({
      personId: "p-ana",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });

    const payload = JSON.stringify(result);
    for (const leak of ["Carla", "carla@k.com", "Celula 4", "p-carla"]) {
      assert.equal(payload.includes(leak), false, leak);
    }
    assert.deepEqual(
      result[0]!.ranking.map((row) => row.displayName),
      ["Ana"],
    );
  });

  it("counts legacy rows whose completed_by kept uppercase", async () => {
    await seedTeam();
    await db.execute({
      sql: `INSERT INTO captcha_tasks (id, completion_reason, completed_by, art_date, fetched_at)
            VALUES ('legacy', 'solved', 'ANA@K.COM', '2026-10-20', ?)`,
      args: [NOW],
    });

    const result = await getCaptchaCelulaRankings({
      personId: "p-ana",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });

    assert.deepEqual(
      result[0]!.ranking.map((row) => [row.displayName, row.completed]),
      [["Ana", 1]],
    );
  });

  it("keeps supervisors out of the ranking and totals match the rows", async () => {
    await seedTeam();
    // Ana's supervisor account authenticates with her captcha email: the
    // supervisor split (same as /captchas) removes her from the cell ranking.
    await seedUser("ana@k.com", "Celula 5");
    await seedTask("a1", "ana@k.com", "2026-10-20", "solved");
    await seedTask("b1", "bruno@k.com", "2026-10-20", "phone_banned");

    const result = await getCaptchaCelulaRankings({
      personId: "p-ana",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });

    const [celula5] = result;
    assert.deepEqual(
      celula5!.ranking.map((row) => [row.displayName, row.completed, row.banned]),
      [["Bruno", 0, 1]],
    );
    const sum = celula5!.ranking.reduce(
      (acc, row) => ({
        taken: acc.taken + row.taken,
        completed: acc.completed + row.completed,
        banned: acc.banned + row.banned,
        timedOut: acc.timedOut + row.timedOut,
      }),
      { taken: 0, completed: 0, banned: 0, timedOut: 0 },
    );
    assert.deepEqual(celula5!.totals, sum);
  });

  it("returns an empty ranking set when the viewer has no celula", async () => {
    await seedUser("user-x", "Celula 5");
    await seedPerson("p-solo", "Solo", "solo@k.com");

    const result = await getCaptchaCelulaRankings({
      personId: "p-solo",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });

    assert.deepEqual(result, []);
  });
});

describe("getCaptchaCelulaUserTasks", () => {
  it("returns a celula member's activity to another member of the same celula", async () => {
    await seedTeam();
    await seedTask("b1", "bruno@k.com", "2026-10-20", "solved");
    await seedTask("b2", "bruno@k.com", "2026-10-20", "phone_banned");

    const result = await getCaptchaCelulaUserTasks({
      personId: "p-ana",
      email: "bruno@k.com",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.summary.taken, 2);
    assert.equal(result.summary.completed, 1);
    assert.equal(result.summary.banned, 1);
    assert.deepEqual(result.summary.reasonCounts, { solved: 1, phone_banned: 1 });
  });

  it("refuses the activity of a person in another celula", async () => {
    await seedTeam();
    await seedTask("c1", "carla@k.com", "2026-10-20", "solved");

    const result = await getCaptchaCelulaUserTasks({
      personId: "p-ana",
      email: "carla@k.com",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });

    assert.deepEqual(result, { ok: false, error: "No autorizado" });
  });

  it("refuses an email manually linked to another celula", async () => {
    await seedTeam();
    await db.execute({
      sql: "INSERT INTO captcha_email_links (email, person_id, created_by, created_at) VALUES (?, ?, NULL, ?)",
      args: ["ana@k.com", "p-carla", NOW],
    });
    await seedTask("a1", "ana@k.com", "2026-10-20", "solved");

    const result = await getCaptchaCelulaUserTasks({
      personId: "p-ana",
      email: "ana@k.com",
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });

    assert.deepEqual(result, { ok: false, error: "No autorizado" });
  });

  it("validates the dates and swaps an inverted range", async () => {
    await seedTeam();
    await seedTask("b1", "bruno@k.com", "2026-10-20", "solved");

    const inverted = await getCaptchaCelulaUserTasks({
      personId: "p-ana",
      email: "bruno@k.com",
      desde: "2026-10-21",
      hasta: "2026-10-20",
    });
    assert.equal(inverted.ok, true);
    if (inverted.ok) assert.equal(inverted.summary.taken, 1);

    const invalid = await getCaptchaCelulaUserTasks({
      personId: "p-ana",
      email: "bruno@k.com",
      desde: "2026-2-1",
      hasta: "2026-10-20",
    });
    assert.deepEqual(invalid, { ok: false, error: "Fecha inválida" });
  });
});
