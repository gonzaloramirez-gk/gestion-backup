/**
 * POST /api/pm/apercibimientos — carga un apercibimiento desde la vista
 * dinámica del matcheador (`/pm/matcheadores/[personId]`).
 *
 * Un apercibimiento NO es un `time_off`: es un registro disciplinario
 * person-scoped con una sola fecha y un motivo obligatorio. El PM solo puede
 * cargarlo desde esa vista (el calendario del PM es read-only). La validación
 * corre antes de la auth (mismo patrón que /api/pm/sanciones) para que un body
 * malformado devuelva 400 sin tocar sesión ni DB.
 */
import { revalidatePath } from "next/cache"

import { requirePm } from "@/lib/auth-guard"
import { parseReprimandFields, type ReprimandFields } from "@/lib/domain/reprimands"
import { createReprimandForPerson } from "@/lib/services/reprimands"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export type ApercibimientoInput = ReprimandFields & {
  personId: string
}

/**
 * Valida un body de apercibimiento (pure, auth-free seam para tests).
 * Requeridos: personId, fecha ISO y motivo no vacío (≤500).
 */
export function parseApercibimientoInput(
  body: unknown,
): { ok: true; value: ApercibimientoInput } | { ok: false; error: string } {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Cuerpo inválido: se esperaba un objeto JSON." }
  }
  const record = body as Record<string, unknown>
  const personId = typeof record.personId === "string" ? record.personId.trim() : ""
  if (!personId) {
    return { ok: false, error: "Persona requerida." }
  }
  const fields = parseReprimandFields({ date: record.date, note: record.note })
  if (!fields.ok) {
    return fields
  }
  return { ok: true, value: { personId, ...fields.value } }
}

export async function POST(request: Request): Promise<Response> {
  const parsed = parseApercibimientoInput(await request.json().catch(() => null))
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: 400 })
  }
  const pmUserId = await requirePm()
  try {
    const created = await createReprimandForPerson(
      parsed.value.personId,
      { date: parsed.value.date, note: parsed.value.note },
      pmUserId,
    )
    revalidatePath(`/pm/matcheadores/${parsed.value.personId}`)
    return Response.json({ ok: true, id: created.id }, { status: 201 })
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "No se pudo registrar el apercibimiento." },
      { status: 404 },
    )
  }
}
