/**
 * PATCH/DELETE /api/pm/apercibimientos/[id] — edición y baja lógica desde la
 * vista dinámica del matcheador (`/pm/matcheadores/[personId]`).
 *
 * El PM es global: el registro se identifica por id, sin scope de persona (el
 * personId de la vista ya no hace falta). La baja es LÓGICA: la fila queda con
 * `deleted_at`/`deleted_by` para auditoría. PATCH valida el body antes de la
 * auth (400 sin sesión); DELETE no tiene body, así que autentica primero.
 */
import { revalidatePath } from "next/cache"

import { requirePm } from "@/lib/auth-guard"
import { parseReprimandFields } from "@/lib/domain/reprimands"
import { deleteReprimandById, updateReprimandById } from "@/lib/services/reprimands"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type RouteParams = { params: Promise<{ id: string }> }

function failure(error: unknown): Response {
  return Response.json(
    { error: error instanceof Error ? error.message : "No se pudo actualizar el apercibimiento." },
    { status: 404 },
  )
}

export async function PATCH(request: Request, { params }: RouteParams): Promise<Response> {
  const id = decodeURIComponent((await params).id ?? "").trim()
  if (!id) {
    return Response.json({ error: "Apercibimiento requerido." }, { status: 400 })
  }
  const body = (await request.json().catch(() => null)) as {
    date?: unknown
    note?: unknown
  } | null
  const parsed = parseReprimandFields(body ?? {})
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: 400 })
  }
  await requirePm()
  try {
    const updated = await updateReprimandById(id, parsed.value)
    revalidatePath(`/pm/matcheadores/${updated.personId}`)
    return Response.json({ ok: true, id: updated.id }, { status: 200 })
  } catch (error) {
    return failure(error)
  }
}

export async function DELETE(_request: Request, { params }: RouteParams): Promise<Response> {
  const id = decodeURIComponent((await params).id ?? "").trim()
  if (!id) {
    return Response.json({ error: "Apercibimiento requerido." }, { status: 400 })
  }
  const pmUserId = await requirePm()
  try {
    const deleted = await deleteReprimandById(id, pmUserId)
    revalidatePath(`/pm/matcheadores/${deleted.personId}`)
    return Response.json({ ok: true, id: deleted.id }, { status: 200 })
  } catch (error) {
    return failure(error)
  }
}
