/**
 * DELETE /api/pm/matcheadores/[personId] — unlink a person from the project.
 *
 * Removes EVERY members row linked to the person (all celulas) while the
 * people row and its history stay intact. PM-only (requirePm, same pattern
 * as /api/pm/licenses-week). Unknown person → 404.
 */
import { revalidatePath } from "next/cache"

import { requirePm } from "@/lib/auth-guard"
import { deleteMembersByPersonId } from "@/lib/db/repos/members-switch"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ personId: string }> },
): Promise<Response> {
  const personId = decodeURIComponent((await params).personId ?? "").trim()
  if (!personId) {
    return Response.json({ error: "personId es requerido." }, { status: 400 })
  }
  await requirePm()
  const removed = await deleteMembersByPersonId(personId)
  if (removed === 0) {
    return Response.json({ error: "La persona no está vinculada al proyecto." }, { status: 404 })
  }
  revalidatePath("/pm/matcheadores")
  return Response.json({ ok: true, removed })
}
