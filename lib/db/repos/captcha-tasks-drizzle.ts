/**
 * Captcha tasks repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/captcha-tasks.ts (migration 098): one row
 * per external `task.id`, `art_date` derived from `completed_at` with
 * `claimed_at` as fallback. `created_at`/`claimed_at`/`completed_at` are the
 * provider's float epoch seconds, so they map to `double precision` and come
 * back as numbers on both engines. The libsql functions stay the live path —
 * nothing here is called by production code yet (see lib/db/driver.ts).
 *
 * ORDERING (explicit dialect decision): SQLite sorts NULLs FIRST on ASC,
 * Postgres sorts them LAST by default. The libsql queries order by
 * `completed_at ASC`, i.e. pending rows (NULL completion) come first, so the
 * Drizzle path pins `NULLS FIRST` to keep the same row order.
 *
 * ROW SHAPE: the libsql `SELECT *` also leaks the internal `raw_json` column,
 * which no caller reads and which is absent from the exported `CaptchaTaskRow`
 * contract; the Drizzle mapper returns exactly that contract.
 */
import { and, asc, count, eq, gte, inArray, lte, sql } from "drizzle-orm";

import { captchaUnixToArtDate, type CaptchaTaskRaw } from "@/lib/domain/captcha";

import { getDrizzleDb } from "../drizzle";
import { captchaTasks } from "../drizzle-schema";
import type { CaptchaTaskRow } from "./captcha-tasks";
import { normalizeRowTimestamps } from "./normalize-row";

type CaptchaTaskDbRow = typeof captchaTasks.$inferSelect;

function toRow(raw: CaptchaTaskRaw, fetchedAt: string): CaptchaTaskRow | null {
  if (!raw.id) return null;
  const artDate =
    captchaUnixToArtDate(raw.completed_at ?? null) ?? captchaUnixToArtDate(raw.claimed_at ?? null) ?? "";
  return {
    id: raw.id,
    phone_id: raw.phone_id ?? null,
    host: raw.host ?? null,
    provider: raw.provider ?? null,
    completion_reason: (raw.completion_reason ?? "unknown").trim().toLowerCase() || "unknown",
    completed_by: (raw.completed_by ?? "").trim().toLowerCase(),
    created_at: typeof raw.created_at === "number" ? raw.created_at : null,
    claimed_at: typeof raw.claimed_at === "number" ? raw.claimed_at : null,
    completed_at: typeof raw.completed_at === "number" ? raw.completed_at : null,
    art_date: artDate,
    fetched_at: fetchedAt,
  };
}

function toCaptchaTaskRow(row: CaptchaTaskDbRow): CaptchaTaskRow {
  return normalizeRowTimestamps({
    id: row.id,
    phone_id: row.phoneId,
    host: row.host,
    provider: row.provider,
    completion_reason: row.completionReason,
    completed_by: row.completedBy,
    created_at: row.createdAt === null ? null : Number(row.createdAt),
    claimed_at: row.claimedAt === null ? null : Number(row.claimedAt),
    completed_at: row.completedAt === null ? null : Number(row.completedAt),
    art_date: row.artDate,
    fetched_at: row.fetchedAt,
  });
}

function insertValues(row: CaptchaTaskRow) {
  return {
    id: row.id,
    phoneId: row.phone_id,
    host: row.host,
    provider: row.provider,
    completionReason: row.completion_reason,
    completedBy: row.completed_by,
    createdAt: row.created_at,
    claimedAt: row.claimed_at,
    completedAt: row.completed_at,
    artDate: row.art_date,
    fetchedAt: row.fetched_at,
    rawJson: "{}",
  };
}

/**
 * Upsert por PK: consulta primero qué ids ya están e inserta SOLO los nuevos
 * (las tareas completed son inmutables: nada que actualizar en el histórico).
 *
 * Same read-then-write contract as the libsql original, including the returned
 * counters: `inserted` is the size of the pre-computed fresh set (not the row
 * count Postgres reports), so a duplicate id inside one call counts the same
 * way it does on libsql. The writes are batched in chunks of 500 — an
 * efficiency change only; `onConflictDoNothing` on the PK keeps the same
 * idempotency guarantee.
 */
