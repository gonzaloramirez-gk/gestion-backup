"use server";

import { revalidatePath } from "next/cache";

import { requireAuth } from "@/lib/auth-guard";
import { getUserById } from "@/lib/db/repos/users-switch";
import {
  deleteCaptchaBotTemplate,
  insertCaptchaBotTemplate,
  updateCaptchaBotTemplate,
  upsertCaptchaBotConfig,
  type CaptchaBotKind,
} from "@/lib/db/repos/captcha-slack-bot-switch";
import { parseHHMM } from "@/lib/domain/captcha-slack-bot";

export type CaptchaBotActionResult = { ok: true } | { ok: false; error: string };

/** La tab Bot la ven solo supervisores y PM (misma regla que /captchas). */
async function requireSupervisorOrPm(): Promise<string> {
  const userId = await requireAuth();
  const user = await getUserById(userId);
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) throw new Error("No autorizado");
  return userId;
}

export type CaptchaBotConfigInput = {
  channelId: string;
  enabled: boolean;
  /** Si es true, no se envían los cortes de ranking: solo el aviso de acumulado. */
  soloAcumulado: boolean;
  pendingThreshold: number;
  weekdayTemporal: string;
  weekdayCierre: string;
  saturdayCut: string;
};

/** Guarda la config del bot (canal, umbral y horarios de los cortes). */
export async function saveCaptchaBotConfigAction(input: CaptchaBotConfigInput): Promise<CaptchaBotActionResult> {
  let userId: string;
  try {
    userId = await requireSupervisorOrPm();
  } catch {
    return { ok: false, error: "No autorizado" };
  }

  const times: Array<[string, string]> = [
    ["temporal (lun-vie)", input.weekdayTemporal],
    ["cierre (lun-vie)", input.weekdayCierre],
    ["sábado", input.saturdayCut],
  ];
  for (const [label, value] of times) {
    if (!parseHHMM(value)) return { ok: false, error: `Horario ${label} inválido (HH:MM)` };
  }
  if (!Number.isFinite(input.pendingThreshold) || input.pendingThreshold < 0) {
    return { ok: false, error: "Umbral inválido" };
  }

  try {
    await upsertCaptchaBotConfig(
      {
        channelId: input.channelId.trim() || null,
        enabled: input.enabled,
        rankingEnabled: !input.soloAcumulado,
        pendingThreshold: Math.trunc(input.pendingThreshold),
        weekdayTemporal: input.weekdayTemporal,
        weekdayCierre: input.weekdayCierre,
        saturdayCut: input.saturdayCut,
      },
      userId,
    );
    revalidatePath("/captchas");
    return { ok: true };
  } catch {
    return { ok: false, error: "No se pudo guardar la configuración" };
  }
}

/** Crea (id null) o edita una plantilla del banco. */
export async function saveCaptchaBotTemplateAction(
  kind: CaptchaBotKind,
  id: string | null,
  body: string,
): Promise<CaptchaBotActionResult> {
  let userId: string;
  try {
    userId = await requireSupervisorOrPm();
  } catch {
    return { ok: false, error: "No autorizado" };
  }
  const text = (body ?? "").trim();
  if (!text) return { ok: false, error: "El mensaje no puede estar vacío" };
  try {
    if (id) await updateCaptchaBotTemplate(id, text);
    else await insertCaptchaBotTemplate({ kind, body: text, createdBy: userId });
    revalidatePath("/captchas");
    return { ok: true };
  } catch {
    return { ok: false, error: "No se pudo guardar la plantilla" };
  }
}

/**
 * Envía el ranking AHORA (botón manual). Ignora horario/feriado a propósito:
 * es para probar la configuración sin esperar un corte.
 */
export async function sendCaptchaRankingNowAction(
  cut: "temporal" | "cierre" = "cierre",
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  try {
    await requireSupervisorOrPm();
  } catch {
    return { ok: false, error: "No autorizado" };
  }
  const { sendCaptchaRankingNow } = await import("@/lib/services/captcha-slack-bot");
  const result = await sendCaptchaRankingNow(new Date(), cut === "temporal" ? "temporal" : "cierre");
  if (result.ok) revalidatePath("/captchas");
  return result;
}

/** Borra una plantilla del banco. */
export async function deleteCaptchaBotTemplateAction(id: string): Promise<CaptchaBotActionResult> {
  try {
    await requireSupervisorOrPm();
  } catch {
    return { ok: false, error: "No autorizado" };
  }
  try {
    await deleteCaptchaBotTemplate(id);
    revalidatePath("/captchas");
    return { ok: true };
  } catch {
    return { ok: false, error: "No se pudo borrar la plantilla" };
  }
}
