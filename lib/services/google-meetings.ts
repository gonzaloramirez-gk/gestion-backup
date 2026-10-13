/**
 * Orquestación de Google Calendar (Fase 2 google-calendar-meetings).
 *
 * `refreshMeetingsForPerson` trae las reuniones del día ART de una persona y
 * las persiste en person_meetings (transaccional, devuelve las nuevas).
 * `refreshAllMeetings` itera las personas con calendario vinculado (worker
 * horario). Token revocado → limpia la vinculación + notifica re-vincular.
 * Todo best-effort: un fallo de Google NUNCA rompe el sync.
 */
import { addDays, todayISO } from "@/lib/domain/date"
import { getGoogleRefreshToken, getPersonById, setGoogleRefreshToken } from "@/lib/db/repos/people-switch"
import { getPersonsByIds } from "@/lib/db/repos/people-switch"
import {
  listMeetingsByPersonAndDay,
  listMeetingsByPersonsInRange,
  listMeetingsInWindow,
  listPersonsWithCalendar,
  replaceMeetingsForDay,
  type Meeting,
  type MeetingInput,
} from "@/lib/db/repos/meetings-switch"
import { listSheetRowsByMembersAndDate } from "@/lib/db/repos/task-sheets-switch"
import { enqueueRecomputeDates } from "@/lib/db/repos/task-recompute-queue-switch"
import { CalendarRateLimitError, getCalendarAccessToken, listDayEvents, RevokedTokenError } from "@/lib/services/calendar"
import { cellSupervisorTargets, notify, type NotificationTarget } from "@/lib/services/notifications"
import { listSupervisorsByCelula } from "@/lib/db/repos/users-switch"
import type { User } from "@/lib/domain"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import type { SyncJobBudget } from "@/lib/services/sync-jobs"

export type RefreshResult = {
  /** "linked" = había token; "none" = sin calendario vinculado. */
  status: "linked" | "none" | "revoked" | "error"
  meetings: number
  newEventIds: string[]
}

/**
 * Tick de reuniones (2026-09-16): cada 20 min dentro del horario laboral
 * (`isWorkTime` lo decide el worker). `MEETING_REFRESH_MINUTES` (default 20)
 * permite tunearlo por env sin tocar código. Función pura del guard para
 * tests (`isMeetingRefreshDue`).
 */
export const MEETING_REFRESH_MINUTES_DEFAULT = 20

/** Minutos configurados del tick de meetings (env `MEETING_REFRESH_MINUTES`, default 20). */
export function meetingRefreshMinutes(): number {
  const raw = Number(process.env.MEETING_REFRESH_MINUTES ?? MEETING_REFRESH_MINUTES_DEFAULT)
  return Number.isFinite(raw) && raw > 0 ? raw : MEETING_REFRESH_MINUTES_DEFAULT
}

/** Intervalo del tick de meetings en ms (para el guard del worker). */
export function meetingRefreshIntervalMs(): number {
  return meetingRefreshMinutes() * 60 * 1000
}

/**
 * ¿Toca refrescar? Puro: `lastMs <= 0` (primer tick) o `nowMs - lastMs >=
 * intervalMs`. El worker combina con `isWorkTime` (fuera de ventana no corre
 * ni se marca).
 */
export function isMeetingRefreshDue(lastMs: number, nowMs: number, intervalMs?: number): boolean {
  const interval = intervalMs ?? meetingRefreshIntervalMs()
  if (!Number.isFinite(nowMs)) return false
  if (!Number.isFinite(lastMs) || lastMs <= 0) return true
  return nowMs - lastMs >= interval
}

/** Fecha ART → ISO UTC del inicio/fin de ese día calendario (ART = UTC-3). */
export function dayWindow(dateArt: string): { timeMin: string; timeMax: string } {
  return {
    timeMin: `${dateArt}T03:00:00.000Z`,
    timeMax: `${addDays(dateArt, 1)}T03:00:00.000Z`,
  }
}

/**
 * U3a-2 — intención DURABLE del recompute forzado por reuniones nuevas.
 *
 * El tick armaba `changedPersonIds` EN MEMORIA y recomputaba después de
 * persistir; un corte en el medio dejaba los eventos guardados (ya no son
 * "nuevos") y esas (tarea, fecha) no se recalculaban nunca, sin error visible.
 * Acá se encolan en `task_recompute_queue` ANTES de persistir el día: la cola
 * es idempotente por (task_id, date) y la drena el job de recompute, así que la
 * próxima invocación las levanta aunque el proceso muera entre escrituras.
 */
