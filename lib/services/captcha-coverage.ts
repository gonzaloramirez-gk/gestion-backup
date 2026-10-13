import { getPersonIdsByEmails, listCaptchaEmailLinks } from "@/lib/db/repos/captcha-links-switch";
import { listCaptchaTasksByRange } from "@/lib/db/repos/captcha-tasks-switch";
import { buildCaptchaSessions } from "@/lib/domain/captcha";
import type { ExternalWorkInterval } from "@/lib/domain/seguimiento";

/** Nombre display de la cobertura captcha en timelines ("Trabajó en Captcha"). */
export const CAPTCHA_COVERAGE_LABEL = "Captcha";

/**
 * Trabajo captcha por (fecha → persona) como intervalos externos: solo
 * sesiones válidas (puente ≤120s entre tareas, duración ≥600s) de personas
 * dentro del scope pedido. La resolución de identidad es email corporativo
 * (people.google_email) con prevalencia del vínculo manual
 * (captcha_email_links), igual que la página /captchas. Sin match no hay
 * cobertura: el abandono real sigue siendo bache.
 */
export async function loadCaptchaWorkByPersonByDate(
  desde: string,
  hasta: string,
  personIds: ReadonlySet<string>,
): Promise<Map<string, Map<string, ExternalWorkInterval[]>>> {
  const out = new Map<string, Map<string, ExternalWorkInterval[]>>();
  if (personIds.size === 0) return out;
  const rows = await listCaptchaTasksByRange(desde, hasta);
  if (rows.length === 0) return out;

  const emails = [...new Set(rows.map((row) => row.completed_by).filter((email) => email.length > 0))];
  const [manualLinks, peopleByEmail] = await Promise.all([
    listCaptchaEmailLinks(),
    getPersonIdsByEmails(emails),
  ]);
  const manualByEmail = new Map(manualLinks.map((link) => [link.email, link.personId]));
  const personByEmail = new Map<string, string>();
  for (const email of emails) {
    const manual = manualByEmail.get(email);
    if (manual && personIds.has(manual)) {
      personByEmail.set(email, manual);
      continue;
    }
    const auto = peopleByEmail.get(email);
    if (auto && personIds.has(auto)) personByEmail.set(email, auto);
  }
  if (personByEmail.size === 0) return out;

  const byDatePerson = new Map<string, Map<string, Array<{ claimedMs: number | null; completedMs: number | null }>>>();
  for (const row of rows) {
    const personId = personByEmail.get(row.completed_by);
    if (!personId) continue;
    if (typeof row.claimed_at !== "number" || typeof row.completed_at !== "number") continue;
    let byPerson = byDatePerson.get(row.art_date);
    if (!byPerson) {
      byPerson = new Map();
      byDatePerson.set(row.art_date, byPerson);
    }
    const tasks = byPerson.get(personId);
    const entry = { claimedMs: row.claimed_at * 1000, completedMs: row.completed_at * 1000 };
    if (tasks) tasks.push(entry);
    else byPerson.set(personId, [entry]);
  }
  for (const [date, byPerson] of byDatePerson) {
    for (const [personId, tasks] of byPerson) {
      const sessions = buildCaptchaSessions(tasks);
      if (sessions.length === 0) continue;
      let day = out.get(date);
      if (!day) {
        day = new Map();
        out.set(date, day);
      }
      day.set(
        personId,
        sessions.map((session) => ({
          startMs: session.startMs,
          endMs: session.endMs,
          initiativeName: CAPTCHA_COVERAGE_LABEL,
        })),
      );
    }
  }
  return out;
}
