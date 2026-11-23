/**
 * Roll-up diario de captcha (123).
 *
 * Cubre las tres propiedades duras:
 * 1. El fold reproduce EXACTAMENTE los conteos y los dos histogramas del
 *    cálculo en vivo (`aggregateCaptchaUserDay` / `hourlyCaptchaCompleted`).
 * 2. La lectura mixta (crudo + roll-up) devuelve los mismos totales que el
 *    crudo completo; solo los promedios pasan a null cuando hay días rollupeados.
 * 3. El purge nunca borra un día sin roll-up.
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "@libsql/client";

import {
  aggregateCaptchaUserDay,
  emptyHalfHourBuckets,
  foldCaptchaUserDayRollup,
  halfHourBucketsToChart,
  halfHourBucketsToHourly,
  halfHourCaptchaCompleted,
  hourlyCaptchaCompleted,
  type CaptchaTaskRaw,
} from "../lib/domain/captcha";
import { pruneCaptchaTasks } from "../lib/db/repos/captcha-day-stats-switch";import {
  readCaptchaRangeSummaries,
  rollupCaptchaDays,
} from "../lib/services/captcha-rollup";
import { resetDb, testDb } from "./helpers/db";

let db: Client;

beforeEach(async () => {
  await resetDb();
  db = await testDb();
});

const NOW = "2026-11-20T12:00:00.000Z";

function epoch(iso: string): number {
  return Date.parse(iso) / 1000;
}

async function seedTask(params: {
  id: string;
  email: string;
  /** Día ART de la tarea (columna art_date). */
  artDate: string;
  reason: string;
  claimedIso?: string | null;
  completedIso?: string | null;
  createdIso?: string | null;
}): Promise<void> {
  await db.execute({
    sql: `INSERT INTO captcha_tasks
            (id, completion_reason, completed_by, created_at, claimed_at, completed_at, art_date, fetched_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      params.id,
      params.reason,
      params.email.toLowerCase(),
      params.createdIso ? epoch(params.createdIso) : null,
      params.claimedIso ? epoch(params.claimedIso) : null,
      params.completedIso ? epoch(params.completedIso) : null,
      params.artDate,
      NOW,
    ],
  });
}

function rawTasks(): CaptchaTaskRaw[] {
  return [
    {
      id: "a1",
      phone_id: null,
      host: null,
      provider: null,
      completion_reason: "solved",
      completed_by: "ana@k.com",
      created_at: epoch("2026-11-16T11:40:00.000Z"),
      claimed_at: epoch("2026-11-16T11:50:00.000Z"),
      completed_at: epoch("2026-11-16T12:00:00.000Z"),
    },
    {
      id: "a2",
      phone_id: null,
      host: null,
      provider: null,
      completion_reason: "phone_banned",
      completed_by: "ana@k.com",
      created_at: epoch("2026-11-16T12:30:00.000Z"),
      claimed_at: epoch("2026-11-16T12:40:00.000Z"),
      completed_at: epoch("2026-11-16T13:00:00.000Z"),
    },
    {
      id: "b1",
      phone_id: null,
      host: null,
      provider: null,
      completion_reason: "timed_out",
      completed_by: "bruno@k.com",
      created_at: epoch("2026-11-16T13:00:00.000Z"),
      claimed_at: epoch("2026-11-16T13:05:00.000Z"),
      completed_at: null,
    },
  ];
}

describe("foldCaptchaUserDayRollup — paridad con el cálculo en vivo", () => {
  it("reproduce conteos, motivos, primera/última y promedios del agregador", () => {
    const tasks = rawTasks();
    const stats = aggregateCaptchaUserDay(tasks);
    const folded = foldCaptchaUserDayRollup(tasks, "2026-11-16");
    assert.equal(folded.length, stats.length);

    for (const entry of stats) {
      const fold = folded.find((row) => row.email === entry.email);
      assert.ok(fold);
      assert.equal(fold.taken, entry.taken);
      assert.equal(fold.completed, entry.completed);
      assert.equal(fold.timedOut, entry.timedOut);
      assert.equal(fold.banned, entry.banned);
      assert.equal(fold.other, entry.other);
    }

    const ana = folded.find((row) => row.email === "ana@k.com")!;
    assert.deepEqual(ana.reasonCounts, { solved: 1, phone_banned: 1 });
    assert.equal(ana.firstClaimedAt, "2026-11-16T11:50:00.000Z");
    assert.equal(ana.firstCompletedAt, "2026-11-16T12:00:00.000Z");
    assert.equal(ana.lastCompletedAt, "2026-11-16T13:00:00.000Z");
  });

  it("el histograma del diálogo coincide con halfHourCaptchaCompleted", () => {
    const tasks = rawTasks();
    const [ana] = foldCaptchaUserDayRollup(
      tasks.filter((row) => row.completed_by === "ana@k.com"),
      "2026-11-16",
    );
    const isos = tasks
      .filter((row) => row.completed_by === "ana@k.com")
      .map((row) => (row.completed_at ? new Date(row.completed_at * 1000).toISOString() : null));
    assert.deepEqual(halfHourBucketsToChart(ana!.halfHourAny), halfHourCaptchaCompleted(isos));
  });

  it("el histograma de la página coincide con hourlyCaptchaCompleted", () => {
    const tasks = rawTasks();
    const folded = foldCaptchaUserDayRollup(tasks, "2026-11-16");
    const buckets = emptyHalfHourBuckets();
    for (const row of folded) {
      for (let i = 0; i < buckets.length; i += 1) buckets[i] = (buckets[i] ?? 0) + (row.halfHourCompleted[i] ?? 0);
    }
    assert.deepEqual(
      halfHourBucketsToHourly(buckets).map((bucket) => bucket.completed),
      hourlyCaptchaCompleted(tasks).map((bucket) => bucket.completed),
    );
  });

  it("ignora filas sin email (igual que el agregador en vivo)", () => {
    const folded = foldCaptchaUserDayRollup(
      [
        {
          completed_by: "  ",
          completion_reason: "solved",
          claimed_at: epoch("2026-11-16T12:00:00.000Z"),
          completed_at: epoch("2026-11-16T12:05:00.000Z"),
        },
      ],
      "2026-11-16",
    );
    assert.deepEqual(folded, []);
  });
});

describe("rollupCaptchaDays + corte semanal", () => {
  const TODAY = "2026-11-17"; // martes; semana en curso = 2026-11-16..22

  it("la semana en curso se lee del crudo y da los mismos totales que antes", async () => {
    await seedTask({ id: "a1", email: "ana@k.com", artDate: "2026-11-16", reason: "solved", claimedIso: "2026-11-16T11:50:00.000Z", completedIso: "2026-11-16T12:00:00.000Z", createdIso: "2026-11-16T11:40:00.000Z" });
    await seedTask({ id: "a2", email: "ana@k.com", artDate: "2026-11-17", reason: "phone_banned", claimedIso: "2026-11-17T10:00:00.000Z", completedIso: "2026-11-17T10:10:00.000Z", createdIso: "2026-11-17T09:55:00.000Z" });

    const summaries = await readCaptchaRangeSummaries("2026-11-16", "2026-11-17", { today: TODAY });
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]!.taken, 2);
    assert.equal(summaries[0]!.completed, 1);
    assert.equal(summaries[0]!.banned, 1);
    assert.equal(summaries[0]!.hasAverages, true);
    assert.ok(summaries[0]!.avgWaitSeconds !== null);
  });

  it("la semana en curso ignora un roll-up viejo: sigue leyendo el crudo", async () => {
    await seedTask({ id: "a1", email: "ana@k.com", artDate: "2026-11-16", reason: "solved", claimedIso: "2026-11-16T11:50:00.000Z", completedIso: "2026-11-16T12:00:00.000Z" });
    await rollupCaptchaDays("2026-11-16", { from: "2026-11-16" });
    // Llega una tarea nueva después del roll-up: la UI tiene que verla.
    await seedTask({ id: "a2", email: "ana@k.com", artDate: "2026-11-16", reason: "solved", claimedIso: "2026-11-16T15:00:00.000Z", completedIso: "2026-11-16T15:10:00.000Z" });

    const [summary] = await readCaptchaRangeSummaries("2026-11-16", "2026-11-16", { today: TODAY });
    assert.equal(summary!.taken, 2);
    assert.equal(summary!.hasAverages, true);
  });

  it("una semana anterior se sirve del roll-up y conserva totales e histograma", async () => {
    await seedTask({ id: "a1", email: "ana@k.com", artDate: "2026-11-09", reason: "solved", claimedIso: "2026-11-09T11:50:00.000Z", completedIso: "2026-11-09T12:00:00.000Z", createdIso: "2026-11-09T11:40:00.000Z" });
    await seedTask({ id: "a2", email: "ana@k.com", artDate: "2026-11-09", reason: "phone_banned", claimedIso: "2026-11-09T12:40:00.000Z", completedIso: "2026-11-09T13:00:00.000Z" });
    await seedTask({ id: "b1", email: "bruno@k.com", artDate: "2026-11-10", reason: "timed_out", claimedIso: "2026-11-10T13:05:00.000Z", completedIso: null });

    const before = await readCaptchaRangeSummaries("2026-11-09", "2026-11-10", { today: TODAY });
    await rollupCaptchaDays("2026-11-10", { from: "2026-11-09" });
    const after = await readCaptchaRangeSummaries("2026-11-09", "2026-11-10", { today: TODAY });

    assert.equal(after.length, before.length);
    for (const entry of before) {
      const same = after.find((row) => row.email === entry.email);
      assert.ok(same);
      assert.equal(same.taken, entry.taken);
      assert.equal(same.completed, entry.completed);
      assert.equal(same.banned, entry.banned);
      assert.equal(same.timedOut, entry.timedOut);
      assert.deepEqual(same.halfHourAny, entry.halfHourAny);
      assert.deepEqual(same.halfHourCompleted, entry.halfHourCompleted);
      assert.equal(same.firstSeenIso, entry.firstSeenIso);
      assert.equal(same.hasAverages, false);
      assert.equal(same.avgWaitSeconds, null);
    }
  });

  it("la semana anterior ignora cambios posteriores en el crudo (manda el roll-up)", async () => {
    await seedTask({ id: "a1", email: "ana@k.com", artDate: "2026-11-09", reason: "solved", claimedIso: "2026-11-09T11:50:00.000Z", completedIso: "2026-11-09T12:00:00.000Z" });
    await rollupCaptchaDays("2026-11-09", { from: "2026-11-09" });
    await seedTask({ id: "a2", email: "ana@k.com", artDate: "2026-11-09", reason: "solved", claimedIso: "2026-11-09T15:00:00.000Z", completedIso: "2026-11-09T15:10:00.000Z" });

    const [summary] = await readCaptchaRangeSummaries("2026-11-09", "2026-11-09", { today: TODAY });
    assert.equal(summary!.taken, 1);
  });

  it("un día anterior sin roll-up cae al crudo (finde que el job todavía no procesó)", async () => {
    await seedTask({ id: "w1", email: "ana@k.com", artDate: "2026-11-14", reason: "solved", claimedIso: "2026-11-14T12:00:00.000Z", completedIso: "2026-11-14T12:10:00.000Z" });
    await seedTask({ id: "w2", email: "ana@k.com", artDate: "2026-11-15", reason: "solved", claimedIso: "2026-11-15T12:00:00.000Z", completedIso: "2026-11-15T12:10:00.000Z" });
    // El viernes 13 se rollupeó la semana, pero el finde 14-15 quedó afuera.
    await rollupCaptchaDays("2026-11-13", { from: "2026-11-13" });

    const [summary] = await readCaptchaRangeSummaries("2026-11-14", "2026-11-15", { today: TODAY });
    assert.equal(summary!.taken, 2);
    assert.equal(summary!.hasAverages, true);
  });

  it("un rango mixto suma la semana anterior (roll-up) y la actual (crudo)", async () => {
    await seedTask({ id: "prev", email: "ana@k.com", artDate: "2026-11-10", reason: "solved", claimedIso: "2026-11-10T12:00:00.000Z", completedIso: "2026-11-10T12:10:00.000Z" });
    await rollupCaptchaDays("2026-11-10", { from: "2026-11-10" });
    await seedTask({ id: "cur", email: "ana@k.com", artDate: "2026-11-17", reason: "phone_banned", claimedIso: "2026-11-17T12:00:00.000Z", completedIso: "2026-11-17T12:10:00.000Z" });

    const [summary] = await readCaptchaRangeSummaries("2026-11-10", "2026-11-17", { today: TODAY });
    assert.equal(summary!.taken, 2);
    assert.equal(summary!.completed, 1);
    assert.equal(summary!.banned, 1);
    assert.equal(summary!.hasAverages, false);
  });

  it("el roll-up es idempotente", async () => {
    await seedTask({ id: "a1", email: "ana@k.com", artDate: "2026-11-16", reason: "solved", claimedIso: "2026-11-16T11:50:00.000Z", completedIso: "2026-11-16T12:00:00.000Z" });
    await rollupCaptchaDays("2026-11-16", { from: "2026-11-16" });
    const first = await db.execute({
      sql: "SELECT art_date, email, taken, completed, half_hour_any FROM captcha_user_day_stats ORDER BY email",
      args: [],
    });
    await rollupCaptchaDays("2026-11-16", { from: "2026-11-16" });
    const second = await db.execute({
      sql: "SELECT art_date, email, taken, completed, half_hour_any FROM captcha_user_day_stats ORDER BY email",
      args: [],
    });
    assert.deepEqual(second.rows, first.rows);
  });

  it("no rollupea nada anterior al primer día con crudo", async () => {
    await seedTask({ id: "old", email: "ana@k.com", artDate: "2026-10-01", reason: "solved" });
    const result = await rollupCaptchaDays("2026-11-17", { from: "2026-09-01" });
    assert.equal(result.from, "2026-10-07");
  });

  it("no pisa un día ya purgado (sin crudo, con roll-up)", async () => {
    await seedTask({ id: "d16", email: "ana@k.com", artDate: "2026-11-16", reason: "solved" });
    await rollupCaptchaDays("2026-11-16", { from: "2026-11-16" });
    const deleted = await pruneCaptchaTasks("2026-11-17");
    assert.equal(deleted, 1, "el crudo del 16 se purga porque ya tiene roll-up");

    // Sin crudo, recalcular el mismo día antes borraba el roll-up (DELETE +
    // INSERT vacío). Ahora lo conserva: es la única copia del día.
    await rollupCaptchaDays("2026-11-16", { from: "2026-11-16" });
    const { rows } = await db.execute({
      sql: "SELECT art_date, email, taken FROM captcha_user_day_stats",
      args: [],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].art_date, "2026-11-16");
    assert.equal(Number(rows[0].taken), 1);
  });
});

describe("purge del crudo", () => {
  it("borra solo días con roll-up", async () => {
    await seedTask({ id: "d15", email: "ana@k.com", artDate: "2026-11-15", reason: "solved" });
    await seedTask({ id: "d16", email: "ana@k.com", artDate: "2026-11-16", reason: "solved" });
    await rollupCaptchaDays("2026-11-16", { from: "2026-11-16" });

    const deleted = await pruneCaptchaTasks("2026-11-17");
    assert.equal(deleted, 1);

    const { rows } = await db.execute({
      sql: "SELECT id FROM captcha_tasks ORDER BY id",
      args: [],
    });
    assert.deepEqual(rows.map((row) => row.id), ["d15"]);
  });
});