async function enqueueMeetingRecomputeForPerson(personId: string, dateArt: string): Promise<void> {
  try {
    const roster = await listMembersGlobalWithPerson()
    const memberIds = roster.filter((m) => m.personId === personId).map((m) => m.id)
    if (memberIds.length === 0) return
    const rows = await listSheetRowsByMembersAndDate(memberIds, dateArt)
    const taskIds = [...new Set(rows.map((row) => row.taskId))]
    for (const taskId of taskIds) {
      await enqueueRecomputeDates(taskId, [dateArt])
    }
  } catch {
    // Best-effort: la cola no es la autoridad; el recompute en memoria del
    // tick (sync-jobs) sigue corriendo tras el refresh.
  }
}

/**
 * Refresca las reuniones del día de una persona con calendario vinculado.
 * Persiste y devuelve las nuevas (para la notificación de Fase 4).
 * `deps` permite inyectar listDayEvents/getCalendarAccessToken falsos en
 * tests (100% offline).
 */
export async function refreshMeetingsForPerson(
  personId: string,
  deps: {
    listDayEvents?: typeof listDayEvents
    getCalendarAccessToken?: typeof getCalendarAccessToken
  } = {},
): Promise<RefreshResult> {
  const listEvents = deps.listDayEvents ?? listDayEvents
  const getAccessToken = deps.getCalendarAccessToken ?? getCalendarAccessToken
  const refreshToken = await getGoogleRefreshToken(personId)
  if (!refreshToken) return { status: "none", meetings: 0, newEventIds: [] }

  try {
    const accessToken = await getAccessToken(refreshToken)
    const dateArt = todayISO()
    const { timeMin, timeMax } = dayWindow(dateArt)
    const events = await listEvents(accessToken, timeMin, timeMax)

    const inputs: MeetingInput[] = events.map((e) => ({
      googleEventId: e.id,
      title: e.title,
      // Normalizar a ISO UTC: la comparación de ventanas (listMeetingsInWindow)
      // es textual, así que todos los timestamps deben compartir formato.
      start: new Date(e.start).toISOString(),
      end: new Date(e.end).toISOString(),
      status: e.status,
    }))
    // U3a-2 — intención DURABLE del recompute, encolada DOS veces: antes y
    // después de persistir el día. La cola es idempotente por (task_id, date)
    // (`ON CONFLICT DO UPDATE` sobre requested_at), así que el segundo encolado
    // no duplica trabajo: solo garantiza que la última palabra la tenga el
    // estado ya persistido.
    //   - 1er encolado (antes de `replaceMeetingsForDay`): un corte entre el
    //     encolado y el reemplazo deja la intención escrita; recomputar con las
    //     reuniones viejas es idempotente y sin daño. Sin él, un corte entre
    //     persistir y lo de después no dejaría rastro.
    //   - 2do encolado (después de `replaceMeetingsForDay`): si el drenador ya
    //     había consumido la entrada anterior (list + recompute + clear) antes
    //     del reemplazo, la cola quedaba vacía y el estado nuevo nadie lo
    //     anunciaba. Este encolado es el que reabre la fecha con el estado
    //     persistido. Se hace pegado al reemplazo para minimizar la ventana.
    // Sin eventos nuevos no se encola, para no forzar recomputes en cada
    // refresh de 20min.
    const persisted = await listMeetingsByPersonAndDay(personId, dateArt)
    const persistedIds = new Set(persisted.map((m) => m.googleEventId))
    const hasNewEvents = inputs.some((m) => !persistedIds.has(m.googleEventId))
    if (hasNewEvents) {
      await enqueueMeetingRecomputeForPerson(personId, dateArt)
    }
    const { newEventIds } = await replaceMeetingsForDay(personId, dateArt, inputs)
    if (hasNewEvents) {
      await enqueueMeetingRecomputeForPerson(personId, dateArt)
    }
    // Notificar las reuniones nuevas (best-effort, no rompe el refresh).
    await notifyNewMeetings(personId, inputs, newEventIds)
    return { status: "linked", meetings: inputs.length, newEventIds }
  } catch (error) {
    if (error instanceof RevokedTokenError) {
      // Token revocado: limpiar la vinculación y avisar al supervisor.
      await setGoogleRefreshToken(personId, null)
      await notifyCalendarRelink(personId)
      return { status: "revoked", meetings: 0, newEventIds: [] }
    }
    if (error instanceof CalendarRateLimitError) {
      // 429: best-effort, reintento en el próximo tick. Data previa intacta.
      return { status: "error", meetings: 0, newEventIds: [] }
    }
    throw error
  }
}

