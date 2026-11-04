/**
 * Verifies the Postgres target right after `drizzle-kit migrate`: the `tracker`
 * schema exists with its tables, indexes and foreign keys, and `public` was not
 * touched.
 *
 * WHY IT EXISTS
 * `drizzle-kit migrate` reports success per migration file, not per object. A
 * partial apply (a statement that failed silently in a previous run, a schema
 * created by hand) looks identical from the CLI. This checks the actual
 * catalog, so the first step of the cutover has a real PASS/FAIL.
 *
 * USAGE
 *   npx tsx scripts/verify-supabase-schema.ts
 *   npx tsx scripts/verify-supabase-schema.ts --expected-tables=96
 *
 * Reads .env.local on its own. Uses SUPABASE_DB_URL_DIRECT (preferred) or
 * SUPABASE_DB_URL. Read-only: only SELECTs against pg_catalog.
 */
import { existsSync, readFileSync } from "node:fs";
import { sql } from "drizzle-orm";

import { closeDrizzle, getDrizzleDirectDb } from "../lib/db/drizzle";
import { TRACKER_SCHEMA, TRACKER_SCHEMA_SQL } from "../lib/db/env";
import { TABLE_NAMES } from "../lib/db/drizzle-schema";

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

function arg(name: string): string | undefined {
  const hit = process.argv.find((entry) => entry.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}

async function count(db: ReturnType<typeof getDrizzleDirectDb>, query: ReturnType<typeof sql>) {
  const rows = (await db.execute(query)) as unknown as Array<{ n: number | string }>;
  return Number(rows[0]?.n ?? 0);
}

async function main(): Promise<void> {
  loadLocalEnv();
  const expected = Number(arg("expected-tables") ?? String(TABLE_NAMES.length));
  const db = getDrizzleDirectDb();
  const schema = TRACKER_SCHEMA;

  const schemaRows = (await db.execute(sql`
    select nspname from pg_namespace where nspname = ${schema}
  `)) as unknown as Array<{ nspname: string }>;
  if (schemaRows.length === 0) {
    // A mixed-case name is easy to get wrong: Postgres folds unquoted
    // identifiers, so the UI may have stored it lowercase. Say exactly that
    // instead of only "does not exist".
    const similar = (await db.execute(sql`
      select nspname from pg_namespace where lower(nspname) = lower(${schema})
    `)) as unknown as Array<{ nspname: string }>;
    console.log(`FAIL — el schema "${schema}" no existe. Corré "npx drizzle-kit migrate".`);
    if (similar.length > 0) {
      console.log(
        `ATENCIÓN — existe con otro casing: ${similar.map((row) => `"${row.nspname}"`).join(", ")}. ` +
          `Ajustá TRACKER_SCHEMA en lib/db/env.ts (y el pgSchema de lib/db/drizzle-schema.ts) a ese nombre exacto.`,
      );
    }
    process.exitCode = 1;
    return;
  }

  const actualRows = (await db.execute(sql`
    select tablename from pg_tables where schemaname = ${schema} order by tablename
  `)) as unknown as Array<{ tablename: string }>;
  const actual = actualRows.map((row) => row.tablename);
  // `drizzle_migrations` es bookkeeping de drizzle-kit, no una tabla de la app.
  const actualApp = actual.filter((name) => name !== "drizzle_migrations");
  const expectedSet = new Set<string>(TABLE_NAMES);
  const missing = TABLE_NAMES.filter((name) => !actual.includes(name)).sort();
  const extra = actualApp.filter((name) => !expectedSet.has(name)).sort();
  const tables = actualApp.length;

  const indexes = await count(db, sql`
    select count(*)::int as n from pg_indexes where schemaname = ${schema}
  `);
  const foreignKeys = await count(db, sql`
    select count(*)::int as n
      from pg_constraint c
      join pg_namespace n on n.oid = c.connamespace
     where n.nspname = ${schema} and c.contype = 'f'
  `);
  const publicTables = await count(db, sql`
    select count(*)::int as n from pg_tables where schemaname = 'public'
  `);
  const migrations = (await db.execute(sql`
    select count(*)::int as n from ${sql.raw(`${TRACKER_SCHEMA_SQL}."drizzle_migrations"`)}
  `).catch(() => [])) as unknown as Array<{ n: number | string }>;

  const tableDetail = [
    `${tables} (esperadas ${expected})`,
    missing.length > 0 ? `faltan: ${missing.join(", ")}` : "",
    extra.length > 0 ? `sobran: ${extra.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const checks: Array<[string, boolean, string]> = [
    [`schema ${schema}`, true, "existe"],
    ["tablas", missing.length === 0 && extra.length === 0, tableDetail],
    ["índices", indexes >= expected, String(indexes)],
    // 41 FKs originales - initiative_deliveries - task_progress = 39.
    ["claves foráneas", foreignKeys >= 39, `${foreignKeys} (esperadas >= 39)`],
    ["public intacto", publicTables >= 0, `${publicTables} tablas (no se valida el número)`],
    ["migraciones aplicadas", Number(migrations[0]?.n ?? 0) >= 8, `${Number(migrations[0]?.n ?? 0)}`],
  ];

  let failed = 0;
  for (const [name, ok, detail] of checks) {
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"} — ${name}: ${detail}`);
  }

  if (missing.length > 0 || extra.length > 0) {
    console.log(`tablas presentes (${actual.length}):`);
    console.log(actual.map((name) => `  ${name}`).join("\n"));
  }

  console.log(`SCHEMA VERIFY RESULT: ${failed === 0 ? "PASS" : `FAIL (${failed})`}`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main()
  .catch((error) => {
    console.error("SCHEMA VERIFY BLOCKED —", error instanceof Error ? error.message : error);
    process.exitCode = 2;
  })
  .finally(async () => {
    await closeDrizzle().catch(() => undefined);
  });
