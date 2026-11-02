"use server"

/**
 * Server actions de la carga manual (/mis-tareas/carga-manual).
 *
 * Todo lo que exporta este archivo es async (regla Next 16). El estado del
 * form vive en `lib/domain/manual-loads.ts` para no exportar tipos desde acá.
 *
 * La sesión se re-valida SIEMPRE: ocultar el ítem del sidebar es cosmético,
 * no seguridad.
 */
import { revalidatePath } from "next/cache"

import { valuesOf } from "@/lib/db/repos/manual-loads-switch"
import {
  MANUAL_LOAD_FIELD_KEYS,
  type ManualLoadFieldKey,
  type ManualLoadFormState,
} from "@/lib/domain/manual-loads"
import { getPersonSession } from "@/lib/auth"
import { saveManualLoad } from "@/lib/services/manual-loads"
import { MANUAL_LOAD_INLINE_TIMEOUT_MS, pushManualLoadNow } from "@/lib/services/manual-loads-sync"

/** Espera acotada: el push inline nunca debe colgar el guardado. */
function timeoutAfter(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    // En Node el timer no debe mantener vivo el proceso.
    if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref()
  })
}

export async function saveManualLoadAction(
  _prev: ManualLoadFormState,
  formData: FormData,
): Promise<ManualLoadFormState> {
  const session = await getPersonSession()
  if (!session?.personId) {
    return { status: "error", errors: ["La sesión expiró. Volvé a entrar."] }
  }

  const raw: Partial<Record<ManualLoadFieldKey, unknown>> = {}
  for (const field of MANUAL_LOAD_FIELD_KEYS) {
    raw[field] = formData.get(field)
  }

  const result = await saveManualLoad({
    personId: session.personId,
    bu: String(formData.get("bu") ?? "").trim(),
    track: String(formData.get("track") ?? "").trim(),
    activity: String(formData.get("activity") ?? "").trim(),
    raw,
  })

  if (!result.ok) return { status: "error", errors: result.errors }

  // Push INMEDIATO: la fila ya está en la DB, así que este paso es invisible.
  // Si Google tarda más que el tope o falla, la carga queda `pending` y el
  // worker la reintenta; el usuario ve "Guardado" igual.
  await Promise.race([
    pushManualLoadNow(result.load.id),
    timeoutAfter(MANUAL_LOAD_INLINE_TIMEOUT_MS),
  ])

  // La página muestra lo cargado (y el badge de "Guardado") al revalidar.
  revalidatePath("/mis-tareas/carga-manual")
  return { status: "saved", values: valuesOf(result.load), warnings: result.warnings }
}
