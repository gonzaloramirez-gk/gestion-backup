/**
 * POST /api/pm/sanciones — add a sanction to a person (desde/hasta + motivo).
 *
 * Mirrors the supervisor TimeOffForm shape (start/end dates + note, type
 * `sanction` always approved at write by insertTimeOff). The person resolves
 * to its owner (user_id, member_id) pair via listMembersByPersonIds — the
 * first member by id wins deterministically when the person is rostered in
 * several celulas. PM-only (requirePm). Input validation runs before auth
 * (same pattern as /api/pm/licenses-week) so malformed bodies get a 400
 * without touching auth or the DB.
 */
import { revalidatePath } from "next/cache"

import { requirePm } from "@/lib/auth-guard"
import { isISODate } from "@/lib/domain/date"
import { listMembersByPersonIds } from "@/lib/db/repos/members-switch"
import { insertTimeOff } from "@/lib/db/repos/timeoff-switch"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export type SanctionInput = {
  personId: string
  startDate: string
  endDate: string
  note: string
}

const NOTE_MAX_LENGTH = 500

/**
 * Validates a sanction body (pure, auth-free seam for deterministic tests).
 * Required: personId, ISO desde/hasta with hasta >= desde, non-empty motivo.
 */
export function parseSanctionInput(
  body: unknown,
): { ok: true; value: SanctionInput } | { ok: false; error: string } {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Cuerpo inválido: se esperaba un objeto JSON." }
  }
  const record = body as Record<string, unknown>
  const personId = typeof record.personId === "string" ? record.personId.trim() : ""
  if (!personId) {
    return { ok: false, error: "Persona requerida." }
  }
  const startDate = typeof record.startDate === "string" ? record.startDate : ""
  if (!isISODate(startDate)) {
    return { ok: false, error: "Desde debe ser una fecha válida (AAAA-MM-DD)." }
  }
  const endDate = typeof record.endDate === "string" ? record.endDate : ""
  if (!isISODate(endDate)) {
    return { ok: false, error: "Hasta debe ser una fecha válida (AAAA-MM-DD)." }
  }
  if (endDate < startDate) {
    return { ok: false, error: "Hasta no puede ser anterior a Desde." }
  }
  const note = typeof record.note === "string" ? record.note.trim() : ""
  if (!note) {
    return { ok: false, error: "El motivo es obligatorio." }
  }
  if (note.length > NOTE_MAX_LENGTH) {
    return { ok: false, error: "El motivo no puede superar los 500 caracteres." }
  }
  return { ok: true, value: { personId, startDate, endDate, note } }
}

export async function POST(request: Request): Promise<Response> {
  const parsed = parseSanctionInput(await request.json().catch(() => null))
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: 400 })
  }
  await requirePm()
  const members = await listMembersByPersonIds([parsed.value.personId])
  if (members.length === 0) {
    return Response.json(
      { error: "La persona no tiene miembros vinculados en el proyecto." },
      { status: 404 },
    )
  }
  const owner = [...members].sort((a, b) => a.id.localeCompare(b.id))[0]
  const created = await insertTimeOff(owner.userId, {
    memberId: owner.id,
    startDate: parsed.value.startDate,
    endDate: parsed.value.endDate,
    type: "sanction",
    note: parsed.value.note,
  })
  revalidatePath("/pm/matcheadores")
  return Response.json({ ok: true, id: created.id }, { status: 201 })
}
