"use server";

import { revalidatePath } from "next/cache";

import { requireAuth } from "@/lib/auth-guard";
import { getUserById } from "@/lib/db/repos/users";
import { getPersonById } from "@/lib/db/repos/people";
import { deleteCaptchaEmailLink, normalizeCaptchaEmail, upsertCaptchaEmailLink } from "@/lib/db/repos/captcha-links";

export type CaptchaLinkResult = { ok: true } | { ok: false; error: string };

async function requireSupervisor(): Promise<string> {
  const userId = await requireAuth();
  const user = await getUserById(userId);
  if (!user || user.role !== "supervisor") throw new Error("No autorizado");
  return userId;
}

/** Vincula a mano un email del JSON a una persona (los "Sin célula"). */
export async function linkCaptchaEmailAction(email: string, personId: string): Promise<CaptchaLinkResult> {
  let supervisorId: string;
  try {
    supervisorId = await requireSupervisor();
  } catch {
    return { ok: false, error: "No autorizado" };
  }
  const key = normalizeCaptchaEmail(email ?? "");
  const target = (personId ?? "").trim();
  if (!key) return { ok: false, error: "El email no es válido" };
  if (!target) return { ok: false, error: "Elegí a quién vincular" };
  const person = await getPersonById(target);
  if (!person) return { ok: false, error: "La persona no existe" };
  try {
    await upsertCaptchaEmailLink(key, person.id, supervisorId);
    revalidatePath("/captchas");
    return { ok: true };
  } catch {
    return { ok: false, error: "No se pudo vincular" };
  }
}

/** Desvincula un email (vuelve a "Sin célula" salvo match automático). */
export async function unlinkCaptchaEmailAction(email: string): Promise<CaptchaLinkResult> {
  try {
    await requireSupervisor();
  } catch {
    return { ok: false, error: "No autorizado" };
  }
  const key = normalizeCaptchaEmail(email ?? "");
  if (!key) return { ok: false, error: "El email no es válido" };
  try {
    await deleteCaptchaEmailLink(key);
    revalidatePath("/captchas");
    return { ok: true };
  } catch {
    return { ok: false, error: "No se pudo desvincular" };
  }
}

export type CaptchaUserTask = {
  id: string;
  phoneId: string | null;
  host: string | null;
  reason: string;
  claimedIso: string | null;
  completedIso: string | null;
  waitSeconds: number | null;
  resolveSeconds: number | null;
};

/** Actividad de UN usuario en UN rango ART cerrado (para el modal con filtro desde/hasta). */
export async function getCaptchaUserRangeAction(
  email: string,
  desde: string,
  hasta: string,
): Promise<{ ok: true; tasks: CaptchaUserTask[] } | { ok: false; error: string }> {
  const userId = await requireAuth();
  const user = await getUserById(userId);
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) return { ok: false, error: "No autorizado" };
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  if (!DATE_RE.test(desde ?? "") || !DATE_RE.test(hasta ?? "")) return { ok: false, error: "Fecha inválida" };
  let from = desde;
  let to = hasta;
  if (from > to) [from, to] = [to, from];
  const key = normalizeCaptchaEmail(email ?? "");
  if (!key) return { ok: false, error: "Email inválido" };
  const { listCaptchaTasksByRange } = await import("@/lib/db/repos/captcha-tasks");
  const { captchaUnixToIso } = await import("@/lib/domain/captcha");
  const rows = await listCaptchaTasksByRange(from, to);
  const tasks: CaptchaUserTask[] = [];
  for (const row of rows) {
    if (row.completed_by !== key) continue;
    const wait =
      typeof row.created_at === "number" && typeof row.claimed_at === "number" && row.claimed_at >= row.created_at
        ? row.claimed_at - row.created_at
        : null;
    const resolve =
      typeof row.claimed_at === "number" && typeof row.completed_at === "number" && row.completed_at >= row.claimed_at
        ? row.completed_at - row.claimed_at
        : null;
    tasks.push({
      id: row.id,
      phoneId: row.phone_id,
      host: row.host,
      reason: row.completion_reason,
      claimedIso: captchaUnixToIso(row.claimed_at),
      completedIso: captchaUnixToIso(row.completed_at),
      waitSeconds: wait,
      resolveSeconds: resolve,
    });
  }
  tasks.sort((a, b) => (a.claimedIso ?? "").localeCompare(b.claimedIso ?? ""));
  return { ok: true, tasks };
}

/** Actividad de UN usuario en UN día ART (para el modal por usuario). */
export async function getCaptchaUserDayAction(
  email: string,
  artDate: string,
): Promise<{ ok: true; tasks: CaptchaUserTask[] } | { ok: false; error: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(artDate ?? "")) return { ok: false, error: "Fecha inválida" };
  return getCaptchaUserRangeAction(email, artDate, artDate);
}
