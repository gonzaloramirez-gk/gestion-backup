import { mutate, query } from "../query";

export function normalizeCaptchaEmail(email: string): string {
  return (email ?? "").trim().toLowerCase();
}

/** Mapa email normalizado → person_id (solo los vinculados a mano). */
export async function getCaptchaEmailLinksMap(emails: string[]): Promise<Map<string, string>> {
  const keys = [...new Set(emails.map(normalizeCaptchaEmail).filter((key) => key.length > 0))];
  const result = new Map<string, string>();
  if (keys.length === 0) return result;
  const rows = await query<{ email: string; person_id: string }>(
    `SELECT email, person_id FROM captcha_email_links WHERE email IN (${keys.map(() => "?").join(", ")})`,
    keys,
  );
  for (const row of rows) {
    if (!result.has(row.email)) result.set(row.email, row.person_id);
  }
  return result;
}

export async function upsertCaptchaEmailLink(
  email: string,
  personId: string,
  createdBy: string | null,
): Promise<void> {
  const key = normalizeCaptchaEmail(email);
  const now = new Date().toISOString();
  await mutate(
    `INSERT INTO captcha_email_links (email, person_id, created_by, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (email) DO UPDATE SET person_id = excluded.person_id, created_by = excluded.created_by, created_at = excluded.created_at`,
    [key, personId, createdBy, now],
  );
}

export async function deleteCaptchaEmailLink(email: string): Promise<void> {
  const key = normalizeCaptchaEmail(email);
  if (!key) return;
  await mutate("DELETE FROM captcha_email_links WHERE email = ?", [key]);
}

/** Todos los vínculos manuales (para la cobertura de seguimiento). */
export async function listCaptchaEmailLinks(): Promise<Array<{ email: string; personId: string }>> {
  const rows = await query<{ email: string; person_id: string }>(
    "SELECT email, person_id FROM captcha_email_links",
  );
  return rows.map((row) => ({ email: row.email, personId: row.person_id }));
}

/** personId por email corporativo (people.google_email, case-insensitive). */
export async function getPersonIdsByEmails(emails: string[]): Promise<Map<string, string>> {
  const keys = [...new Set(emails.map(normalizeCaptchaEmail).filter((key) => key.length > 0))];
  const result = new Map<string, string>();
  if (keys.length === 0) return result;
  const rows = await query<{ id: string; google_email: string }>(
    `SELECT id, google_email FROM people WHERE LOWER(google_email) IN (${keys.map(() => "?").join(", ")})`,
    keys,
  );
  for (const row of rows) {
    const lowered = row.google_email.toLowerCase();
    if (!result.has(lowered)) result.set(lowered, row.id);
  }
  return result;
}