/** Refresca TODAS las personas con calendario vinculado (worker cada 20min). */
export async function refreshAllMeetings(budget?: SyncJobBudget): Promise<{
  refreshed: number
  linked: number
  /** Personas con eventos NUEVOS en este refresh (para forzar recompute aunque el CSV siga igual). */
  changedPersonIds: string[]
  newEvents: number
}> {
  const persons = await listPersonsWithCalendar()
  // U3b-2 — presupuesto OPCIONAL. SIN `budget`, `ordered` es el array tal cual
  // lo devuelve el repo: mismo alcance y mismo orden que el daemon de hoy. CON
  // `budget`, orden determinista estable por `id`.
  //
  // No existe marcador de "último refresh" por persona: la tabla `people` solo
  // tiene `google_calendar_linked_at`, que se escribe al vincular y NO cambia
  // en cada refresh, así que ordenar por él fijaría siempre el mismo prefijo y
  // dejaría el resto sin atender. `person_meetings.updated_at` existe pero solo
  // se toca cuando hay eventos (las personas sin eventos del día no dejan
  // marca), así que tampoco sirve como staleness. Sin poder agregar estado
  // nuevo (fuera de alcance), el criterio más cercano es `id` ascendente.
  // Residual documentado: con orden fijo, la equidad depende de que el barrido
  // completo avance; si el cupo corta siempre el mismo prefijo, la cola no
  // rota (no hay, en este nivel, con qué rotarla sin inventar estado).
  const ordered = budget
    ? [...persons].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    : persons
  let refreshed = 0
  let linked = 0
  const changedPersonIds: string[] = []
  let newEvents = 0
  for (const person of ordered) {
    // Deadline/cupo ANTES de cada persona: la unidad es la persona, y su
    // refresh corre ENTERO (encolado de recompute + persistencia transaccional
    // incluidos), así que un corte nunca deja a una persona a medio refrescar;
    // lo no visitado queda entero para la próxima invocación. Sin presupuesto
    // no corta nunca y `refreshed` termina valiendo `persons.length`, igual
    // que hoy.
    if (budget && (refreshed >= budget.maxItems || Date.now() >= budget.deadlineAt)) break
    refreshed += 1
    try {
      const result = await refreshMeetingsForPerson(person.id)
      if (result.status === "linked") linked += 1
      if (result.newEventIds.length > 0) {
        changedPersonIds.push(person.id)
        newEvents += result.newEventIds.length
      }
    } catch {
      // Best-effort por persona: un fallo no frena al resto.
    }
  }
  return { refreshed, linked, changedPersonIds, newEvents }
}

/**
 * Reuniones del calendario admin: mapea member → persona → reuniones en un
 * rango de fechas ART. Devuelve Map<memberId, Meeting[]> (una persona puede
 * tener varios members en distintas células; todas reciben sus reuniones).
 */
export async function listMeetingsByMembers(
  members: Array<{ id: string; personId: string | null }>,
  fromDate: string,
  toDate: string,
): Promise<Map<string, Meeting[]>> {
  const personIds = [
    ...new Set(members.map((m) => m.personId).filter((x): x is string => Boolean(x))),
  ]
  const meetings = await listMeetingsByPersonsInRange(personIds, fromDate, toDate)

  const personToMembers = new Map<string, string[]>()
  for (const m of members) {
    if (!m.personId) continue
    const list = personToMembers.get(m.personId)
    if (list) list.push(m.id)
    else personToMembers.set(m.personId, [m.id])
  }

  const byMember = new Map<string, Meeting[]>()
  for (const meeting of meetings) {
    const memberIds = personToMembers.get(meeting.personId)
    if (!memberIds) continue
    for (const memberId of memberIds) {
      let arr = byMember.get(memberId)
      if (!arr) {
        arr = []
        byMember.set(memberId, arr)
      }
      arr.push(meeting)
    }
  }
  return byMember
}

/** Notifica al supervisor (célula) + PM que la persona debe re-vincular. */
async function notifyCalendarRelink(personId: string): Promise<void> {
  try {
    const targets = await cellSupervisorTargets(personId)
    const fallback: NotificationTarget[] = [{ role: "supervisor" }, { role: "pm" }]
    await notify({
      type: "sync-error",
      severity: "warning",
      uniqueKey: `calendar-relink:${personId}`,
      metadata: {
        taskTitle: "Calendario",
        error: "El acceso al calendario de Google se revocó — pedile que vuelva a iniciar sesión.",
      },
      targets: targets ?? fallback,
    })
  } catch {
    // Best-effort: la notificación nunca rompe el refresh.
  }
}

/** Display name de la persona (fallback: id). */
async function personDisplayName(personId: string): Promise<string> {
  const person = await getPersonById(personId)
  return person?.displayName ?? personId
}

