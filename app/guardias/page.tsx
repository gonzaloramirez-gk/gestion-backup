import { GuardiasBoard, type GuardiasCandidate } from "@/components/feature/guardias/guardias-board"
import { GuardiasHistorial } from "@/components/feature/guardias/guardias-historial"
import { PageHeader } from "@/components/layout/page-header"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById, listGuardiasPreloadedUsers } from "@/lib/db/repos/users-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { getPersonByEmail, getPersonsByIds } from "@/lib/db/repos/people-switch"
import {
  listAllWeekendCelulas,
  listWeekendPollsWithReactions,
  getWeekendAssignmentsInRange,
  getWeekendSyncStatus,
  getWorkedLastWeekendByDay,
  listManualCandidates,
  getWeekendDraft,
} from "@/lib/db/repos/weekend-switch"
import { listSlackPersonLinks } from "@/lib/db/repos/slack-person-links-switch"
import { listSanctionsUpTo } from "@/lib/db/repos/timeoff-switch"
import { isSanctionedForGuardias } from "@/lib/services/timeoff"
import { pollWindowDates, weekendGeneralChannelId } from "@/lib/services/slack-weekend-poll"
import { getGuardiasHolidaysSet } from "@/lib/services/holidays"
import { todayISO, addDays, isISODate } from "@/lib/domain/date"
import { normalizePersonName } from "@/lib/domain/person"
import { ensureWeekendLifecycle } from "@/lib/db/repos/weekend-board-switch"
import { publishBoardState } from "@/lib/realtime/soketi-publish"
import { isWeekendOver, resolveGuardiasWindow } from "@/lib/actions/guardias-board-core"
import { after } from "next/server"
import { redirect } from "next/navigation"

