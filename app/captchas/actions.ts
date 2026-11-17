"use server";

import { revalidatePath } from "next/cache";

import { requireAuth } from "@/lib/auth-guard";
import { getUserById } from "@/lib/db/repos/users-switch";
import { getPersonById } from "@/lib/db/repos/people-switch";
import { deleteCaptchaEmailLink, normalizeCaptchaEmail, upsertCaptchaEmailLink } from "@/lib/db/repos/captcha-links-switch";
import type { CaptchaRangeSummary } from "@/lib/domain/captcha";
import { emptyCaptchaRangeSummary, readCaptchaRangeSummaries } from "@/lib/services/captcha-rollup";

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

/** Actividad de UN usuario en UN rango ART cerrado (para el modal con filtro desde/hasta). */
export async function getCaptchaUserRangeAction(
  email: string,
  desde: string,
  hasta: string,
): Promise<{ ok: true; summary: CaptchaRangeSummary } | { ok: false; error: string }> {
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
  const [summary] = await readCaptchaRangeSummaries(from, to, { emails: [key] });
  return { ok: true, summary: summary ?? emptyCaptchaRangeSummary(key) };
}

/** Actividad de UN usuario en UN día ART (para el modal por usuario). */
export async function getCaptchaUserDayAction(
  email: string,
  artDate: string,
): Promise<{ ok: true; summary: CaptchaRangeSummary } | { ok: false; error: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(artDate ?? "")) return { ok: false, error: "Fecha inválida" };
  return getCaptchaUserRangeAction(email, artDate, artDate);
}