/** Célula de la persona (para el filtro por célula del PM en las prefs). */
async function personCelula(personId: string): Promise<string | null> {
  const members = await listMembersGlobalWithPerson()
  return members.find((m) => m.personId === personId)?.celula ?? null
}

/** Targets de reuniones: supervisores de la célula de la persona + PM. */
async function meetingTargets(personId: string): Promise<NotificationTarget[]> {
  const scoped = await cellSupervisorTargets(personId)
  return scoped ?? [{ role: "supervisor" }, { role: "pm" }]
}

/**
 * Notifica las reuniones NUEVAS (Fase 4): `{nombre} tiene una reunión
 * programada: {título}`. Idempotente por uniqueKey (una por evento).
 */
async function notifyNewMeetings(personId: string, inputs: MeetingInput[], newEventIds: string[]): Promise<void> {
  if (newEventIds.length === 0) return
  const displayName = await personDisplayName(personId)
  const celula = await personCelula(personId)
  const targets = await meetingTargets(personId)
  for (const input of inputs) {
    if (!newEventIds.includes(input.googleEventId)) continue
    try {
      await notify({
        type: "meeting-new",
        severity: "info",
        uniqueKey: `meeting:new:${personId}:${input.googleEventId}`,
        metadata: { memberName: displayName, title: input.title, start: input.start, celula },
        targets,
      })
    } catch {
      // Best-effort por evento.
    }
  }
}

/**
 * "Se encuentra en una reunión en este momento" (Fase 4): consulta la BD
 * local (person_meetings) — SIN tocar Google — por reuniones que caen en
 * [now, now+5min). Idempotente por uniqueKey: un mismo evento solo notifica
 * una vez, aunque el tick lo vuelva a ver en varios ciclos.
 */
export async function detectMeetingsNow(now: Date = new Date()): Promise<number> {
  const windowEnd = new Date(now.getTime() + 5 * 60 * 1000)
  const meetings = await listMeetingsInWindow(windowEnd.toISOString(), now.toISOString())
  if (meetings.length === 0) return 0
  // CAPA 1: UNA sola carga del roster + UNA query IN de personas por tick
  // (antes: 1 roster scan + 1 SELECT persona + 1 scan de supervisores POR
  // reunión). Reglas idénticas a los helpers por fila: displayName de
  // people (fallback id), célula del primer match del roster (ordenado por
  // nombre, igual que el .find anterior) y targets de cellSupervisorTargets
  // con cache de supervisores por célula.
  const personIds = [...new Set(meetings.map((m) => m.personId))]
  const [roster, persons] = await Promise.all([
    listMembersGlobalWithPerson(),
    getPersonsByIds(personIds),
  ])
  const displayNameByPerson = new Map(persons.map((p) => [p.id, p.displayName]))
  const celulaByPerson = new Map<string, string | null>()
  for (const member of roster) {
    if (member.personId && !celulaByPerson.has(member.personId)) {
      celulaByPerson.set(member.personId, member.celula)
    }
  }
  const supervisorsByCelula = new Map<string, User[]>()
  async function batchedTargets(personId: string): Promise<NotificationTarget[]> {
    const matches = roster.filter((m) => m.personId === personId)
    const supervisorIds = new Set<string>()
    for (const m of matches) {
      let supervisors = m.celula ? supervisorsByCelula.get(m.celula) : undefined
      if (m.celula && supervisors === undefined) {
        supervisors = await listSupervisorsByCelula(m.celula)
        supervisorsByCelula.set(m.celula, supervisors)
      }
      if (supervisors && supervisors.length > 0) {
        for (const s of supervisors) supervisorIds.add(s.id)
      } else if (m.userId) {
        supervisorIds.add(m.userId)
      }
    }
    if (supervisorIds.size === 0) return [{ role: "supervisor" }, { role: "pm" }]
    return [...supervisorIds].map((id) => ({ userId: id }) as NotificationTarget).concat({ role: "pm" })
  }
  const targetsByPerson = new Map<string, NotificationTarget[]>()
  for (const personId of personIds) {
    targetsByPerson.set(personId, await batchedTargets(personId))
  }
  let notified = 0
  for (const meeting of meetings) {
    try {
      const displayName = displayNameByPerson.get(meeting.personId) ?? meeting.personId
      const celula = celulaByPerson.get(meeting.personId) ?? null
      await notify({
        type: "meeting-now",
        severity: "info",
        uniqueKey: `meeting:now:${meeting.personId}:${meeting.googleEventId}`,
        metadata: { memberName: displayName, title: meeting.title, start: meeting.start, celula },
        targets: targetsByPerson.get(meeting.personId) ?? [{ role: "supervisor" }, { role: "pm" }],
      })
      notified += 1
    } catch {
      // Best-effort por reunión.
    }
  }
  return notified
}
