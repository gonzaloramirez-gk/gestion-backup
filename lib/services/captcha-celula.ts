/**
 * Personal captcha ranking — the employee-facing `/mis-tareas/captchas` view.
 *
 * El empleado SOLO ve el ranking Completed + Banned de su(s) célula(s): el
 * universo de emails se resuelve ANTES de consultar (roster de la célula +
 * vínculos manuales de esas personas), así la query nunca trae tareas del
 * resto del proyecto. Mismas reglas que `/captchas`: supervisores afuera y
 * cuentas de prueba descartadas.
 */
import { listCaptchaEmailLinks } from "@/lib/db/repos/captcha-links-switch";
import { listCaptchaTasksByRangeForEmails } from "@/lib/db/repos/captcha-tasks-switch";
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch";
import { listGuardiasPreloadedUsers } from "@/lib/db/repos/users-switch";
import {
  aggregateCaptchaUserDay,
  captchaCelulaEmails,
  captchaSupervisorSets,
  isExcludedCaptchaRanker,
  joinCaptchaWithRoster,
  rankCaptchaCompletedPlusBanned,
  splitCaptchaSupervisors,
  toCaptchaUserTasks,
  type CaptchaRankedRow,
  type CaptchaRosterEntry,
  type CaptchaUserTask,
} from "@/lib/domain/captcha";

export type CaptchaCelulaTotals = {
  taken: number;
  completed: number;
  banned: number;
  timedOut: number;
};

export type CaptchaCelulaRanking = {
  celula: string;
  ranking: CaptchaRankedRow[];
  totals: CaptchaCelulaTotals;
};

type CaptchaCelulaScope = {
  roster: CaptchaRosterEntry[];
  celulas: string[];
  manualLinks: Map<string, string>;
  /** Emails habilitados: roster de la célula + vínculos manuales de esas personas. */
  emails: string[];
};

/**
 * Células del empleado + emails que puede ver. Es el único punto donde se
 * resuelve el alcance: ranking y detalle por usuario pasan por acá.
 */
async function resolveCaptchaCelulaScope(personId: string): Promise<CaptchaCelulaScope> {
  const [members, links] = await Promise.all([listMembersGlobalWithPerson(), listCaptchaEmailLinks()]);
  const roster: CaptchaRosterEntry[] = members.map((member) => ({
    email: member.email,
    personId: member.personId,
    displayName: member.displayName ?? member.name,
    picture: member.picture ?? null,
    celula: member.celula,
  }));
  const celulas = [
    ...new Set(
      members
        .filter((member) => member.personId === personId && !!member.celula)
        .map((member) => member.celula as string),
    ),
  ].sort((a, b) => a.localeCompare(b, "es"));
  const manualLinks = new Map(links.map((link) => [link.email.trim().toLowerCase(), link.personId]));
  const emails = celulas.length > 0 ? captchaCelulaEmails(roster, manualLinks, celulas) : [];
  return { roster, celulas, manualLinks, emails };
}

/**
 * Células del empleado y, por cada una, su ranking Completed + Banned del
 * rango ART cerrado (`desde`/`hasta` inclusive). Sin células linkeadas
 * devuelve [] (la página muestra el estado "sin vincular").
 */
export async function getCaptchaCelulaRankings(params: {
  personId: string;
  desde: string;
  hasta: string;
}): Promise<CaptchaCelulaRanking[]> {
  const [scope, preloadedSupervisors] = await Promise.all([
    resolveCaptchaCelulaScope(params.personId),
    listGuardiasPreloadedUsers(),
  ]);
  if (scope.celulas.length === 0) return [];

  const rows =
    scope.emails.length > 0 ? await listCaptchaTasksByRangeForEmails(params.desde, params.hasta, scope.emails) : [];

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
  const { ranked, unmapped } = joinCaptchaWithRoster(stats, scope.roster, scope.manualLinks);
  const { personIds, emails: supervisorEmails } = captchaSupervisorSets(preloadedSupervisors);
  const split = splitCaptchaSupervisors(ranked, unmapped, personIds, supervisorEmails);

  return scope.celulas.map((celula) => {
    const ranking = rankCaptchaCompletedPlusBanned(split.workers, celula).filter(
      (row) => !isExcludedCaptchaRanker(row.displayName, row.celula),
    );
    const totals = ranking.reduce<CaptchaCelulaTotals>(
      (acc, row) => ({
        taken: acc.taken + row.taken,
        completed: acc.completed + row.completed,
        banned: acc.banned + row.banned,
        timedOut: acc.timedOut + row.timedOut,
      }),
      { taken: 0, completed: 0, banned: 0, timedOut: 0 },
    );
    return { celula, ranking, totals };
  });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Actividad de UN usuario para el modal de la vista personal. Solo si el
 * email pertenece al alcance de la célula del que pregunta: nunca se puede
 * pedir el detalle de otra célula cambiando el email.
 */
export async function getCaptchaCelulaUserTasks(params: {
  personId: string;
  email: string;
  desde: string;
  hasta: string;
}): Promise<{ ok: true; tasks: CaptchaUserTask[] } | { ok: false; error: string }> {
  if (!DATE_RE.test(params.desde ?? "") || !DATE_RE.test(params.hasta ?? "")) {
    return { ok: false, error: "Fecha inválida" };
  }
  let from = params.desde;
  let to = params.hasta;
  if (from > to) [from, to] = [to, from];
  const key = (params.email ?? "").trim().toLowerCase();
  if (!key) return { ok: false, error: "Email inválido" };

  const scope = await resolveCaptchaCelulaScope(params.personId);
  if (!scope.emails.includes(key)) return { ok: false, error: "No autorizado" };

  const rows = await listCaptchaTasksByRangeForEmails(from, to, [key]);
  return { ok: true, tasks: toCaptchaUserTasks(rows) };
}
