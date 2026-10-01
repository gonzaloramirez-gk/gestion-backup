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
import {
  bacheMinutes,
  clampedExcessJustificationSeconds,
  netMinutesOfWindowHM,
  type ExcessBucket,
  type ExcessPeriod,
} from "@/lib/domain/baches"
import { getInitiativeToleranceSeconds } from "@/lib/db/repos/initiatives-switch"
import { getUserById, listSupervisorsByCelula } from "@/lib/db/repos/users-switch"
import { isISODate } from "@/lib/domain/date"
import { loadSheetExcessBucketsForMemberDate, loadSupabaseExcessBucketsForPersonDate } from "@/lib/services/gap-excess"
import { resolveBacheWindowNetMinutes } from "@/lib/services/gap-window-net"
import { runActionResult, type ActionResult } from "./result"

/**
 * Input PÚBLICO de creación. `windowNetMinutes` queda fuera a propósito: es
 * dato del server (el neto real de la ventana, resuelto por
 * `resolveBacheWindowNetMinutes`), nunca del cliente — aceptar un neto del
 * cliente dejaría el guard sin efecto.
 */
export type CreateGapJustificationInput = Omit<RepoCreateInput, "authorUserId" | "windowNetMinutes">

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
  // Exceso por período (083): ancla propia (fecha + período), no ventana.
  if (input.anchorKind === "excess") {
    return createExcessJustificationCore(currentUserId, input)
  }
  if (isSupabaseTaskId(input.taskId)) {
    const personId = (input.personId ?? "").trim()
    if (!personId) return { ok: false, error: "Faltan datos de la justificación." }
    const owns = await isSupervisorOwnerOfPerson(currentUserId, personId)
    if (!owns) {
      return { ok: false, error: "Solo el supervisor de la célula puede justificar estos baches." }
    }
    const cap = await checkStackCap(
      input.taskId,
      "",
      personId,
      input.gapDate,
      input.windowFrom ?? "",
      input.windowTo ?? "",
      input.minutes,
    )
    if (!cap.ok) return cap
    return runActionResult(() =>
      createJustification({
        ...input,
        memberId: "",
        personId,
        authorUserId: currentUserId,
        windowNetMinutes: cap.windowNetMinutes,
      }),
    )
  }
  const owns = await isSupervisorOwnerOfMember(currentUserId, input.memberId)
  if (!owns) {
    return { ok: false, error: "Solo el supervisor de la célula puede justificar estos baches." }
  }
  const cap = await checkStackCap(
    input.taskId,
    input.memberId,
    null,
    input.gapDate,
    input.windowFrom ?? "",
    input.windowTo ?? "",
    input.minutes,
  )
  if (!cap.ok) return cap
  return runActionResult(() =>
    createJustification({
      ...input,
      personId: null,
      authorUserId: currentUserId,
      windowNetMinutes: cap.windowNetMinutes,
    }),
  )
}

/**
 * Crea una justificación de EXCESO por período (083, R7). Reusa el flujo del
 * slider (motivo/link, inmutabilidad y void de la 065) pero con el anclaje
 * propio (task, member|person, fecha, período). El guard del tope (O2) es
 * server-authoritative: el bucket se recomputa con la MISMA extracción que el
 * diálogo/overview y el pedido se capea a `min(pedido, bucket)`; si supera el
 * remanente apilado se RECHAZA (no se clampea en silencio), igual que la
 * ventana.
 *
 * Paridad de fuentes (R9.1, F6.5): planilla y plataforma recorren el MISMO
 * camino con el MISMO motor — solo cambian el ancla (member vs person) y la
 * extracción (rows de hoja vs entregas de la iniciativa).
 */
