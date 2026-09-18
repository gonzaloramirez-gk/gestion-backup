/**
 * Server-side core para crear/anular justificaciones de baches.
 *
 * Extraído del wrapper `"use server"` para poder testearlo sin contexto de
 * Next (cookies()/revalidatePath) — mismo patrón que task-groups-core. La
 * REGLA DE PERMISO AUTORITATIVA vive acá: crear/anular SOLO el supervisor
 * dueño de la célula del member (sheets, resuelto por members/global roster
 * vía `listSupervisorsByCelula`) o con ≥1 member row linkeado a la persona
 * en su célula (Supabase, misma resolución por person_id); la PM es
 * read-only (rechazada sin efecto en BD). El void además exige
 * `author_user_id === currentUserId`.
 */
import { query, queryOne } from "@/lib/db/query-switch"
import {
  createJustification,
  getJustificationById,
  isSupabaseTaskId,
  listActiveForTaskMember,
  listActiveForTaskPerson,
  voidJustificationById,
  type CreateJustificationInput as RepoCreateInput,
  type GapJustification,
} from "@/lib/db/repos/gap-justifications-switch"
import { normalizeGapHM, type JustifiedGapRef } from "@/lib/domain/gap-justification-keys"
import { getUserById, listSupervisorsByCelula } from "@/lib/db/repos/users-switch"
import { isISODate } from "@/lib/domain/date"
import { runActionResult, type ActionResult } from "./result"

export type CreateGapJustificationInput = Omit<RepoCreateInput, "authorUserId">

type MemberOwner = { userId: string; celula: string | null }

async function resolveMemberOwner(memberId: string): Promise<MemberOwner | undefined> {
  return queryOne<MemberOwner>(
    {
      // Postgres folds unquoted camelCase aliases to lowercase; quote it.
      libsql: `SELECT m.user_id AS userId, u.celula AS celula
     FROM members m
     LEFT JOIN users u ON u.id = m.user_id
     WHERE m.id = ?`,
      supabase: `SELECT m.user_id AS "userId", u.celula AS celula
     FROM members m
     LEFT JOIN users u ON u.id = m.user_id
     WHERE m.id = ?`,
    },
    [memberId],
  )
}

/**
 * ¿El usuario es supervisor dueño de la célula del member? Sin célula
 * resoluble, el dueño es el owner del member row (fallback del routing de
 * notificaciones por célula).
 */
export async function isSupervisorOwnerOfMember(userId: string, memberId: string): Promise<boolean> {
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") return false
  const member = await resolveMemberOwner(memberId)
  if (!member) return false
  if (member.celula) {
    const owners = await listSupervisorsByCelula(member.celula)
    return owners.some((owner) => owner.id === userId)
  }
  return member.userId === userId
}

/**
 * ¿El usuario es supervisor con ≥1 member row linkeado a la persona en su
 * célula? (permiso Supabase: la persona puede estar rosterada en varias
 * células; basta con compartir una con el supervisor). Sin célula resoluble
 * en ningún vínculo, el dueño es el owner de ese member row.
 */
export async function isSupervisorOwnerOfPerson(userId: string, personId: string): Promise<boolean> {
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor" || !personId.trim()) return false
  const links = await query<MemberOwner>(
    {
      // Postgres folds unquoted camelCase aliases to lowercase; quote it.
      libsql: `SELECT m.user_id AS userId, u.celula AS celula
     FROM members m
     LEFT JOIN users u ON u.id = m.user_id
     WHERE m.person_id = ?`,
      supabase: `SELECT m.user_id AS "userId", u.celula AS celula
     FROM members m
     LEFT JOIN users u ON u.id = m.user_id
     WHERE m.person_id = ?`,
    },
    [personId.trim()],
  )
  if (links.length === 0) return false
  for (const link of links) {
    if (link.celula) {
      const owners = await listSupervisorsByCelula(link.celula)
      if (owners.some((owner) => owner.id === userId)) return true
    } else if (link.userId === userId) {
      return true
    }
  }
  return false
}

