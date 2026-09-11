import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { GuardiasBoard, type GuardiasCandidate, type GuardiasCell } from "@/components/feature/guardias/guardias-board"
import { PageHeader } from "@/components/layout/page-header"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById, listUsersByRole } from "@/lib/db/repos/users"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import {
  listAllWeekendCelulas,
  listWeekendChannels,
  listWeekendPollsWithReactions,
  getWeekendAssignmentsInRange,
  getWeekendSyncStatus,
  getWorkedLastWeekend,
  listManualCandidates,
  getWeekendDraft,
} from "@/lib/db/repos/weekend"
import { todayISO, addDays } from "@/lib/domain/date"
import { normalizePersonName } from "@/lib/domain/person"
import { ensureWeekendLifecycle } from "@/lib/db/repos/weekend-board"
import { isWeekendOver, weekendKeyOf } from "@/lib/actions/guardias-board-core"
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
function formatWeekendLabel(saturday: string, sunday: string): string {
  const format = (iso: string) =>
    new Intl.DateTimeFormat("es", {
      weekday: "long",
      day: "numeric",
      month: "long",
      timeZone: "UTC",
    }).format(new Date(`${iso}T12:00:00Z`))
  const capitalize = (value: string) => (value ? value.charAt(0).toUpperCase() + value.slice(1) : value)
  return `${capitalize(format(saturday))} · ${capitalize(format(sunday))}`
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
  const [user, channels, allCelulaNames, syncStatus, supervisorsRaw, allMembers] =
    await Promise.all([
      getUserById(userId),
      listWeekendChannels(),
      listAllWeekendCelulas(),
      getWeekendSyncStatus(),
      // Best-effort: sin supervisores el tablero sigue con encuesta + manuales.
      listUsersByRole("supervisor").catch(() => []),
      listMembersGlobalWithPerson(),
    ])
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) redirect("/")

  const channelByCelula = new Map(channels.map((channel) => [channel.celula, channel.channelId]))

  // Vista agregada (sin pills de célula): TODAS las células reales del
  // sistema a la vez (maestro users.celula + canales + manuales). Antes solo
  // se listaban las ya configuradas y el usuario veía únicamente su célula.
  // ?celula= sobrevive solo como override oculto para deep-links; no renderiza UI.
  const orderedNames = [...allCelulaNames]
  if (user.celula && !orderedNames.some((name) => name.toLowerCase() === user.celula!.toLowerCase())) {
    orderedNames.push(user.celula)
  }
  orderedNames.sort((a, b) => a.localeCompare(b, "es"))
  const celulas: GuardiasCell[] = orderedNames.map((celula) => ({
    celula,
    channelId: channelByCelula.get(celula) ?? "",
  }))
  const selectedCelula =
    (params.celula && celulas.some((cell) => cell.celula === params.celula) ? params.celula : null) ??
    celulas[0]?.celula ??
    user.celula ??
    ""

  // Última encuesta por canal (más reciente por messageTs), unificadas en
  // display. Ante el mismo slackUserId en varios canales gana la encuesta
  // más reciente (first-win sobre latestList ordenada).
  const allPolls = channels.length > 0 ? await listWeekendPollsWithReactions(50) : []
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
  // Wave 3 — todo lo que depende de las fechas efectivas, en paralelo.
  const weekendKey = weekendKeyOf(saturdayDate, sundayDate)
  const weekendOver = isWeekendOver(today, sundayDate)
  // Ciclo de vida semanal (migración 068): corre en el primer read de la
  // página, ANTES de leer los candidatos manuales y de renderizar el tablero.
  // Resetea el tablero al cambiar de finde y, cuando el finde terminó
  // (hoy > domingo), borra TODOS los candidatos manuales una sola vez por finde.
  // Idempotente; nunca toca `weekend_assignments`.
  await ensureWeekendLifecycle({ weekendKey, weekendOver })
  const rangeStart = saturdayDate < sundayDate ? saturdayDate : sundayDate
  const rangeEnd = saturdayDate < sundayDate ? sundayDate : saturdayDate
  const [workedLastWeekend, assignments, draftRow, manualRows] =
    await Promise.all([
      getWorkedLastWeekend(saturdayDate),
      getWeekendAssignmentsInRange(rangeStart, rangeEnd),
      getWeekendDraft(weekendKey),
      listManualCandidates(),
    ])

  const candidates: GuardiasCandidate[] = []
  const seenSlackUserIds = new Set<string>()
  // Círculo rojo puro (none sin otro día) excluido: no trabaja y no interesa.
  // Rojo + día ya viene resuelto como día con conflict = 1 y sí se muestra.
  for (const entry of latestList) {
    for (const reaction of entry.reactions) {
      if (reaction.dayChoice === "none") continue
      if (seenSlackUserIds.has(reaction.slackUserId)) continue
      seenSlackUserIds.add(reaction.slackUserId)
      candidates.push({
        personId: reaction.personId,
        displayName: reaction.personId ? reaction.personId : `Slack · ${reaction.slackUserId}`,
        slackUserId: reaction.slackUserId,
        choice: reaction.dayChoice,
        conflict: reaction.conflict === 1,
        workedLastWeekend: reaction.personId ? workedLastWeekend.has(reaction.personId) : false,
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
      workedLastWeekend: workedLastWeekend.has(manual.personId),
    })
  }
  const manualPersonIds = [...new Set(manualRows.map((row) => row.personId))]

  // Supervisores del sistema SIEMPRE precargados en el pool (aunque no hayan
  // reaccionado). Fuente: users.role = supervisor → personId canónico =
  // normalizePersonName(username) (los usernames son emails; el dominio se
  // descarta: diego.martin.ortino@… → diego.martin.ortino = people.id).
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
    const supervisors = supervisorsRaw
    const supervisorByCanonical = new Map<string, (typeof supervisors)[number]>()
    for (const supervisor of supervisors) {
      const canonical = normalizePersonName(supervisor.username)
      if (!canonical) continue
      if (!supervisorByCanonical.has(canonical)) supervisorByCanonical.set(canonical, supervisor)
    }
    for (const candidate of candidates) {
      if (candidate.personId && supervisorByCanonical.has(candidate.personId)) {
        candidate.isSupervisor = true
      }
    }
    for (const [canonical] of supervisorByCanonical) {
      if (presentPersonIds.has(canonical)) continue
      presentPersonIds.add(canonical)
      candidates.push({
        personId: canonical,
        displayName: prettySupervisorName(canonical),
        slackUserId: `supervisor:${canonical}`,
        choice: "none",
        conflict: false,
        workedLastWeekend: workedLastWeekend.has(canonical),
        isSupervisor: true,
      })
    }
  } catch {
    // Sin supervisores precargados el tablero sigue funcionando con encuesta + manuales.
  }

  const initialAssignments = {
    saturday: assignments.filter((row) => row.date === saturdayDate).map((row) => `p:${row.personId}`),
    sunday: assignments.filter((row) => row.date === sundayDate).map((row) => `p:${row.personId}`),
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
  for (const candidate of candidates) {
    if (candidate.personId) {
      const resolved = nameByPerson.get(candidate.personId)
      if (resolved) {
        candidate.displayName = resolved
      } else if (!candidate.isSupervisor) {
        candidate.displayName = `Persona · ${candidate.personId.slice(0, 8)}`
      }
      // Supervisores sin fila en members conservan el nombre bonito calculado
      // arriba (prettySupervisorName); el save asegura su fila en people.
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
  // supervisores (users.celula). personId ausente = sin célula (va al final).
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
  for (const supervisor of supervisorsRaw) {
    const canonical = normalizePersonName(supervisor.username)
    if (canonical && supervisor.celula && !celulaByPerson[canonical]) {
      celulaByPerson[canonical] = supervisor.celula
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
  for (const supervisor of supervisorsRaw) {
    const canonical = normalizePersonName(supervisor.username)
    if (!canonical) continue
    const email = supervisor.username.includes("@") ? supervisor.username : supervisor.slackEmail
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

  const weekendLabel = formatWeekendLabel(saturdayDate, sundayDate)

  return (
    <div className="mx-[calc(50%-50vw+1rem)] overflow-x-clip px-4 sm:mx-[calc(50%-50vw+1.5rem)] sm:px-6 lg:px-8">
      <div className="mx-auto w-full max-w-[1440px] space-y-8">
      <PageHeader title="Guardias fin de semana" eyebrow={weekendLabel} />
      {!selectedCelula ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle>Sin canales configurados</AppleCardTitle>
              <AppleCardDescription>
                Invitá al bot al canal de tu célula con{" "}
                <span className="font-mono text-xs">/invite @bot</span>, pegá acá el ID del canal
                (en Slack: click derecho al canal → View channel details) y el viernes 9am el scan
                arranca solo.
              </AppleCardDescription>
            </div>
          </AppleCardHeader>
          <form
            action={async (formData: FormData) => {
              "use server"
              const { setWeekendChannelAction } = await import("@/lib/actions/guardias")
              await setWeekendChannelAction(
                String(formData.get("celula") ?? user.celula ?? ""),
                String(formData.get("channelId") ?? ""),
              )
            }}
            className="flex flex-wrap items-end gap-3"
          >
            <div className="space-y-1.5">
              <label htmlFor="guardias-celula" className="block text-xs text-muted-foreground">
                Célula
              </label>
              <input
                id="guardias-celula"
                name="celula"
                defaultValue={user.celula ?? ""}
                required
                className="h-9 w-40 rounded-md border border-input bg-transparent px-3 text-sm"
              />
            </div>
            <div className="min-w-0 flex-1 space-y-1.5">
              <label htmlFor="guardias-channel-id" className="block text-xs text-muted-foreground">
                ID del canal
              </label>
              <input
                id="guardias-channel-id"
                name="channelId"
                placeholder="C0ABCDEF123"
                required
                className="h-9 w-full rounded-md border border-input bg-transparent px-3 font-mono text-sm"
              />
            </div>
            <button
              type="submit"
              className="h-9 rounded-md bg-foreground px-4 text-sm font-medium text-background"
            >
              Guardar canal
            </button>
          </form>
        </AppleCard>
      ) : (
        <GuardiasBoard
          celulas={celulas}
          selectedCelula={selectedCelula}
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
            const channelsSuffix =
              latestList.length > 0
                ? ` · ${latestList.length} ${latestList.length === 1 ? "canal" : "canales"}`
                : ""
            return `Último sync por VPS · ${when}${channelsSuffix}${pendingSuffix}`
          })()}
          syncPending={syncStatus.pending}
          dates={{ saturday: saturdayDate, sunday: sundayDate }}
          hasPoll={latest !== null}
          manualPersonIds={weekendOver ? [] : manualPersonIds}
          manualCelulaByPerson={manualCelulaByPerson}
          celulaByPerson={celulaByPerson}
          emailByPerson={emailByPerson}
          initialDraft={weekendOver ? null : initialDraft}
          weekendOver={weekendOver}
        />
      )}
      </div>
    </div>
  )
}
