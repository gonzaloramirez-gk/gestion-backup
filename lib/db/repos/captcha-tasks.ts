import { mutate, query, queryOne } from "../query";
import { captchaUnixToArtDate, type CaptchaTaskRaw } from "@/lib/domain/captcha";

export type CaptchaTaskRow = {
  id: string;
  phone_id: string | null;
  host: string | null;
  provider: string | null;
  completion_reason: string;
  completed_by: string;
  created_at: number | null;
  claimed_at: number | null;
  completed_at: number | null;
  art_date: string;
  fetched_at: string;
};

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

/** Upsert por PK: consulta primero qué ids ya están e inserta SOLO los
 * nuevos (las tareas completed son inmutables: nada que actualizar en el
 * histórico). Ahorra ~todas las escrituras en cada tick de 10 min. */
export async function upsertCaptchaTasks(
  tasks: CaptchaTaskRaw[],
  fetchedAt = new Date().toISOString(),
): Promise<{ received: number; inserted: number; skipped: number }> {
  const rows = tasks.map((task) => toRow(task, fetchedAt)).filter((row): row is CaptchaTaskRow => row !== null);
  if (rows.length === 0) return { received: tasks.length, inserted: 0, skipped: 0 };
  const ids = [...new Set(rows.map((row) => row.id))];
  const existing = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const found = await query<{ id: string }>(
      `SELECT id FROM captcha_tasks WHERE id IN (${chunk.map(() => "?").join(", ")})`,
      chunk,
    );
    for (const row of found) existing.add(row.id);
  }
  const fresh = rows.filter((row) => !existing.has(row.id));
  for (const row of fresh) {
    await mutate(
      `INSERT INTO captcha_tasks (id, phone_id, host, provider, completion_reason, completed_by, created_at, claimed_at, completed_at, art_date, fetched_at, raw_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      [
        row.id,
        row.phone_id,
        row.host,
        row.provider,
        row.completion_reason,
        row.completed_by,
        row.created_at,
        row.claimed_at,
        row.completed_at,
        row.art_date,
        row.fetched_at,
        "{}",
      ],
    );
  }
  return { received: tasks.length, inserted: fresh.length, skipped: rows.length - fresh.length };
}

/** Tareas crudas de un día ART (la UI agrega en memoria con el dominio puro). */
export async function listCaptchaTasksByDate(artDate: string): Promise<CaptchaTaskRow[]> {
  return query<CaptchaTaskRow>("SELECT * FROM captcha_tasks WHERE art_date = ? ORDER BY completed_at ASC", [artDate]);
}

/** Tareas crudas de un rango ART cerrado (para la cobertura de seguimiento). */
export async function listCaptchaTasksByRange(desde: string, hasta: string): Promise<CaptchaTaskRow[]> {
  return query<CaptchaTaskRow>(
    "SELECT * FROM captcha_tasks WHERE art_date >= ? AND art_date <= ? ORDER BY art_date ASC, completed_at ASC",
    [desde, hasta],
  );
}

/**
 * Tareas crudas de un rango ART limitadas a un conjunto de emails (`completed_by`).
 * Vista personal por célula: evita traer todo el proyecto. Chunked para no
 * acercarse al límite de parámetros de SQLite.
 */
export async function listCaptchaTasksByRangeForEmails(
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
    rows.push(
      ...(await query<CaptchaTaskRow>(
        `SELECT * FROM captcha_tasks
         WHERE art_date >= ? AND art_date <= ? AND LOWER(completed_by) IN (${chunk.map(() => "?").join(", ")})
         ORDER BY art_date ASC, completed_at ASC`,
        [desde, hasta, ...chunk],
      )),
    );
  }
  return rows.sort(
    (a, b) => a.art_date.localeCompare(b.art_date) || (a.completed_at ?? 0) - (b.completed_at ?? 0),
  );
}

export async function countCaptchaTasksByDate(artDate: string): Promise<number> {
  const row = await queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM captcha_tasks WHERE art_date = ?", [
    artDate,
  ]);
  return row?.count ?? 0;
}
