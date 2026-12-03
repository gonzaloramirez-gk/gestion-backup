"use server"

/**
 * Server actions de /guardias — solo supervisor o PM (misma guard que
 * /seguimiento pero sin exigir supervisor: la dinámica de guardias es
 * colaborativa entre células). Toda mutación revalida la ruta.
 */
import { revalidatePath } from "next/cache"

import { mutate } from "@/lib/db/query-switch"
import {
  getPersonByCanonical,
  getPersonByEmail,
  getPersonById,
} from "@/lib/db/repos/people-switch"
import {
  deleteSlackPersonLink,
  getSlackPersonLink,
  upsertSlackPersonLink,
} from "@/lib/db/repos/slack-person-links-switch"
import {
  upsertWeekendQuota,
  setWeekendPollDates,
  upsertWeekendAssignment,
  setWeekendOnDuty,
  deleteWeekendAssignmentsForDate,
  addManualCandidate,
  deleteManualCandidate,
  getGuardHistory,
  getWeekendAssignmentsWithNamesInRange,
  upsertWeekendDraft,
  clearWeekendDraft,
  requestWeekendScan,
  requestWeekendPost,
  backfillWeekendReactionPerson,
  clearWeekendReactionPerson,
} from "@/lib/db/repos/weekend-switch"
import { buildWeekendPollText } from "@/lib/services/slack-weekend-poll"
import { getGuardiasHolidaysSet } from "@/lib/services/holidays"
import { addDays, isISODate } from "@/lib/domain/date"
import { normalizePersonName } from "@/lib/domain/person"
import { listGuardiasPreloadedUsers } from "@/lib/db/repos/users-switch"
import {
  resolveGuardiasWindow,
  buildGuardiasHistorialDays,
  type GuardiasHistorialDay,
} from "./guardias-board-core"
import type { WeekendDayChoice } from "@/lib/db/schema"
import { requireGuardiasUser } from "./guardias-auth"

export type GuardiasActionResult = { ok: boolean; error?: string; disabled?: boolean }

function toError(error: unknown): GuardiasActionResult {
  return { ok: false, error: error instanceof Error ? error.message : "Error inesperado" }
}

/**
 * Pide un sync a la VPS (Vercel nunca llama a Slack por cuota free).
 * Encola una fila en weekend_sync_requests que el worker consume con
 * force=true; la UI lee el último estado persistido en Turso.
 */
export async function rescanGuardiasAction(): Promise<GuardiasActionResult & { summary?: string }> {
  try {
    const userId = await requireGuardiasUser()
    await requestWeekendScan(userId)
    revalidatePath("/guardias")
    return {
      ok: true,
      summary: "Pedido enviado a la VPS — el worker lo procesa en minutos",
    }
  } catch (error) {
    return toError(error)
  }
}

/**
 * Pide la publicación de la encuesta oficial (plantilla
 * buildWeekendPollText). Vercel solo encola: la publicación en Slack la hace
 * el worker de la VPS. El post manual sigue soportado: el sync detecta el
 * mensaje más reciente con el legend en el canal general.
 */
export async function postWeekendPollAction(
  channelId: string,
  saturdayDate: string,
  sundayDate: string,
  hours?: string,
): Promise<GuardiasActionResult & { ts?: string; text?: string }> {
  try {
    const userId = await requireGuardiasUser()
    const channel = channelId.trim()
    if (!channel) return { ok: false, error: "Falta el canal" }
    for (const date of [saturdayDate, sundayDate]) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: "Fecha inválida" }
    }
    const trimmedHours = hours?.trim() ?? ""
    if (trimmedHours.length > 40) return { ok: false, error: "Horario inválido" }
    // Ventana por feriado (T2/T3): si el viernes o el lunes pegado al finde es
    // feriado, la encuesta publicada refleja los días reales. Best-effort: sin
    // cache de feriados se publica la leyenda normal.
    let extraDay: "friday" | "monday" | null = null
    if (isISODate(saturdayDate) && isISODate(sundayDate)) {
      try {
        const holidayDates = await getGuardiasHolidaysSet(
          addDays(saturdayDate, -1),
          addDays(sundayDate, 1),
        )
        extraDay = resolveGuardiasWindow(saturdayDate, sundayDate, holidayDates).extraDay
      } catch {
        extraDay = null
      }
    }
    const text = buildWeekendPollText(saturdayDate, sundayDate, {
      hours: trimmedHours || undefined,
      extraDay,
    })
    await requestWeekendPost(
      { channelId: channel, text, saturdayDate, sundayDate },
      userId,
    )
    return { ok: true, text }
  } catch (error) {
    return toError(error)
  }
}