async function createExcessJustificationCore(
  currentUserId: string,
  input: CreateGapJustificationInput,
): Promise<ActionResult<GapJustification>> {
  const period = input.excessPeriod
  if (period !== "morning" && period !== "afternoon") {
    return { ok: false, error: "Período inválido." }
  }
  if (isSupabaseTaskId(input.taskId)) {
    const personId = (input.personId ?? "").trim()
    if (!personId) return { ok: false, error: "Faltan datos de la justificación." }
    const owns = await isSupervisorOwnerOfPerson(currentUserId, personId)
    if (!owns) {
      return { ok: false, error: "Solo el supervisor de la célula puede justificar estos baches." }
    }
    const schemaId = input.taskId.slice("supabase:".length)
    const buckets = await loadSupabaseExcessBucketsForPersonDate(
      schemaId,
      personId,
      input.gapDate,
      await getInitiativeToleranceSeconds(schemaId),
    )
    return createExcessFromBucket(input, buckets, period, {
      memberId: "",
      personId,
      authorUserId: currentUserId,
    })
  }
  const memberId = (input.memberId ?? "").trim()
  if (!memberId) return { ok: false, error: "Faltan datos de la justificación." }
  const owns = await isSupervisorOwnerOfMember(currentUserId, memberId)
  if (!owns) {
    return { ok: false, error: "Solo el supervisor de la célula puede justificar estos baches." }
  }
  const task = await queryOne<{ tolerance: number }>(
    "SELECT max_gap_tolerance_seconds AS tolerance FROM tasks WHERE id = ?",
    [input.taskId],
  )
  const toleranceSeconds = Math.max(0, Number(task?.tolerance ?? 0))
  const buckets = await loadSheetExcessBucketsForMemberDate(input.taskId, memberId, input.gapDate, toleranceSeconds)
  return createExcessFromBucket(input, buckets, period, {
    memberId,
    personId: null,
    authorUserId: currentUserId,
  })
}

/**
 * Tope del período + clamp O2 + rechazo del tope apilado, compartido por las
 * dos fuentes (planilla y plataforma): el ancla cambia, la matemática no.
 */
async function createExcessFromBucket(
  input: CreateGapJustificationInput,
  buckets: readonly ExcessBucket[],
  period: ExcessPeriod,
  anchor: { memberId: string; personId: string | null; authorUserId: string },
): Promise<ActionResult<GapJustification>> {
  const bucketSeconds = buckets.find((bucket) => bucket.period === period)?.excessSeconds ?? 0
  const bucketMinutes = bacheMinutes(bucketSeconds)
  if (bucketMinutes <= 0) return { ok: false, error: "No hay exceso pendiente en este período." }
  // O2: el tope de 1 h del bucket limita lo justificable (min(pedido, bucket)).
  const requested = bacheMinutes(clampedExcessJustificationSeconds(input.minutes, bucketSeconds))
  if (requested <= 0) return { ok: false, error: "Minutos inválidos." }
  const stacked = await sumActiveExcessMinutes(
    input.taskId,
    anchor.memberId,
    anchor.personId,
    input.gapDate,
    period,
  )
  if (stacked >= bucketMinutes) {
    return { ok: false, error: "Este período ya está totalmente justificado." }
  }
  const remaining = bucketMinutes - stacked
  if (requested > remaining) {
    return { ok: false, error: `Solo quedan ${remaining}′ pendientes.` }
  }
  return runActionResult(() =>
    createJustification({
      ...input,
      // El clamp O2 se persiste: se guarda `min(pedido, bucket)`, no el pedido crudo.
      minutes: requested,
      anchorKind: "excess",
      excessPeriod: period,
      memberId: anchor.memberId,
      personId: anchor.personId,
      authorUserId: anchor.authorUserId,
    }),
  )
}

/**
 * Suma apilada de minutos de exceso activos de una (task, member|person, fecha,
 * período). El ancla persona manda cuando viene (Supabase), igual que
 * `gapExcessJustificationKey`.
 */
async function sumActiveExcessMinutes(
  taskId: string,
  memberId: string,
  personId: string | null,
  excessDate: string,
  period: ExcessPeriod,
): Promise<number> {
  const cleanPersonId = (personId ?? "").trim()
  if (cleanPersonId) {
    const row = await queryOne<{ s: number }>(
      `SELECT COALESCE(SUM(minutes), 0) AS s FROM gap_justifications
       WHERE task_id = ? AND person_id = ? AND anchor_kind = 'excess'
         AND excess_date = ? AND excess_period = ? AND status = 'active'`,
      [taskId, cleanPersonId, excessDate, period],
    )
    return Number(row?.s ?? 0)
  }
  const row = await queryOne<{ s: number }>(
    `SELECT COALESCE(SUM(minutes), 0) AS s FROM gap_justifications
     WHERE task_id = ? AND member_id = ? AND anchor_kind = 'excess'
       AND excess_date = ? AND excess_period = ? AND status = 'active'`,
    [taskId, memberId.trim(), excessDate, period],
  )
  return Number(row?.s ?? 0)
}

