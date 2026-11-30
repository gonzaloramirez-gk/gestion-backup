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
import { createReprimandForPerson } from "@/lib/services/reprimands"
import { parseApercibimientoInput } from "@/lib/services/pm-api"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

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