/**
 * Vincula un usuario de Slack a una persona. El input puede ser: el id interno
 * (people.id, ej. juan.perez), el canonical name, el email (people.google_email
 * o un @ en general), o un id canónico nuevo (ej. juan.perez) que se asegura
 * en people igual que hace saveGuardiasAction. Además del vínculo manual,
 * rellena YA el person_id NULL de las reacciones guardadas de ese Slack ID
 * (backfill) para que la ficha se pueda arrastrar sin esperar el próximo scan.
 */
export async function linkSlackPersonAction(
  slackUserId: string,
  personInput: string,
): Promise<GuardiasActionResult & { personId?: string }> {
  try {
    const userId = await requireGuardiasUser()
    const slackId = slackUserId.trim()
    const input = personInput.trim()
    if (!slackId || !input) {
      return { ok: false, error: "Faltan datos para vincular" }
    }

    // Resolución en orden: id interno → canonical name → email; si el input
    // tiene forma de canonical id, se asegura la fila en people y se usa ese id.
    let personId = (await getPersonById(input))?.id
    if (!personId) personId = (await getPersonByCanonical(input))?.id
    if (!personId && input.includes("@")) {
      const byEmail = await getPersonByEmail(input)
      if (!byEmail) return { ok: false, error: "No hay ninguna persona con ese email" }
      personId = byEmail.id
    }
    if (!personId && /^[a-z0-9]+([._-][a-z0-9]+)*$/.test(input) && input.length <= 80) {
      // El vínculo referencia people(id): aseguramos la fila del id canónico
      // igual que saveGuardiasAction (no pisa display_name existente).
      const pretty = input
        .split(".")
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" ")
      await mutate(
        "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (canonical_name) DO NOTHING",
        [input, input, pretty || input, new Date().toISOString()],
      )
      personId = input
    }
    if (!personId) {
      return {
        ok: false,
        error: "ID inválido: usá el id interno (ej. juan.perez) o el email de la persona",
      }
    }

    await upsertSlackPersonLink(slackId, personId, userId)
    // Reemplazo inmediato del id desconocido en las reacciones ya guardadas.
    await backfillWeekendReactionPerson(slackId, personId)
    revalidatePath("/guardias")
    return { ok: true, personId }
  } catch (error) {
    return toError(error)
  }
}

/**
 * Desvincula un usuario de Slack (vuelve a "sin vincular"). Antes de borrar el
 * vínculo, revierte el backfill de las reacciones que apuntaban a esa persona
 * (solo ese slack_user_id + personId) para que la ficha vuelva a quedar bloqueada.
 */
export async function unlinkSlackPersonAction(slackUserId: string): Promise<GuardiasActionResult> {
  try {
    await requireGuardiasUser()
    const key = slackUserId.trim()
    const link = await getSlackPersonLink(key)
    if (link) await clearWeekendReactionPerson(key, link.personId)
    await deleteSlackPersonLink(key)
    revalidatePath("/guardias")
    return { ok: true }
  } catch (error) {
    return toError(error)
  }
}

/** Cupo (slots) para una fecha — dinámico por semana. */
export async function setQuotaAction(date: string, slots: number): Promise<GuardiasActionResult> {
  try {
    await requireGuardiasUser()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(slots) || slots < 0 || slots > 30) {
      return { ok: false, error: "Cupo inválido" }
    }
    await upsertWeekendQuota(date, Math.round(slots))
    revalidatePath("/guardias")
    return { ok: true }
  } catch (error) {
    return toError(error)
  }
}

/** Corrige las fechas de la encuesta cuando el parse falló o vino mal. */
export async function editPollDatesAction(
  pollId: string,
  saturdayDate: string | null,
  sundayDate: string | null,
): Promise<GuardiasActionResult> {
  try {
    await requireGuardiasUser()
    for (const date of [saturdayDate, sundayDate]) {
      if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { ok: false, error: "Fecha inválida" }
      }
    }
    await setWeekendPollDates(pollId, saturdayDate, sundayDate)
    revalidatePath("/guardias")
    return { ok: true }
  } catch (error) {
    return toError(error)
  }
}

/**
 * "Guardar decisiones": reemplaza las asignaciones REALES de cada día
 * (quedó trabajando). La única fuente de verdad para los colores de
 * sugerencia del próximo finde. delete + insert en una pasada por día.
 *
 * Asegura filas en people para supervisores (o cualquier personId sin fila)
 * antes de insertar asignaciones: weekend_assignments.person_id referencia a
 * people(id) y los supervisores precargados en el pool pueden no tener fila
 * (no son members). Idempotente, no pisa display_name existente.
 *
 * onDutyPersonIds (migración 060): supervisores de guardia ese día. Viaja en
 * el payload porque el delete + insert borraría el flag si no se reinsertara.
 */
