"use server";

/**
 * Server actions for the "Horas de productividad" switch (S1/S10).
 *
 * Authorization is the PERSON session, never the supervisor session: a person
 * can only toggle their own mode, and the allowlist is re-checked server-side
 * so hiding the switch is UX, not security.
 */
import { revalidatePath } from "next/cache";

import { getPersonSession } from "@/lib/auth";
import {
  activateProductivityHours,
  deactivateProductivityHours,
  getProductivitySwitchState,
  type ProductivitySwitchState,
} from "@/lib/services/productivity-hours";

export type ProductivityActionResult =
  | { ok: true; state: ProductivitySwitchState }
  | { ok: false; error: string };

export async function getProductivitySwitchStateAction(): Promise<ProductivitySwitchState | null> {
  const session = await getPersonSession();
  if (!session?.personId) return null;
  return getProductivitySwitchState(session.personId);
}

export async function toggleProductivityHoursAction(activate: boolean): Promise<ProductivityActionResult> {
  const session = await getPersonSession();
  if (!session?.personId) return { ok: false, error: "No autorizado" };

  const result = activate
    ? await activateProductivityHours(session.personId)
    : await deactivateProductivityHours(session.personId);
  if (!result.ok) return { ok: false, error: result.error };

  revalidatePath("/mis-tareas");
  return { ok: true, state: await getProductivitySwitchState(session.personId) };
}
