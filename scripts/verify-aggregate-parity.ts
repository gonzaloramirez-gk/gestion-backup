/**
 * Verifica 1:1 los TRES números que importan: baches, tiempo y cantidad.
 *
 * Compara, por (art_date, schema_id, rpc_username):
 *   - cantidad: done_count / retry_count
 *   - tiempo:   sum_duration / sum_valid_duration / first_start_at / last_submitted_at
 *   - baches:   bache_seconds / bache_count
 *
 * SOURCE: Turso (TURSO_DATABASE_URL) o la copia local data/tracker.db.
 * TARGET: el Postgres configurado (DB_DRIVER=supabase + SUPABASE_DB_URL).
 *
 * El motor es el MISMO (foldDeliveryDaily / foldDeliveryGapStats); este script
 * comprueba que los valores persistidos coincidan después de la copia y del
 * recalculo de baches desde la proyección.
 *
 * USO
 *   DB_DRIVER=supabase SUPABASE_DB_URL=... TURSO_DATABASE_URL=... \
 *     npx tsx scripts/verify-aggregate-parity.ts
 *   npx tsx scripts/verify-aggregate-parity.ts --tolerance=0.01
 *
 * Read-only en las dos bases. Exit 0 = 1:1, 1 = diferencias, 2 = bloqueado.
 */
import { existsSync, readFileSync } from "node:fs";

import { createClient } from "@libsql/client";
import { sql } from "drizzle-orm";

import { closeDrizzle, getDrizzleDb } from "../lib/db/drizzle";
import { TRACKER_SCHEMA_SQL } from "../lib/db/env";

function loadLocalEnv(): void {
  if (!existsSync(".env.local")) return;
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const i = trimmed.indexOf("=");
    if (i === -1) continue;
    const key = trimmed.slice(0, i).trim();
    if (process.env[key] !== undefined) continue;
    process.env[key] = trimmed.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
}

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((entry) => entry.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const tolerance = Number(arg("tolerance", "0.01"));
const EPSILON = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 0.01;

type SourceDaily = {
  art_date: string;
  schema_id: string;
  rpc_username: string;
  done_count: number;
  retry_count: number;
  sum_duration: number;
  sum_valid_duration: number;
  first_start_at: string | null;
  last_submitted_at: string | null;
};

type SourceGap = {
  art_date: string;
  schema_id: string;
  rpc_username: string;
  bache_seconds: number;
  bache_count: number;
};

type TargetDaily = SourceDaily & { bache_seconds: number; bache_count: number };

const keyOf = (row: { art_date: string; schema_id: string; rpc_username: string }): string =>
  `${row.art_date}\u0000${row.schema_id}\u0000${row.rpc_username}`;

const msOf = (value: string | null | undefined): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
};

const near = (a: number, b: number): boolean => Math.abs(a - b) <= EPSILON;

async function main(): Promise<void> {
  loadLocalEnv();
  const url = process.env.TURSO_DATABASE_URL ?? `file:${process.cwd()}/data/tracker.db`;
  const lite = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });
  const pg = getDrizzleDb();

  try {
    const daily = (await lite.execute(
      `SELECT art_date, schema_id, rpc_username, done_count, retry_count, sum_duration,
              sum_valid_duration, first_start_at, last_submitted_at
         FROM initiative_delivery_daily`,
    )).rows as unknown as SourceDaily[];
    const gaps = (await lite.execute(
      `SELECT art_date, schema_id, rpc_username, bache_seconds, bache_count
         FROM initiative_daily_gap_stats`,
    )).rows as unknown as SourceGap[];

    const target = (await pg.execute(sql`
      select art_date, schema_id, rpc_username, done_count, retry_count, sum_duration,
             sum_valid_duration, first_start_at, last_submitted_at, bache_seconds, bache_count
        from ${sql.raw(`${TRACKER_SCHEMA_SQL}."initiative_delivery_daily"`)}
    `)) as unknown as TargetDaily[];

    const targetByKey = new Map(target.map((row) => [keyOf(row), row]));
    const gapByKey = new Map(gaps.map((row) => [keyOf(row), row]));

    const missing: string[] = [];
    const mismatches: string[] = [];
    let compared = 0;

    for (const row of daily) {
      const key = keyOf(row);
      const t = targetByKey.get(key);
      if (!t) {
        missing.push(key.replace(/\u0000/g, " | "));
        continue;
      }
      compared += 1;
      const gap = gapByKey.get(key);
      const label = key.replace(/\u0000/g, " | ");

      if (Number(t.done_count) !== Number(row.done_count)) mismatches.push(`${label} done_count ${row.done_count} -> ${t.done_count}`);
      if (Number(t.retry_count) !== Number(row.retry_count)) mismatches.push(`${label} retry_count ${row.retry_count} -> ${t.retry_count}`);
      if (!near(Number(t.sum_duration), Number(row.sum_duration))) mismatches.push(`${label} sum_duration ${row.sum_duration} -> ${t.sum_duration}`);
      if (!near(Number(t.sum_valid_duration), Number(row.sum_valid_duration))) mismatches.push(`${label} sum_valid_duration ${row.sum_valid_duration} -> ${t.sum_valid_duration}`);
      if (msOf(t.first_start_at) !== msOf(row.first_start_at)) mismatches.push(`${label} first_start_at ${row.first_start_at} -> ${t.first_start_at}`);
      if (msOf(t.last_submitted_at) !== msOf(row.last_submitted_at)) mismatches.push(`${label} last_submitted_at ${row.last_submitted_at} -> ${t.last_submitted_at}`);

      if (gap) {
        if (!near(Number(t.bache_seconds), Number(gap.bache_seconds))) mismatches.push(`${label} bache_seconds ${gap.bache_seconds} -> ${t.bache_seconds}`);
        if (Number(t.bache_count) !== Number(gap.bache_count)) mismatches.push(`${label} bache_count ${gap.bache_count} -> ${t.bache_count}`);
      }
    }

    console.log(`filas origen: daily=${daily.length} gaps=${gaps.length} · target=${target.length}`);
    console.log(`comparadas: ${compared} · faltantes en target: ${missing.length} · diferencias: ${mismatches.length}`);

    if (missing.length > 0) {
      console.log("FALTANTES (primeras 10):");
      for (const item of missing.slice(0, 10)) console.log(`  ${item}`);
    }
    if (mismatches.length > 0) {
      console.log("DIFERENCIAS (primeras 20):");
      for (const item of mismatches.slice(0, 20)) console.log(`  ${item}`);
    }

    const ok = missing.length === 0 && mismatches.length === 0;
    console.log(`AGGREGATE PARITY RESULT: ${ok ? "PASS — baches, tiempo y cantidad son 1:1" : "FAIL"}`);
    process.exitCode = ok ? 0 : 1;
  } finally {
    lite.close();
    await closeDrizzle().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error("AGGREGATE PARITY BLOCKED —", error instanceof Error ? error.message : error);
  process.exitCode = 2;
});