export async function saveGuardiasAction(
  input: { date: string; personIds: string[]; onDutyPersonIds?: string[] }[],
): Promise<GuardiasActionResult> {
  try {
    const userId = await requireGuardiasUser()
    for (const day of input) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day.date) || day.personIds.length > 30) {
        return { ok: false, error: "Asignaciones inválidas" }
      }
      const unique = [...new Set(day.personIds.map((id) => id.trim()).filter(Boolean))]
      const onDuty = new Set((day.onDutyPersonIds ?? []).map((id) => id.trim()).filter(Boolean))
      for (const personId of unique) {
        const pretty = personId
          .split(".")
          .filter(Boolean)
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
          .join(" ")
        await mutate(
          "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (canonical_name) DO NOTHING",
          [personId, personId, pretty || personId, new Date().toISOString()],
        )
      }
      await deleteWeekendAssignmentsForDate(day.date)
      for (const personId of unique) {
        await upsertWeekendAssignment(day.date, personId, userId, onDuty.has(personId))
      }
    }
    revalidatePath("/guardias")
    return { ok: true }
  } catch (error) {
    return toError(error)
  }
}

/**
 * Toggle inmediato "de guardia" sobre una celda ya guardada (migración 060).
 * Solo supervisores; los trabajadores siempre se exportan y no usan el flag.
 * Si la celda aún no está guardada no hay fila que actualizar: el tablero
 * mantiene el estado local y lo persiste con el próximo Guardar.
 */
export async function toggleWeekendOnDutyAction(
  date: string,
  personId: string,
  onDuty: boolean,
): Promise<GuardiasActionResult & { persisted?: boolean }> {
  try {
    await requireGuardiasUser()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !personId.trim() || typeof onDuty !== "boolean") {
      return { ok: false, error: "Datos inválidos" }
    }
    const persisted = await setWeekendOnDuty(date, personId.trim(), onDuty)
    revalidatePath("/guardias")
    return { ok: true, persisted }
  } catch (error) {
    return toError(error)
  }
}

const MANUAL_CHOICES: WeekendDayChoice[] = ["both", "saturday", "sunday", "none", "monday", "tuesday"]

/** Agrega (o actualiza) un candidato manual — guardias sin Slack.
 * Defensa: choice none no se guarda (no trabaja y no interesa); si llega,
 * limpia la fila existente de esa célula y persona. */
export async function addGuardiasCandidateAction(
  celula: string,
  personId: string,
  choice: string,
): Promise<GuardiasActionResult> {
  try {
    const userId = await requireGuardiasUser()
    if (!celula.trim() || !personId.trim() || !MANUAL_CHOICES.includes(choice as WeekendDayChoice)) {
      return { ok: false, error: "Datos inválidos" }
    }
    if ((choice as WeekendDayChoice) === "none") {
      await deleteManualCandidate(celula.trim(), personId.trim())
      revalidatePath("/guardias")
      return { ok: true }
    }
    await addManualCandidate(celula.trim(), personId.trim(), choice as WeekendDayChoice, userId)
    revalidatePath("/guardias")
    return { ok: true }
  } catch (error) {
    return toError(error)
  }
}

/** Quita un candidato manual de la célula. */
export async function removeGuardiasCandidateAction(
  celula: string,
  personId: string,
): Promise<GuardiasActionResult> {
  try {
    await requireGuardiasUser()
    await deleteManualCandidate(celula.trim(), personId.trim())
    revalidatePath("/guardias")
    return { ok: true }
  } catch (error) {
    return toError(error)
  }
}

/**
 * Borrador persistido del finde (tabla weekend_drafts, debounce 12s desde el
 * tablero). No toca asignaciones reales ni revalida: solo sobrevive a la
 * recarga con "Borrador de X sin guardar". Se limpia con el Guardar.
 * Kill-switch: con GUARDIAS_DRAFTS_ENABLED=0 no escribe en la base y
 * devuelve { ok: true, disabled: true }.
 */
