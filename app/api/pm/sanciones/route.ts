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
import { listMembersByPersonIds } from "@/lib/db/repos/members-switch"
import { insertTimeOff } from "@/lib/db/repos/timeoff-switch"
import { parseSanctionInput } from "@/lib/services/pm-api"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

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
