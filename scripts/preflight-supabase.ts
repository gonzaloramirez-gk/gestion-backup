/**
 * Preflight READ-ONLY de la conexión a Supabase.
 *
 * Responde tres cosas sin escribir nada:
 *   1. ¿La conexión funciona? (base, usuario, versión)
 *   2. ¿Existe el schema destino y cuántas tablas tiene?
 *   3. ¿Qué hay en `public`, para tener la foto "antes" y confirmar que el
 *      tracker no vive ahí?
 *
 * No ejecuta DDL, DML ni transacciones de escritura.
 *
 * USO
 *   npx tsx scripts/preflight-supabase.ts
 */
import { existsSync, readFileSync } from "node:fs";

import { sql } from "drizzle-orm";

import { closeDrizzle, getDrizzleDirectDb } from "../lib/db/drizzle";
import { TRACKER_SCHEMA } from "../lib/db/env";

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

async function main(): Promise<void> {
  loadLocalEnv();
  const db = getDrizzleDirectDb();

  const who = (await db.execute(sql`
    select current_database() as database, current_user as usuario,
           current_setting('server_version') as version
  `)) as unknown as Array<{ database: string; usuario: string; version: string }>;
  const info = who[0]!;
  console.log(`CONEXIÓN: OK — base=${info.database} usuario=${info.usuario} postgres=${info.version}`);

  const schemas = (await db.execute(sql`
    select nspname from pg_namespace
     where nspname in ('public', ${TRACKER_SCHEMA}, lower(${TRACKER_SCHEMA}))
     order by nspname
  `)) as unknown as Array<{ nspname: string }>;
  console.log(`SCHEMAS: ${schemas.map((row) => row.nspname).join(", ") || "(ninguno)"}`);

  const counts = (await db.execute(sql`
    select schemaname, count(*)::int as tablas
      from pg_tables
     where schemaname in ('public', ${TRACKER_SCHEMA}, lower(${TRACKER_SCHEMA}))
     group by schemaname
     order by schemaname
  `)) as unknown as Array<{ schemaname: string; tablas: number }>;
  const targetTables = counts.find((row) => row.schemaname === TRACKER_SCHEMA)?.tablas ?? 0;
  const publicCount = counts.find((row) => row.schemaname === "public")?.tablas ?? 0;
  console.log(`  ${TRACKER_SCHEMA}: ${targetTables} tabla(s)`);
  console.log(`  public: ${publicCount} tabla(s)`);

  const targetExists = schemas.some((row) => row.nspname === TRACKER_SCHEMA);
  if (!targetExists) {
    const similar = schemas.filter((row) => row.nspname !== "public").map((row) => `"${row.nspname}"`);
    console.log(
      similar.length > 0
        ? `AVISO: existe con otro casing: ${similar.join(", ")}. Ajustá TRACKER_SCHEMA.`
        : `AVISO: el schema "${TRACKER_SCHEMA}" no existe todavía (lo crea drizzle-kit migrate).`,
    );
  }

  const migrations = (await db.execute(sql`
    select to_regclass(${`"${TRACKER_SCHEMA}"."drizzle_migrations"`}) is not null as presente
  `)) as unknown as Array<{ presente: boolean }>;
  console.log(`MIGRACIONES: ${migrations[0]?.presente ? "tabla de control presente" : "sin aplicar"}`);

  const publicTables = (await db.execute(sql`
    select tablename from pg_tables where schemaname = 'public' order by tablename
  `)) as unknown as Array<{ tablename: string }>;
  console.log(`PUBLIC — detalle (no se toca):`);
  for (const row of publicTables.slice(0, 25)) console.log(`  ${row.tablename}`);
  if (publicTables.length > 25) console.log(`  … y ${publicTables.length - 25} más`);

  console.log("PREFLIGHT RESULT: OK (solo lectura, nada modificado)");
}

main()
  .catch((error) => {
    console.error("PREFLIGHT BLOCKED —", error instanceof Error ? error.message : error);
    process.exitCode = 2;
  })
  .finally(async () => {
    await closeDrizzle().catch(() => undefined);
  });