export async function saveWeekendDraftAction(input: {
  weekendKey: string
  saturdayDate: string
  sundayDate: string
  sabKeys: string[]
  domKeys: string[]
  onDutyKeys: string[]
  rows: Array<{ sab: string | null; dom: string | null }>
}): Promise<GuardiasActionResult> {
  if (process.env.GUARDIAS_DRAFTS_ENABLED === "0") {
    return { ok: true, disabled: true }
  }
  try {
    const userId = await requireGuardiasUser()
    const { getUserById } = await import("@/lib/db/repos/users-switch")
    const user = await getUserById(userId)
    const weekendKey = input.weekendKey.trim()
    if (!weekendKey || !/^\d{4}-\d{2}-\d{2}$/.test(input.saturdayDate) || !/^\d{4}-\d{2}-\d{2}$/.test(input.sundayDate)) {
      return { ok: false, error: "Borrador inválido" }
    }
    const clean = (keys: string[]) =>
      keys.filter((key): key is string => typeof key === "string" && key.length > 0).slice(0, 60)
    const cleanRows = (Array.isArray(input.rows) ? input.rows : []).slice(0, 60).map((row) => ({
      sab: typeof row?.sab === "string" ? row.sab : null,
      dom: typeof row?.dom === "string" ? row.dom : null,
    }))
    await upsertWeekendDraft({
      weekendKey,
      saturdayDate: input.saturdayDate,
      sundayDate: input.sundayDate,
      payload: JSON.stringify({
        sabKeys: clean(input.sabKeys ?? []),
        domKeys: clean(input.domKeys ?? []),
        onDutyKeys: clean(input.onDutyKeys ?? []),
        rows: cleanRows,
      }),
      updatedBy: userId,
      updatedByName: user?.username ?? null,
    })
    return { ok: true }
  } catch (error) {
    return toError(error)
  }
}

/** Descarta el borrador persistido (al Guardar o al descartar manual). */
export async function clearWeekendDraftAction(weekendKey: string): Promise<GuardiasActionResult> {
  try {
    await requireGuardiasUser()
    if (!weekendKey.trim()) return { ok: false, error: "Borrador inválido" }
    await clearWeekendDraft(weekendKey.trim())
    return { ok: true }
  } catch (error) {
    return toError(error)
  }
}

/**
 * Historial de guardias de una persona (fetch bajo demanda para el menú ⋮).
 * Devuelve fechas ISO descendentes, límite 1–30 (default 10).
 */
export async function getGuardHistoryAction(
  personId: string,
  limit = 10,
): Promise<GuardiasActionResult & { dates?: string[] }> {
  try {
    await requireGuardiasUser()
    const trimmed = personId.trim()
    if (!trimmed) return { ok: false, error: "Falta la persona" }
    const dates = await getGuardHistory(trimmed, limit)
    return { ok: true, dates }
  } catch (error) {
    return toError(error)
  }
}

/**
 * PersonIds canónicos del roster precargado del tablero (supervisores + PMs):
 * la MISMA fuente que clasifica `isSupervisor` en `packRows`, así el historial
 * agrupa igual que el armado. El username del usuario se normaliza al personId
 * canónico (`normalizePersonName`), que es la clave que guardan las
 * asignaciones. Best-effort: un fallo del roster degrada a set vacío.
 */
async function loadGuardiasSupervisorPersonIds(): Promise<Set<string>> {
  try {
    const users = await listGuardiasPreloadedUsers()
    return new Set(
      users
        .map((user) => normalizePersonName(user.username))
        .filter((id): id is string => id !== null),
    )
  } catch {
    return new Set()
  }
}

/**
 * Historial READ-ONLY de un finde pasado (T1/T7, "Ver anteriores"): por cada
 * día real (sáb/dom y, si hubo, el viernes/lunes pegado) devuelve quién trabajó,
 * separado en usuarios y supervisores, con el super de guardia marcado. Lee
 * weekend_assignments + people + el roster precargado y agrupa con el core
 * puro — nunca escribe ni toca el tablero actual. Fechas inválidas → { ok:false }.
 */
export async function getGuardiasHistorialAction(
  saturdayISO: string,
  sundayISO: string,
): Promise<
  GuardiasActionResult & {
    saturdayDate?: string
    sundayDate?: string
    days?: GuardiasHistorialDay[]
  }
> {
  try {
    await requireGuardiasUser()
    if (!isISODate(saturdayISO) || !isISODate(sundayISO)) {
      return { ok: false, error: "Fecha inválida" }
    }
    const start = saturdayISO <= sundayISO ? saturdayISO : sundayISO
    const end = saturdayISO <= sundayISO ? sundayISO : saturdayISO
    const rows = await getWeekendAssignmentsWithNamesInRange(
      addDays(start, -1),
      addDays(end, 1),
    )
    const supervisorPersonIds = await loadGuardiasSupervisorPersonIds()
    return {
      ok: true,
      saturdayDate: saturdayISO,
      sundayDate: sundayISO,
      days: buildGuardiasHistorialDays(
        rows,
        saturdayISO,
        sundayISO,
        (personId) => supervisorPersonIds.has(personId),
      ),
    }
  } catch (error) {
    return toError(error)
  }
}
