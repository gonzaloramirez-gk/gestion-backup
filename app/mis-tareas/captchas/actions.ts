"use server";

import { getPersonSession } from "@/lib/auth";
import type { CaptchaRangeSummary } from "@/lib/domain/captcha";
import { getCaptchaCelulaUserTasks } from "@/lib/services/captcha-celula";

/**
 * Actividad de un usuario para el modal de `/mis-tareas/captchas`.
 *
 * Autoriza con la sesión de PERSONA (no con la de supervisor) y delega el
 * alcance al service: solo emails de su propia célula. Un empleado no puede
 * pedir el detalle de otra célula cambiando el email.
 */
export async function getMisTareasCaptchaUserRangeAction(
  email: string,
  desde: string,
  hasta: string,
): Promise<{ ok: true; summary: CaptchaRangeSummary } | { ok: false; error: string }> {
  const session = await getPersonSession();
  if (!session?.personId) return { ok: false, error: "No autorizado" };
  try {
    return await getCaptchaCelulaUserTasks({ personId: session.personId, email, desde, hasta });
  } catch {
    return { ok: false, error: "No se pudo cargar la actividad" };
  }
}
