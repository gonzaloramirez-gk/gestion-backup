/**
 * Captcha email links repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/captcha-links.ts: the manual email -> person
 * link keyed by the normalized email (099), plus the automatic match against
 * `people.google_email`. The libsql functions stay the live path — nothing here
 * is called by production code yet (see lib/db/driver.ts).
 *
 * `normalizeCaptchaEmail` is mirrored locally instead of imported from the
 * libsql sibling: a runtime import from a *-drizzle.ts module to its libsql
 * repo is a driver-boundary crossing
 * (tests/db-driver-boundaries.test.ts), and this one is a 1-line pure
 * normalizer, so keeping it here adds no DB edge and no behavior of its own.
 */
import { eq, inArray, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { profiles } from "../auth-custom-schema";
import { captchaEmailLinks, people } from "../drizzle-schema";

/** Normalized email key (trim + lowercase), same rule as the libsql repo. */
function normalizeEmail(email: string): string {
  return (email ?? "").trim().toLowerCase();
}

/** Mapa email normalizado → person_id (solo los vinculados a mano). */
export async function getCaptchaEmailLinksMapDrizzle(emails: string[]): Promise<Map<string, string>> {
  const keys = [...new Set(emails.map(normalizeEmail).filter((key) => key.length > 0))];
  const result = new Map<string, string>();
  if (keys.length === 0) return result;
  const rows = await getDrizzleDb()
    .select({ email: captchaEmailLinks.email, personId: captchaEmailLinks.personId })
    .from(captchaEmailLinks)
    .where(inArray(captchaEmailLinks.email, keys));
  for (const row of rows) {
    if (!result.has(row.email)) result.set(row.email, row.personId);
  }
  return result;
}

export async function upsertCaptchaEmailLinkDrizzle(
  email: string,
  personId: string,
  createdBy: string | null,
): Promise<void> {
  const key = normalizeEmail(email);
  const now = new Date().toISOString();
  await getDrizzleDb()
    .insert(captchaEmailLinks)
    .values({ email: key, personId, createdBy, createdAt: now })
    .onConflictDoUpdate({
      target: captchaEmailLinks.email,
      set: {
        personId: sql`excluded.person_id`,
        createdBy: sql`excluded.created_by`,
        createdAt: sql`excluded.created_at`,
      },
    });
}

export async function deleteCaptchaEmailLinkDrizzle(email: string): Promise<void> {
  const key = normalizeEmail(email);
  if (!key) return;
  await getDrizzleDb().delete(captchaEmailLinks).where(eq(captchaEmailLinks.email, key));
}

/** Todos los vínculos manuales (para la cobertura de seguimiento). */
export async function listCaptchaEmailLinksDrizzle(): Promise<Array<{ email: string; personId: string }>> {
  const rows = await getDrizzleDb()
    .select({ email: captchaEmailLinks.email, personId: captchaEmailLinks.personId })
    .from(captchaEmailLinks);
  return rows.map((row) => ({ email: row.email, personId: row.personId }));
}

/** personId por email corporativo (profiles.email, fallback people.google_email). */
export async function getPersonIdsByEmailsDrizzle(emails: string[]): Promise<Map<string, string>> {
  const keys = [...new Set(emails.map(normalizeEmail).filter((key) => key.length > 0))];
  const result = new Map<string, string>();
  if (keys.length === 0) return result;
  const rows = await getDrizzleDb()
    .select({
      id: people.id,
      googleEmail: sql<string | null>`coalesce(${profiles.email}, ${people.googleEmail})`,
    })
    .from(people)
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .where(inArray(sql`lower(coalesce(${profiles.email}, ${people.googleEmail}))`, keys));
  for (const row of rows) {
    // NULL google_email never matches the IN list on either engine; the guard
    // is what keeps the Postgres `string | null` type honest, with the same
    // observable behavior as the libsql original.
    if (!row.googleEmail) continue;
    const lowered = row.googleEmail.toLowerCase();
    if (!result.has(lowered)) result.set(lowered, row.id);
  }
  return result;
}
