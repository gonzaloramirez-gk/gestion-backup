"use server";

/**
 * PM-only management of the productivity-hours allowlist (S12).
 *
 * The guard is `requirePm()` on every action: hiding the page is UX, the server
 * is the boundary. Revoking closes the person's open interval (repo rule) and
 * never deletes history.
 */
import { revalidatePath } from "next/cache";

import { requirePm } from "@/lib/auth-guard";
import {
  addProductivityMember,
  revokeProductivityMember,
} from "@/lib/db/repos/productivity-hours-switch";

export type PmProductivityActionResult = { ok: true } | { ok: false; error: string };

function fail(error: unknown, fallback: string): PmProductivityActionResult {
  return { ok: false, error: error instanceof Error ? error.message : fallback };
}

export async function addProductivityMemberPmAction(email: string): Promise<PmProductivityActionResult> {
  const userId = await requirePm();
  try {
    await addProductivityMember({ email, actorUserId: userId });
    revalidatePath("/pm/horas-productividad");
    return { ok: true };
  } catch (error) {
    return fail(error, "No se pudo habilitar esa persona.");
  }
}

export async function revokeProductivityMemberPmAction(
  input: { id?: string; email?: string },
): Promise<PmProductivityActionResult> {
  const userId = await requirePm();
  try {
    await revokeProductivityMember({ ...input, actorUserId: userId });
    revalidatePath("/pm/horas-productividad");
    return { ok: true };
  } catch (error) {
    return fail(error, "No se pudo dar de baja esa persona.");
  }
}