/**
 * Tope apilado server-side (spec baches-partial-justify 2026-09-21): la SUMA
 * de parciales activos de la MISMA clave nunca supera el neto. Se RECHAZA
 * (no se clampeea en silencio) para preservar la exactitud auditora
 * motivo→minutos: el slider de la UI ya se pre-clampea al resto, este gate
 * cubre llamadas directas/API.
 *
 * Auditoría 2026-09-30 — el tope NO es el neto del SPAN. Para una ventana INTRA
 * el `from/to` es el span completo de la fila pero los segundos que justifica
 * son el remanente `net − M`, así que topear con `netMinutesOfWindowHM` dejaba
 * M minutos de margen y una fila podía quedar registrada con más minutos de los
 * que el bache tiene. `resolveBacheWindowNetMinutes` devuelve el neto que los
 * lectores usan para esa ventana (remanente intra, `G` inter); `null` = la
 * ventana no es un bache vigente (una justificación huérfana): ahí se conserva
 * el neto del span para no cambiar ese flujo, y el clamp de escritura de la
 * fila queda en manos del repo.
 */
async function checkStackCap(
  taskId: string,
  memberId: string,
  personId: string | null,
  gapDate: string,
  windowFrom: string,
  windowTo: string,
  requestedMinutes: number,
): Promise<{ ok: true; windowNetMinutes: number | null } | { ok: false; error: string }> {
  const resolved = await resolveBacheWindowNetMinutes({ taskId, memberId, personId, gapDate, windowFrom, windowTo })
  const net = resolved ?? netMinutesOfWindowHM(windowFrom, windowTo)
  // Ventana o minutos inválidos: los valida el repo con su mensaje canónico.
  if (!(net > 0)) return { ok: true, windowNetMinutes: resolved }
  if (!Number.isInteger(requestedMinutes) || requestedMinutes <= 0) {
    return { ok: true, windowNetMinutes: resolved }
  }
  const stacked = await sumActiveMinutes(taskId, memberId, personId, gapDate, windowFrom, windowTo)
  if (stacked >= net) {
    return { ok: false, error: "Esta ventana ya está totalmente justificada." }
  }
  const requested = Math.max(0, Math.min(requestedMinutes, net))
  const remaining = net - stacked
  if (requested > remaining) {
    return { ok: false, error: `Solo quedan ${remaining}′ pendientes.` }
  }
  return { ok: true, windowNetMinutes: resolved }
}

async function sumActiveMinutes(
  taskId: string,
  memberId: string,
  personId: string | null,
  gapDate: string,
  windowFrom: string,
  windowTo: string,
): Promise<number> {
  const cleanPersonId = (personId ?? "").trim()
  if (cleanPersonId) {
    const row = await queryOne<{ s: number }>(
      `SELECT COALESCE(SUM(minutes), 0) AS s FROM gap_justifications
       WHERE task_id = ? AND person_id = ? AND gap_date = ?
         AND window_from = ? AND window_to = ? AND status = 'active'`,
      [taskId, cleanPersonId, gapDate, windowFrom, windowTo],
    )
    return Number(row?.s ?? 0)
  }
  const row = await queryOne<{ s: number }>(
    `SELECT COALESCE(SUM(minutes), 0) AS s FROM gap_justifications
     WHERE task_id = ? AND member_id = ? AND gap_date = ?
       AND window_from = ? AND window_to = ? AND status = 'active'`,
    [taskId, (memberId ?? "").trim(), gapDate, windowFrom, windowTo],
  )
  return Number(row?.s ?? 0)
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
        minutes: Number(j.minutes),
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
      minutes: Number(j.minutes),
    }))
  })
}