export async function createGapJustificationCore(
  currentUserId: string,
  input: CreateGapJustificationInput,
): Promise<ActionResult<GapJustification>> {
  const current = await getUserById(currentUserId)
  if (!current) return { ok: false, error: "No autenticado." }
  if (current.role !== "supervisor") {
    return { ok: false, error: "Solo los supervisores pueden justificar baches." }
  }
  if (!isISODate(input.gapDate)) return { ok: false, error: "Fecha inválida." }
  if (isSupabaseTaskId(input.taskId)) {
    const personId = (input.personId ?? "").trim()
    if (!personId) return { ok: false, error: "Faltan datos de la justificación." }
    const owns = await isSupervisorOwnerOfPerson(currentUserId, personId)
    if (!owns) {
      return { ok: false, error: "Solo el supervisor de la célula puede justificar estos baches." }
    }
    return runActionResult(() => createJustification({ ...input, memberId: "", personId, authorUserId: currentUserId }))
  }
  const owns = await isSupervisorOwnerOfMember(currentUserId, input.memberId)
  if (!owns) {
    return { ok: false, error: "Solo el supervisor de la célula puede justificar estos baches." }
  }
  return runActionResult(() => createJustification({ ...input, personId: null, authorUserId: currentUserId }))
}

export async function voidGapJustificationCore(
  currentUserId: string,
  justificationId: string,
): Promise<ActionResult<GapJustification>> {
  const current = await getUserById(currentUserId)
  if (!current) return { ok: false, error: "No autenticado." }
  if (current.role !== "supervisor") {
    return { ok: false, error: "Solo los supervisores pueden anular justificaciones." }
  }
  if (!justificationId) return { ok: false, error: "Justificación inválida." }
  // Supabase: anular exige además compartir célula con la persona (misma
  // regla que crear); sheets mantiene autor + status como único gate extra.
  const existing = await getJustificationById(justificationId)
  if (existing?.personId) {
    const owns = await isSupervisorOwnerOfPerson(currentUserId, existing.personId)
    if (!owns) {
      return { ok: false, error: "Solo el supervisor de la célula puede anular esta justificación." }
    }
  }
  return runActionResult(() => voidJustificationById(justificationId, currentUserId))
}

/**
 * Lectura liviana para el pintado azul de la timeline de
 * `task-sheet-detail` (sheets) y de vistas Supabase: activas de UN
 * (task, member) o UN (task, person) en el rango, solo
 * (fecha, desde, hasta) normalizados a HH:MM. Es display de datos que el
 * viewer ya ve en el diálogo — el único gate es sesión válida (mismo
 * nivel que `getTaskWindowsAction`); no expone nada nuevo.
 *
 * Supabase (`supabase:<schema>`) ancla por persona: exige `personId` y lee
 * por `listActiveForTaskPerson` (misma clave `supabase:<schema>|personId|
 * fecha|desde|hasta` que la escritura); sheets exige `memberId`.
 */
export async function listActiveGapJustificationsCore(
  currentUserId: string,
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
  personId?: string | null,
): Promise<ActionResult<JustifiedGapRef[]>> {
  const current = await getUserById(currentUserId)
  if (!current) return { ok: false, error: "No autenticado." }
  if (!taskId || !isISODate(desde) || !isISODate(hasta)) {
    return { ok: false, error: "Parámetros inválidos." }
  }
  if (isSupabaseTaskId(taskId)) {
    const cleanPersonId = (personId ?? "").trim()
    if (!cleanPersonId) return { ok: false, error: "Parámetros inválidos." }
    return runActionResult(async () => {
      const active = await listActiveForTaskPerson(taskId, cleanPersonId, desde, hasta)
      return active.map((j) => ({
        date: j.gapDate,
        from: normalizeGapHM(j.windowFrom),
        to: normalizeGapHM(j.windowTo),
      }))
    })
  }
  if (!memberId) {
    return { ok: false, error: "Parámetros inválidos." }
  }
  return runActionResult(async () => {
    const active = await listActiveForTaskMember(taskId, memberId, desde, hasta)
    return active.map((j) => ({
      date: j.gapDate,
      from: normalizeGapHM(j.windowFrom),
      to: normalizeGapHM(j.windowTo),
    }))
  })
}
