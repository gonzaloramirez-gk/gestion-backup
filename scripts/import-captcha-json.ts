/**
 * Importador local de captcha (solo dev/probe, sin subir nada).
 *
 * Uso:
 *   npx tsx scripts/import-captcha-json.ts --file=D:\Descargas\Trabajo\completed.json
 *
 * Lee el JSON `{ tasks: [...] }`, aplica la migración pendiente vía getDb(),
 * hace upsert por id (solo lo nuevo) y muestra el resumen del día:
 * totales por motivo + top completed. Opera sobre la BD LOCAL
 * (data/tracker.db) salvo que TURSO_DATABASE_URL esté seteado.
 */
import { readFileSync } from "node:fs";

import { getDb } from "../lib/db/connection";
import { countCaptchaTasksByDate, listCaptchaTasksByDate, upsertCaptchaTasks } from "../lib/db/repos/captcha-tasks";
import { aggregateCaptchaUserDay } from "../lib/domain/captcha";

const FILE_ARG = process.argv.find((a) => a.startsWith("--file="))?.slice("--file=".length);

async function main(): Promise<void> {
  if (!FILE_ARG) {
    console.error("[captcha-import] Falta --file=/ruta/completed.json");
    process.exit(1);
  }
  const parsed = JSON.parse(readFileSync(FILE_ARG, "utf8")) as { tasks?: Array<Record<string, unknown>> };
  const tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
  await getDb();
  const result = await upsertCaptchaTasks(
    tasks as unknown as Parameters<typeof upsertCaptchaTasks>[0],
    new Date().toISOString(),
  );
  console.log(`[captcha-import] recibidas=${result.received} nuevas=${result.inserted} ya_estaban=${result.skipped}`);

  const dates = new Set<string>();
  for (const row of await listCaptchaTasksByDate("2026-10-07")) dates.add(row.art_date);
  void dates;
  const day = "2026-10-07";
  const count = await countCaptchaTasksByDate(day);
  const rows = await listCaptchaTasksByDate(day);
  const stats = aggregateCaptchaUserDay(
    rows.map((row) => ({
      id: row.id,
      phone_id: row.phone_id,
      host: row.host,
      provider: row.provider,
      completion_reason: row.completion_reason,
      completed_by: row.completed_by,
      created_at: row.created_at ?? 0,
      claimed_at: row.claimed_at,
      completed_at: row.completed_at,
    })),
  );
  const byReason = new Map<string, number>();
  for (const row of rows) byReason.set(row.completion_reason, (byReason.get(row.completion_reason) ?? 0) + 1);
  console.log(`[captcha-import] día=${day} en_bd=${count} motivos=${JSON.stringify([...byReason])}`);
  const top = [...stats].sort((a, b) => b.completed - a.completed).slice(0, 5);
  for (const entry of top) {
    console.log(
      `  - ${entry.email}: taken=${entry.taken} completed=${entry.completed} banned=${entry.banned} timedOut=${entry.timedOut} first=${entry.firstSeenIso}`,
    );
  }
  process.exit(0);
}

main().catch((error) => {
  console.error("[captcha-import] fatal:", error instanceof Error ? error.message : error);
  process.exit(1);
});
