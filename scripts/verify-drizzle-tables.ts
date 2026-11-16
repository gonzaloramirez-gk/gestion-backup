/**
 * Post-push check: every table in TABLE_NAMES must exist in the target
 * Postgres under the `tracker` schema (the only namespace this project owns).
 * Reports table NAMES only — never
 * values or secrets. Exit 0 = all present, 1 = missing tables.
 */
import { readFileSync } from "node:fs";
import postgres from "postgres";

import { TABLE_NAMES } from "../lib/db/drizzle-schema";
import { TRACKER_SCHEMA } from "../lib/db/env";

function loadLocalEnv(): void {
  let raw: string;
  try {
    raw = readFileSync(".env.local", "utf8");
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const i = trimmed.indexOf("=");
    if (i === -1) continue;
    const key = trimmed.slice(0, i).trim();
    if (process.env[key] !== undefined) continue;
    process.env[key] = trimmed
      .slice(i + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  const url = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
  if (!url) {
    console.error("BLOCKED — missing SUPABASE_DB_URL or DATABASE_URL in .env.local");
    process.exit(2);
  }
  const client = postgres(url, { prepare: false });
  try {
    const rows = await client<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema::text = ${TRACKER_SCHEMA} AND table_type = 'BASE TABLE'
      ORDER BY table_name`;
    const present = new Set(rows.map((r) => r.table_name));
    const missing = TABLE_NAMES.filter((t) => !present.has(t));
    console.log(`TABLES IN DB: ${present.size}`);
    console.log(`EXPECTED: ${TABLE_NAMES.length}`);
    for (const t of TABLE_NAMES) {
      console.log(`${present.has(t) ? "PASS" : "FAIL"} — table ${t}`);
    }
    if (missing.length > 0) {
      console.error(`VERIFY-TABLES RESULT: FAIL — missing: ${missing.join(", ")}`);
      process.exit(1);
    }
    console.log("VERIFY-TABLES RESULT: PASS");
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error("VERIFY-TABLES RESULT: FAIL —", error instanceof Error ? error.message : error);
  process.exit(1);
});
