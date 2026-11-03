/**
 * Platform transport probe — decides whether reading `get_task_times_from_schema`
 * by SQL produces the SAME `event_id`s as the current HTTP (PostgREST) call.
 *
 * WHY IT EXISTS: `event_id` is a hash of the timestamp STRINGS the transport
 * returns, and PostgREST and postgres.js format a timestamptz differently. If
 * they differ, switching transports re-inserts every delivery with a new id
 * (duplicate history). This probe answers it with real data, without writing
 * anything: it fetches the same window both ways, maps both with the real
 * `normalizeDeliveredTaskRow`, and compares the resulting ids.
 *
 * It runs in the VPS worker console, using the env that is already there.
 *
 * USAGE
 *   # comparación HTTP vs SQL (necesita SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_DB_URL)
 *   npx tsx scripts/platform-transport-probe.ts --schema=<uuid> --date=2026-10-28
 *   npx tsx scripts/platform-transport-probe.ts --schema=<uuid> --date=2026-10-28 --start=08:00 --end=18:00
 *   npx tsx scripts/platform-transport-probe.ts --schema=<uuid> --date=2026-10-28 --rows
 *
 *   # ¿alguna justificación apunta a una tarea de plataforma en los últimos N días?
 *   # (corre contra TURSO / data/tracker.db, NO contra Supabase: eso todavía no existe)
 *   npx tsx scripts/platform-transport-probe.ts --justifications --days=2
 *
 * Exit codes: 0 = idénticos, 1 = difieren, 2 = bloqueado (falta env).
 */
import { existsSync, readFileSync } from "node:fs";

import { createClient } from "@libsql/client";
import { sql } from "drizzle-orm";

import { getDrizzleDb, closeDrizzle } from "../lib/db/drizzle";
import {
  SUPABASE_RPC_FUNCTION,
  normalizeDeliveredTaskRow,
  type TaskTimesFromSchemaRow,
} from "../lib/services/supabase-sync";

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

