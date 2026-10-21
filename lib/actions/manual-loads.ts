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

import { valuesOf } from "@/lib/db/repos/manual-loads"
import {
  MANUAL_LOAD_FIELD_KEYS,
  type ManualLoadFieldKey,
  type ManualLoadFormState,
} from "@/lib/domain/manual-loads"
import { getPersonSession } from "@/lib/auth"
import { saveManualLoad } from "@/lib/services/manual-loads"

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

  // La página muestra lo cargado (y el badge de "Guardado") al revalidar.
  revalidatePath("/mis-tareas/carga-manual")
  return { status: "saved", values: valuesOf(result.load), warnings: result.warnings }
}