export const metadata = {
  title: "Guardias fin de semana",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** Próximo sábado (o hoy si ya es sábado) en ISO ART. */
function nextSaturdayISO(reference: string): string {
  const [year, month, day] = reference.split("-").map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  const offset = (6 - date.getUTCDay() + 7) % 7
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}

/** Etiqueta del fin de semana efectivo ("Sábado 14 de junio · Domingo 15 de junio"). */
function formatWeekendLabel(dates: string[]): string {
  const format = (iso: string) =>
    new Intl.DateTimeFormat("es", {
      weekday: "long",
      day: "numeric",
      month: "long",
      timeZone: "UTC",
    }).format(new Date(`${iso}T12:00:00Z`))
  const capitalize = (value: string) => (value ? value.charAt(0).toUpperCase() + value.slice(1) : value)
  return dates.map((iso) => capitalize(format(iso))).join(" · ")
}

export default async function GuardiasPage({
  searchParams,
}: {
  searchParams: Promise<{ celula?: string; sab?: string; dom?: string }>
}) {
  const userId = await requireAuth()
  const params = await searchParams

  // Wave 1 — lecturas independientes entre sí (usuario, catálogos y roster).
  // Un único viaje en paralelo en vez de awaits seriales: menos latencia por
  // render y menos tiempo de instancia (Provisioned Memory) en cada refresh.
  const [user, allCelulaNames, syncStatus, preloadedRaw, allMembers, slackLinks] =
    await Promise.all([
      getUserById(userId),
      listAllWeekendCelulas(),
      getWeekendSyncStatus(),
      // Best-effort: roster precargado (supervisores + PMs). Sin él el tablero
      // sigue con encuesta + manuales.
      listGuardiasPreloadedUsers(),
      listMembersGlobalWithPerson(),
      listSlackPersonLinks(),
    ])
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) redirect("/")

  // Vista agregada (sin pills de célula): TODAS las células reales del
  // sistema a la vez (maestro users.celula + candidatos manuales). Antes solo
  // se listaban las ya configuradas y el usuario veía únicamente su célula.
  // ?celula= sobrevive solo como override oculto para deep-links; no renderiza UI.
  const orderedNames = [...allCelulaNames]
  if (user.celula && !orderedNames.some((name) => name.toLowerCase() === user.celula!.toLowerCase())) {
    orderedNames.push(user.celula)
  }
  orderedNames.sort((a, b) => a.localeCompare(b, "es"))
  const celulas: string[] = orderedNames
  const selectedCelula =
    (params.celula && celulas.includes(params.celula) ? params.celula : null) ??
    celulas[0] ??
    user.celula ??
    ""

  // Encuestas de Slack: se leen SOLO las del canal general único
  // (weekendGeneralChannelId()); los polls viejos de los canales de célula
  // quedan ignorados. Ante el mismo slackUserId gana la más reciente
  // (first-win sobre latestList ordenada).
  const allPolls = await listWeekendPollsWithReactions(50, weekendGeneralChannelId())
  const latestByChannel = new Map<string, (typeof allPolls)[number]>()
  for (const entry of allPolls) {
    const current = latestByChannel.get(entry.poll.channelId)
    if (!current || Number(entry.poll.messageTs) > Number(current.poll.messageTs)) {
      latestByChannel.set(entry.poll.channelId, entry)
    }
  }
  const latestList = [...latestByChannel.values()].sort(
    (a, b) => Number(b.poll.messageTs) - Number(a.poll.messageTs),
  )
  const latest = latestList[0] ?? null

  const pollSaturday = latest?.poll.saturdayDate ?? null
  const pollSunday = latest?.poll.sundayDate ?? null

  // Fechas efectivas: encuesta → ?sab/?dom → próximo finde. Así el tablero
  // funciona incluso sin encuesta de Slack (modo manual).
  const today = todayISO()
  const defaultSaturday = nextSaturdayISO(today)
  const saturdayDate = pollSaturday ?? params.sab ?? defaultSaturday
  const sundayDate = pollSunday ?? params.dom ?? addDays(defaultSaturday, 1)
  // Ventana por feriado (T2): si el viernes o el lunes pegado al finde es
  // feriado, el armado se estira a 3 días (Vie..Dom o Sáb..Lun). getHolidaysSet
  // refresca el cache del día (isHoliday NO refresca). Best-effort: sin cache
  // de feriados se conserva la fecha extra reconocida en la encuesta.
  // `pollWindowDates` cae al TEXTO guardado cuando `days_json` todavía no está
  // (worker viejo): así la ventana de 4 días funciona sin esperar el re-scan.
  const pollDayDates = latest ? pollWindowDates(latest.poll) : null
  let guardiasWindow = resolveGuardiasWindow(saturdayDate, sundayDate, new Set(), pollDayDates)
  if (isISODate(saturdayDate) && isISODate(sundayDate)) {
    try {
      const holidayDates = await getGuardiasHolidaysSet(
        addDays(saturdayDate, -1),
        addDays(sundayDate, 1),
      )
      guardiasWindow = resolveGuardiasWindow(saturdayDate, sundayDate, holidayDates, pollDayDates)
    } catch {
      // Best-effort: se mantiene la ventana resuelta desde la encuesta.
    }
  }
  // Wave 3 — todo lo que depende de las fechas efectivas, en paralelo.
  const weekendKey = guardiasWindow.weekendKey
  // Las fechas reales vienen del window (NO son startDate+index: puede haber
  // huecos, ej. sáb/dom/mar sin lunes). Evita que la 3ª columna quede con la
  // fecha del lunes etiquetada como "martes".
  const windowDates = guardiasWindow.dates.length > 0
    ? guardiasWindow.dates
    : guardiasWindow.days.map((_, index) => addDays(guardiasWindow.startDate, index))
  // El finde está terminado cuando hoy supera la ÚLTIMA fecha real de la
  // ventana: con lunes feriado sigue activo hasta el lunes inclusive.
  const weekendOver = isWeekendOver(today, guardiasWindow.endDate)
  // Ciclo de vida semanal (migración 068): corre en el primer read de la
  // página, ANTES de leer los candidatos manuales y de renderizar el tablero.
  // Resetea el tablero al cambiar de finde y, cuando el finde terminó
  // (hoy > domingo), borra TODOS los candidatos manuales una sola vez por finde.
  // Idempotente; nunca toca `weekend_assignments`.
  //
  // Si ESTE render ganó el CAS del reset, publica el estado fresco por realtime
  // (mismo contrato best-effort que el action): el resto de los clientes
  // converge al instante en vez de esperar el polling. `after()` es soportado
  // en Server Components y un fallo al programarlo jamás puede romper el render.
  const lifecycle = await ensureWeekendLifecycle({ weekendKey, weekendOver })
  if (lifecycle?.changed) {
    const { revision, payload } = lifecycle
    try {
      after(() => publishBoardState({ revision, payload }))
    } catch {
      // Best-effort: un fallo del scheduler no afecta el render.
    }
  }
  const rangeStart = guardiasWindow.startDate
  const rangeEnd = guardiasWindow.endDate
  const [workedLastWeekendByDay, assignments, draftRow, manualRows] =
    await Promise.all([
      getWorkedLastWeekendByDay(saturdayDate),
      getWeekendAssignmentsInRange(rangeStart, rangeEnd),
      getWeekendDraft(weekendKey),
      listManualCandidates(),
    ])

  // Sanciones con efecto extendido ([start, addMonths(end,1)]): UNA sola
  // query de rango (start <= domingo) + filtro JS por sábado/domingo. El
  // badge es keep-listed: los candidatos sancionados siguen en el pool y el
  // armado, solo se marcan. Los deletes de /guardias quitan el listado, nunca
  // la sanción (vive en time_off, se borra en /calendar).
  const latestWeekendDate = guardiasWindow.endDate
  const sanctionedPersonIds: string[] = await (async () => {
    if (weekendOver) return [] as string[]
    const sanctions = await listSanctionsUpTo(latestWeekendDate)
    if (sanctions.length === 0) return [] as string[]
    const memberToPerson = new Map<string, string>()
    for (const member of allMembers) {
      if (member.personId) memberToPerson.set(member.id, member.personId)
    }
    const sanctioned = new Set<string>()
    for (const sanction of sanctions) {
      if (
        windowDates.some((date) =>
          isSanctionedForGuardias(sanction.startDate, sanction.endDate, date),
        )
      ) {
        const personId = memberToPerson.get(sanction.memberId)
        if (personId) sanctioned.add(personId)
      }
    }
    return [...sanctioned]
  })()

  const candidates: GuardiasCandidate[] = []
  const seenSlackUserIds = new Set<string>()
  // Círculo rojo puro (none sin otro día) excluido: no trabaja y no interesa.
  // Rojo + día ya viene resuelto como día con conflict = 1 y sí se muestra.
  // Además: disponibilidad EXPLÍCITA pero vacía ([] de una encuesta multi-día)
  // tampoco se lista — no marcó ningún día.
  for (const entry of latestList) {
    for (const reaction of entry.reactions) {
      if (reaction.dayChoice === "none") continue
      if (Array.isArray(reaction.availableDays) && reaction.availableDays.length === 0) continue
      if (seenSlackUserIds.has(reaction.slackUserId)) continue
      seenSlackUserIds.add(reaction.slackUserId)
      candidates.push({
        personId: reaction.personId,
        displayName: reaction.personId ? reaction.personId : `Slack · ${reaction.slackUserId}`,
        slackUserId: reaction.slackUserId,
        choice: reaction.dayChoice,
        availableDays: reaction.availableDays,
        conflict: reaction.conflict === 1,
        workedLastSaturday: reaction.personId
          ? workedLastWeekendByDay.saturday.has(reaction.personId)
          : false,
        workedLastSunday: reaction.personId
          ? workedLastWeekendByDay.sunday.has(reaction.personId)
          : false,
      })
    }
  }

  // Candidatos MANUALES (sin Slack) de TODAS las células (filas leídas en la
  // wave 1): merge deduplicando por persona — si ya reaccionó en alguna
  // encuesta, gana su reacción de Slack. La baja opera por célula de origen.
  const manualCelulaByPerson: Record<string, string> = {}
  for (const manual of manualRows) {
    manualCelulaByPerson[manual.personId] ??= manual.celula
  }
  const presentPersonIds = new Set(candidates.flatMap((c) => (c.personId ? [c.personId] : [])))
  // Manual "Ninguno" tampoco trabaja: se excluye del pool igual que el rojo.
  for (const manual of manualRows) {
    if (manual.choice === "none") continue
    if (presentPersonIds.has(manual.personId)) continue
    presentPersonIds.add(manual.personId)
    candidates.push({
      personId: manual.personId,
      displayName: manual.personId,
      slackUserId: `manual:${manual.personId}`,
      choice: manual.choice,
      conflict: false,
      workedLastSaturday: workedLastWeekendByDay.saturday.has(manual.personId),
      workedLastSunday: workedLastWeekendByDay.sunday.has(manual.personId),
    })
  }
  const manualPersonIds = [...new Set(manualRows.map((row) => row.personId))]

  // Supervisores y PMs del sistema SIEMPRE precargados en el pool (aunque no
  // hayan reaccionado). Fuente ÚNICA compartida con el server: `role =
  // supervisor | pm` → personId canónico = normalizePersonName(username) (los
  // usernames son emails; el dominio se descarta: diego.martin.ortino@… →
  // diego.martin.ortino = people.id). El server usa el mismo roster para
  // clasificar `isSupervisor` en `packRows`; si divergieran, cada op
  // re-empaquetaría a los PMs distinto y el tablero se contradiría.
  // Dedupe por person_id: si ya está (reaccionó o es manual), solo se marca.
  function prettySupervisorName(canonical: string): string {
    const pretty = canonical
      .split(".")
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ")
    return pretty || canonical
  }
  try {
    const preloaded = preloadedRaw
    const preloadedByCanonical = new Map<string, (typeof preloaded)[number]>()
    for (const entry of preloaded) {
      const canonical = normalizePersonName(entry.username)
      if (!canonical) continue
      if (!preloadedByCanonical.has(canonical)) preloadedByCanonical.set(canonical, entry)
    }
    for (const candidate of candidates) {
      if (candidate.personId && preloadedByCanonical.has(candidate.personId)) {
        candidate.isSupervisor = true
      }
    }
    for (const [canonical] of preloadedByCanonical) {
      if (presentPersonIds.has(canonical)) continue
      presentPersonIds.add(canonical)
      candidates.push({
        personId: canonical,
        displayName: prettySupervisorName(canonical),
        slackUserId: `supervisor:${canonical}`,
        choice: "none",
        conflict: false,
        workedLastSaturday: workedLastWeekendByDay.saturday.has(canonical),
        workedLastSunday: workedLastWeekendByDay.sunday.has(canonical),
        isSupervisor: true,
      })
    }
  } catch {
    // Sin roster precargado el tablero sigue funcionando con encuesta + manuales.
  }

  const initialAssignments = {
    saturday: assignments.filter((row) => row.date === saturdayDate).map((row) => `p:${row.personId}`),
    sunday: assignments.filter((row) => row.date === sundayDate).map((row) => `p:${row.personId}`),
  }
  // Días EXTRA del feriado (viernes o lunes pegado): asignaciones y on-duty
  // por fecha para sembrar la columna extra antes del primer bootstrap.
  const extraAssignments: Record<string, string[]> = {}
  const extraOnDuty: Record<string, string[]> = {}
  for (const date of windowDates) {
    if (date === saturdayDate || date === sundayDate) continue
    extraAssignments[date] = assignments
      .filter((row) => row.date === date)
      .map((row) => `p:${row.personId}`)
    extraOnDuty[date] = assignments
      .filter((row) => row.date === date && row.isOnDuty)
      .map((row) => `p:${row.personId}`)
  }
  // Supervisores de guardia por día (migración 060) — la exportación excluye
  // supervisores salvo estos; los trabajadores siempre se incluyen.
  const initialOnDuty = {
    saturday: assignments
      .filter((row) => row.date === saturdayDate && row.isOnDuty)
      .map((row) => `p:${row.personId}`),
    sunday: assignments
      .filter((row) => row.date === sundayDate && row.isOnDuty)
      .map((row) => `p:${row.personId}`),
  }

  // Nombres de personas para candidatos vinculados + selector manual (bulk).
  // Siempre se fetchea: el selector manual debe listar gente incluso sin
  // encuesta (modo manual). Vista agregada: supervisores y PM ven todo, sin
  // scope por célula. El roster global se leyó en la wave 1.
  const nameByPerson = new Map<string, string>()
  for (const member of allMembers) {
    if (member.personId) {
      nameByPerson.set(member.personId, member.displayName ?? member.name)
    }
  }
  // Supervisores/candidatos sin fila en members: preferir people.display_name
  // (verbatím, sin pretty) cuando haya match por canonical (people.id) o por
  // email (people.google_email vs username/slackEmail). Fallback: pretty actual.
  // Best-effort: sin people el tablero sigue con members + pretty.
  const missingPersonIds = [
    ...new Set(candidates.flatMap((c) => (c.personId ? [c.personId] : []))),
  ].filter((id) => !nameByPerson.has(id))
  if (missingPersonIds.length > 0) {
    try {
      const peopleRows = await getPersonsByIds(missingPersonIds)
      for (const person of peopleRows) {
        if (!nameByPerson.has(person.id)) nameByPerson.set(person.id, person.displayName)
      }
    } catch {
      // Best-effort: sin people se conserva el pretty/fallback de abajo.
    }
    const stillMissing = missingPersonIds.filter((id) => !nameByPerson.has(id))
    if (stillMissing.length > 0) {
      const emailByCanonical = new Map<string, string>()
      for (const entry of preloadedRaw) {
        const canonical = normalizePersonName(entry.username)
        if (!canonical || !stillMissing.includes(canonical) || emailByCanonical.has(canonical)) {
          continue
        }
        const email = entry.username.includes("@") ? entry.username : entry.slackEmail
        if (email) emailByCanonical.set(canonical, email)
      }
      const lookups = await Promise.all(
        [...emailByCanonical.entries()].map(async ([canonical, email]) => {
          try {
            return { canonical, person: await getPersonByEmail(email) } as const
          } catch {
            return { canonical, person: undefined } as const
          }
        }),
      )
      for (const { canonical, person } of lookups) {
        if (person && !nameByPerson.has(canonical)) nameByPerson.set(canonical, person.displayName)
      }
    }
  }
  for (const candidate of candidates) {
    if (candidate.personId) {
      const resolved = nameByPerson.get(candidate.personId)
      if (resolved) {
        candidate.displayName = resolved
      } else if (!candidate.isSupervisor) {
        candidate.displayName = `Persona · ${candidate.personId.slice(0, 8)}`
      }
      // Supervisores sin fila en members ni en people conservan el nombre
      // bonito calculado arriba (prettySupervisorName); el save asegura su
      // fila en people.
    }
  }

  const linkTargets = (() => {
    const byPerson = new Map<string, { displayName: string; celula: string | null }>()
    for (const member of allMembers) {
      if (!member.personId) continue
      if (!byPerson.has(member.personId)) {
        byPerson.set(member.personId, {
          displayName: member.displayName ?? member.name,
          celula: member.celula ?? null,
        })
      }
    }
    return [...byPerson.entries()]
      .map(([personId, info]) => ({ personId, displayName: info.displayName, celula: info.celula }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName, "es"))
  })()

  // Célula por persona para AGRUPAR visualmente el pool de candidatos (solo
  // ordenamiento, sin badge): roster global (members), candidatos manuales y
  // roster precargado (users.celula). personId ausente = sin célula (va al final).
  const celulaByPerson: Record<string, string> = {}
  for (const target of linkTargets) {
    if (target.celula && !celulaByPerson[target.personId]) {
      celulaByPerson[target.personId] = target.celula
    }
  }
  for (const manual of manualRows) {
    if (!celulaByPerson[manual.personId]) {
      celulaByPerson[manual.personId] = manual.celula
    }
  }
  for (const preloaded of preloadedRaw) {
    const canonical = normalizePersonName(preloaded.username)
    if (canonical && preloaded.celula && !celulaByPerson[canonical]) {
      celulaByPerson[canonical] = preloaded.celula
    }
  }

  // Email por persona para la lista de RRHH: people.google_email del roster;
  // en supervisores el username suele ser el email (cae a slack_email si no).
  // Sin email queda como "sin email" en el modal.
  const emailByPerson: Record<string, string> = {}
  for (const member of allMembers) {
    if (member.personId && member.email && !emailByPerson[member.personId]) {
      emailByPerson[member.personId] = member.email
    }
  }
  for (const preloaded of preloadedRaw) {
    const canonical = normalizePersonName(preloaded.username)
    if (!canonical) continue
    const email = preloaded.username.includes("@") ? preloaded.username : preloaded.slackEmail
    if (email && !emailByPerson[canonical]) {
      emailByPerson[canonical] = email
    }
  }

  // Borrador persistido del finde (sobrevive a la recarga): se ofrece con
  // "Borrador de X sin guardar" y se descarta si ya coincide con el Guardar.
  // `weekendKey` + `draftRow` se resolvieron en la wave 3.
  // Mismo formato que el borrador (`fecha|clave`): si no, nunca coinciden.
  const savedSig = JSON.stringify({
    sab: [...initialAssignments.saturday].sort(),
    dom: [...initialAssignments.sunday].sort(),
    duty: {
      sab: initialOnDuty.saturday.map((key) => `${saturdayDate}|${key}`).sort(),
      dom: initialOnDuty.sunday.map((key) => `${sundayDate}|${key}`).sort(),
    },
  })
  const initialDraft = (() => {
    if (!draftRow) return null
    let parsed: {
      sabKeys?: unknown
      domKeys?: unknown
      onDutyKeys?: unknown
      rows?: unknown
    } | null = null
    try {
      parsed = JSON.parse(draftRow.payload) as {
        sabKeys?: unknown
        domKeys?: unknown
        onDutyKeys?: unknown
        rows?: unknown
      }
    } catch {
      return null
    }
    const sabKeys = Array.isArray(parsed?.sabKeys)
      ? (parsed?.sabKeys as unknown[]).filter((key): key is string => typeof key === "string")
      : []
    const domKeys = Array.isArray(parsed?.domKeys)
      ? (parsed?.domKeys as unknown[]).filter((key): key is string => typeof key === "string")
      : []
    const onDutyKeys = Array.isArray(parsed?.onDutyKeys)
      ? (parsed?.onDutyKeys as unknown[]).filter((key): key is string => typeof key === "string")
      : []
    const rows = Array.isArray(parsed?.rows)
      ? (parsed?.rows as Array<{ sab?: unknown; dom?: unknown }>).map((row) => ({
          sab: typeof row?.sab === "string" ? row.sab : null,
          dom: typeof row?.dom === "string" ? row.dom : null,
        }))
      : []
    const draftSig = JSON.stringify({
      sab: [...sabKeys].sort(),
      dom: [...domKeys].sort(),
      duty: {
        sab: onDutyKeys.filter((key) => key.startsWith(`${saturdayDate}|`)).sort(),
        dom: onDutyKeys.filter((key) => key.startsWith(`${sundayDate}|`)).sort(),
      },
    })
    // Idéntico al Guardar (conjuntos): no hay nada que ofrecer, aunque el
    // orden de filas difiera. El propio también se ofrece: recupera lo no
    // guardado tras una recarga.
    if (draftSig === savedSig) return null
    return {
      sabKeys,
      domKeys,
      onDutyKeys,
      rows,
      updatedBy: draftRow.updatedBy ?? "otro",
      updatedByName: draftRow.updatedByName ?? "Otro supervisor",
      updatedAt: draftRow.updatedAt,
      version: draftRow.version,
    }
  })()

  const weekendLabel = formatWeekendLabel(windowDates)

  // Historial "Ver anteriores" (T1): abre en el finde ya terminado más
  // reciente (el sábado anterior al próximo), independiente del finde que
  // muestra el tablero. Read-only.
  const previousWeekendSaturday = addDays(nextSaturdayISO(today), -7)
  const previousWeekendSunday = addDays(previousWeekendSaturday, 1)

  return (
    <div className="-mt-5 mx-[calc(50%-50vw+1rem)] overflow-x-clip px-4 sm:mx-[calc(50%-50vw+1.5rem)] sm:px-6 lg:px-8">
      {/* -mt-5 local: cancela casi todo el py-8 del <main> compartido (no se
          toca el layout global); deja 12px de aire bajo el nav sticky. */}
      <div className="mx-auto w-full max-w-[1440px] space-y-2">
      <PageHeader
        title="Guardias fin de semana"
        eyebrow={weekendLabel}
        compact
        actions={
          <GuardiasHistorial
            initialSaturday={previousWeekendSaturday}
            initialSunday={previousWeekendSunday}
          />
        }
      />
      {/* Con el canal general único el tablero no depende de canales
          configurados: se renderiza siempre. */}
      <GuardiasBoard
        celulas={celulas}
        selectedCelula={selectedCelula}
        generalChannelId={weekendGeneralChannelId()}
        slackLinks={slackLinks.map((link) => ({
          slackUserId: link.slackUserId,
          personId: link.personId,
        }))}
        poll={
          latest
            ? {
                id: latest.poll.id,
                saturdayDate,
                sundayDate,
                scannedAt: latest.poll.scannedAt,
              }
            : null
        }
        candidates={weekendOver ? [] : candidates}
        initialAssignments={
          weekendOver ? { saturday: [], sunday: [] } : initialAssignments
        }
        initialOnDuty={
          weekendOver ? { saturday: [], sunday: [] } : initialOnDuty
        }
        linkTargets={linkTargets}
        viewer={{ id: user.id, name: user.username }}
        scanSummary={(() => {
          const last = syncStatus.lastScannedAt ?? latest?.poll.scannedAt ?? null
          const pendingSuffix = syncStatus.pending ? " · Pedido en curso…" : ""
          if (!last) {
            return syncStatus.pending ? `Pedido enviado a la VPS${pendingSuffix}` : null
          }
          let when = last
          try {
            when = new Date(last).toLocaleString("es-AR", {
              day: "2-digit",
              month: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            })
          } catch {
            // ISO crudo como respaldo.
          }
          return `Último sync por VPS · ${when}${pendingSuffix}`
        })()}
        syncPending={syncStatus.pending}
        dates={{ saturday: saturdayDate, sunday: sundayDate }}
        weekendKey={weekendKey}
        windowDays={windowDates.map((date, index) => ({
          date,
          day: guardiasWindow.days[index] ?? "saturday",
        }))}
        extraAssignments={weekendOver ? {} : extraAssignments}
        extraOnDuty={weekendOver ? {} : extraOnDuty}
        hasPoll={latest !== null}
        manualPersonIds={weekendOver ? [] : manualPersonIds}
        manualCelulaByPerson={manualCelulaByPerson}
        celulaByPerson={celulaByPerson}
        emailByPerson={emailByPerson}
        sanctionedPersonIds={sanctionedPersonIds}
        initialDraft={weekendOver ? null : initialDraft}
        weekendOver={weekendOver}
      />
      </div>
    </div>
  )
}
