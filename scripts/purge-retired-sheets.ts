/**
 * Purga las planillas RETIRADAS del tracker.
 *
 * WHY: el sync de planillas se reduce a Shipping e IgnaWeb. Las demás
 * (M6, catálogo, mirror, 1688, etc.) ya no se sincronizan; sus filas en
 * `tasks` y en las tablas `task_sheet_*` solo ocupan espacio y ensucian los
 * reportes.
 *
 * SEGURIDAD
 * - DRY RUN por defecto: lista qué borraría y no toca nada.
 * - `--apply` es obligatorio para escribir.
 * - Solo toca tareas con `sheet_url` no vacío cuyo título NO esté en la
 *   lista de conservadas (`--keep=Shipping,IgnaWeb`). Las tareas manuales
 *   (sin planilla) no se tocan.
 * - Borra en orden hijo → padre dentro de una transacción.
 *
 * USO
 *   DB_DRIVER=supabase SUPABASE_DB_URL=... npx tsx scripts/purge-retired-sheets.ts
 *   DB_DRIVER=supabase SUPABASE_DB_URL=... npx tsx scripts/purge-retired-sheets.ts --apply
 *   npx tsx scripts/purge-retired-sheets.ts --keep=Shipping,IgnaWeb,OTRA --apply
 */
import { sql } from "drizzle-orm";

import { closeDrizzle, getDrizzleDb } from "../lib/db/drizzle";
import { TRACKER_SCHEMA_SQL } from "../lib/db/env";

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((entry) => entry.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const KEEP = arg("keep", "Shipping,IgnaWeb")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const APPLY = process.argv.includes("--apply");

const CHILD_TABLES = [
  "task_sheet_rows",
  "task_sheet_members",
  "task_sheet_derived",
  "task_day_first_rows",
  "task_hourly_starts",
  "task_daily_stats",
  "task_goals",
  "task_recompute_queue",
] as const;

async function main(): Promise<void> {
  const db = getDrizzleDb();
  // Los nombres salen de constantes de este archivo, nunca de input del usuario.
  const table = (name: string) => sql.raw(`${TRACKER_SCHEMA_SQL}."${name}"`);
  // `all(${KEEP})` no funciona en Postgres: Drizzle expande el array como una
  // tupla ($1, $2) y `<> all(tupla)` es inválido. Un NOT IN con placeholders
  // explícitos es equivalente y funciona igual en los dos motores.
  const keepValues = sql.join(KEEP.map((value) => sql`${value}`), sql`, `);
  const keepPredicate = KEEP.length > 0 ? sql`title not in (${keepValues})` : sql`true`;

  const retired = (await db.execute(sql`
    select id, title, sheet_url
      from ${table("tasks")}
     where coalesce(sheet_url, '') <> ''
       and ${keepPredicate}
     order by title
  `)) as unknown as Array<{ id: string; title: string; sheet_url: string }>;

  if (retired.length === 0) {
    console.log(`Nada que purgar. Conservadas: ${KEEP.join(", ")}`);
    return;
  }

  console.log(`Planillas retiradas (${retired.length}):`);
  for (const row of retired) console.log(`  ${row.title} (${row.id})`);

  const ids = retired.map((row) => row.id);
  const idList = sql.join(ids.map((id) => sql`${id}`), sql`, `);

  for (const child of CHILD_TABLES) {
    const rows = (await db.execute(sql`
      select count(*)::int as n from ${table(child)} where task_id in (${idList})
    `)) as unknown as Array<{ n: number }>;
    console.log(`  ${child}: ${Number(rows[0]?.n ?? 0)} filas`);
  }

  if (!APPLY) {
    console.log("DRY RUN — nada borrado. Repetí con --apply para ejecutar.");
    return;
  }

  await db.transaction(async (tx) => {
    for (const child of CHILD_TABLES) {
      await tx.execute(sql`delete from ${table(child)} where task_id in (${idList})`);
    }
    await tx.execute(sql`delete from ${table("tasks")} where id in (${idList})`);
  });

  console.log(`PURGA OK — ${retired.length} planilla(s) y sus filas eliminadas.`);
}

main()
  .catch((error) => {
    console.error("PURGA BLOCKED —", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDrizzle().catch(() => undefined);
  });