export async function upsertCaptchaTasksDrizzle(
  tasks: CaptchaTaskRaw[],
  fetchedAt = new Date().toISOString(),
): Promise<{ received: number; inserted: number; skipped: number }> {
  const rows = tasks
    .map((task) => toRow(task, fetchedAt))
    .filter((row): row is CaptchaTaskRow => row !== null);
  if (rows.length === 0) return { received: tasks.length, inserted: 0, skipped: 0 };
  const db = getDrizzleDb();
  const ids = [...new Set(rows.map((row) => row.id))];
  const existing = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const found = await db.select({ id: captchaTasks.id }).from(captchaTasks).where(inArray(captchaTasks.id, chunk));
    for (const row of found) existing.add(row.id);
  }
  const fresh = rows.filter((row) => !existing.has(row.id));
  for (let i = 0; i < fresh.length; i += 500) {
    await db
      .insert(captchaTasks)
      .values(fresh.slice(i, i + 500).map(insertValues))
      .onConflictDoNothing({ target: captchaTasks.id });
  }
  return { received: tasks.length, inserted: fresh.length, skipped: rows.length - fresh.length };
}

/** Tareas crudas de un día ART (la UI agrega en memoria con el dominio puro). */
export async function listCaptchaTasksByDateDrizzle(artDate: string): Promise<CaptchaTaskRow[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(captchaTasks)
    .where(eq(captchaTasks.artDate, artDate))
    .orderBy(sql`${captchaTasks.completedAt} asc nulls first`);
  return rows.map(toCaptchaTaskRow);
}

/** Tareas crudas de un rango ART cerrado (para la cobertura de seguimiento). */
export async function listCaptchaTasksByRangeDrizzle(desde: string, hasta: string): Promise<CaptchaTaskRow[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(captchaTasks)
    .where(and(gte(captchaTasks.artDate, desde), lte(captchaTasks.artDate, hasta)))
    .orderBy(asc(captchaTasks.artDate), sql`${captchaTasks.completedAt} asc nulls first`);
  return rows.map(toCaptchaTaskRow);
}

export async function countCaptchaTasksByDateDrizzle(artDate: string): Promise<number> {
  const rows = await getDrizzleDb()
    .select({ n: count() })
    .from(captchaTasks)
    .where(eq(captchaTasks.artDate, artDate));
  return Number(rows[0]?.n ?? 0);
}

/**
 * Raw tasks of a closed ART range filtered by the completing emails — the
 * "my captchas" view. Emails are trimmed/lowercased and deduped exactly like
 * libsql (the column is stored lowercase), and the IN is chunked at 400 to stay
 * under Postgres's bind-parameter limit on a big roster.
 *
 * `LOWER(completed_by)` as the comparison keeps the same semantics if a legacy
 * row slipped in with mixed case.
 */
export async function listCaptchaTasksByRangeForEmailsDrizzle(
  desde: string,
  hasta: string,
  emails: string[],
): Promise<CaptchaTaskRow[]> {
  const keys = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter((key) => key.length > 0))];
  if (keys.length === 0) return [];
  const CHUNK = 400;
  const rows: CaptchaTaskRow[] = [];
  for (let i = 0; i < keys.length; i += CHUNK) {
    const chunk = keys.slice(i, i + CHUNK);
    const chunkRows = await getDrizzleDb()
      .select()
      .from(captchaTasks)
      .where(
        and(
          gte(captchaTasks.artDate, desde),
          lte(captchaTasks.artDate, hasta),
          inArray(sql`lower(${captchaTasks.completedBy})`, chunk),
        ),
      )
      .orderBy(asc(captchaTasks.artDate), sql`${captchaTasks.completedAt} asc nulls first`);
    rows.push(...chunkRows.map(toCaptchaTaskRow));
  }
  return rows;
}