function arg(name: string, fallback?: string): string | undefined {
  const hit = process.argv.find((entry) => entry.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const next = process.argv[index + 1];
  return next !== undefined && !next.startsWith("--") ? next : "";
}

const HAS_TIMESTAMP = (value: unknown): value is Date => value instanceof Date;

/** Both transports must produce the same STRING for the hash to match. */
function timestampStrings(row: Record<string, unknown>): { captured: string; completed: string } {
  const read = (value: unknown): string => {
    if (HAS_TIMESTAMP(value)) return value.toISOString();
    return String(value ?? "");
  };
  return { captured: read(row.captured_at), completed: read(row.completed_at) };
}

async function viaHttp(input: { url: string; key: string; schemaId: string; date: string; start: string; end: string }) {
  const response = await fetch(`${input.url.replace(/\/$/, "")}/rest/v1/rpc/${SUPABASE_RPC_FUNCTION}`, {
    method: "POST",
    headers: {
      apikey: input.key,
      Authorization: `Bearer ${input.key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      p_schema_id: input.schemaId,
      p_date: input.date,
      p_start_time: input.start,
      p_end_time: input.end,
    }),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  return (await response.json()) as Record<string, unknown>[];
}

async function viaSql(input: { schemaId: string; date: string; start: string; end: string }) {
  const rows = await getDrizzleDb().execute(sql`
    select * from public.get_task_times_from_schema(
      ${input.schemaId}::uuid,
      ${input.date}::date,
      ${input.start}::time,
      ${input.end}::time
    )
  `);
  return rows as unknown as Record<string, unknown>[];
}

function idsOf(rows: Record<string, unknown>[], schemaId: string): Map<number, Record<string, unknown>> {
  const out = new Map<number, Record<string, unknown>>();
  for (const row of rows) {
    const mapped = normalizeDeliveredTaskRow(row as unknown as TaskTimesFromSchemaRow, schemaId);
    if (!mapped) continue;
    out.set(mapped.event_id, row);
  }
  return out;
}

async function main(): Promise<void> {
  loadLocalEnv();

  const days = Number(arg("days", "2"));

  // --- Modo justificaciones (fuente libsql, NO Supabase) ---------------------
  if (process.argv.includes("--justifications")) {
    const url = process.env.TURSO_DATABASE_URL ?? `file:${process.cwd()}/data/tracker.db`;
    const lite = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });
    try {
      const result = await lite.execute({
        sql: `SELECT COUNT(*) AS n FROM gap_justifications
              WHERE task_id LIKE 'supabase-task-%'
                AND gap_date >= date('now', ?)`,
        args: [`-${days} day`],
      });
      const n = Number((result.rows[0] as { n?: unknown } | undefined)?.n ?? 0);
      console.log(`JUSTIFICACIONES de plataforma en los últimos ${days} día(s): ${n} (fuente: ${url.startsWith("file:") ? "data/tracker.db" : "Turso"})`);
      console.log(n === 0 ? "PASS — el re-key de la ventana de solape no las tocaría." : "ATENCIÓN — re-keyear esas tareas las dejaría huérfanas.");
      process.exit(n === 0 ? 0 : 1);
    } finally {
      lite.close();
    }
  }

  // --- Modo transporte ------------------------------------------------------
  const schemaId = arg("schema");
  const date = arg("date");
  const start = arg("start", "08:00")!;
  const end = arg("end", "18:00")!;
  const showRows = process.argv.includes("--rows");
  if (!schemaId || !date) {
    console.error("BLOCKED — faltan --schema=<uuid> y --date=YYYY-MM-DD.");
    process.exit(2);
  }
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.error("BLOCKED — faltan SUPABASE_URL y/o SUPABASE_SERVICE_ROLE_KEY (los usa el worker hoy).");
    process.exit(2);
  }
  if (!process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error(
      "BLOCKED — falta SUPABASE_DB_URL para probar el camino SQL. Agregala en Dokploy " +
        "(Supabase → Connect → Session/Direct connection). El camino HTTP ya funciona con las claves actuales.",
    );
    process.exit(2);
  }

  console.log(`TRANSPORT PROBE — schema=${schemaId} date=${date} window=${start}..${end}`);
  const httpRows = await viaHttp({ url: supabaseUrl, key: serviceKey, schemaId, date, start, end });
  const sqlRows = await viaSql({ schemaId, date, start, end });
  console.log(`filas: http=${httpRows.length} sql=${sqlRows.length}`);

  const httpIds = idsOf(httpRows, schemaId);
  const sqlIds = idsOf(sqlRows, schemaId);
  const onlyHttp = [...httpIds.keys()].filter((id) => !sqlIds.has(id));
  const onlySql = [...sqlIds.keys()].filter((id) => !httpIds.has(id));
  console.log(`event_id: http=${httpIds.size} sql=${sqlIds.size} onlyHttp=${onlyHttp.length} onlySql=${onlySql.length}`);

  if (showRows && httpRows.length > 0 && sqlRows.length > 0) {
    const firstHttp = httpRows[0]!;
    const firstSql = sqlRows[0]!;
    console.log("primer fila HTTP:", JSON.stringify(timestampStrings(firstHttp)));
    console.log("primer fila SQL :", JSON.stringify(timestampStrings(firstSql)));
    console.log("http raw:", JSON.stringify(firstHttp).slice(0, 400));
    console.log("sql  raw:", JSON.stringify(firstSql).slice(0, 400));
  }

  await closeDrizzle();
  if (onlyHttp.length === 0 && onlySql.length === 0) {
    console.log("TRANSPORT PROBE RESULT: PASS — los dos transportes producen los mismos event_id.");
    process.exit(0);
  }
  console.log("TRANSPORT PROBE RESULT: FAIL — los ids difieren; cambiar de transporte duplicaría el solape.");
  process.exit(1);
}

main().catch(async (error) => {
  console.error("BLOCKED —", error instanceof Error ? error.message : error);
  await closeDrizzle().catch(() => undefined);
  process.exit(2);
});
