import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { GuaridasBoard, type GuaridasCandidate, type GuaridasCell } from "@/components/feature/guaridas/guaridas-board"
import { PageHeader } from "@/components/layout/page-header"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import {
  listWeekendChannels,
  listWeekendPollsWithReactions,
  getWeekendAssignmentsInRange,
  getWorkedLastWeekend,
  getWeekendQuota,
  listManualCandidates,
} from "@/lib/db/repos/weekend"
import { todayISO, addDays } from "@/lib/domain/date"
import { redirect } from "next/navigation"

export const metadata = {
  title: "Guaridas de finde",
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

export default async function GuaridasPage({
  searchParams,
}: {
  searchParams: Promise<{ celula?: string; sab?: string; dom?: string }>
}) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) redirect("/")

  const params = await searchParams
  const channels = await listWeekendChannels()

  // Pestañas del tablero: células con canal + la célula propia del
  // supervisor (permite el modo manual sin canal configurado).
  const celulas: GuaridasCell[] = channels.map((channel) => ({
    celula: channel.celula,
    channelId: channel.channelId,
  }))
  if (user.celula && !celulas.some((cell) => cell.celula === user.celula)) {
    celulas.push({ celula: user.celula, channelId: "" })
  }
  // ?celula= gana (permite probar células nuevas sin canal); si no, la
  // primera pestaña; si no, la célula propia.
  const selectedCelula = params.celula ?? celulas[0]?.celula ?? user.celula ?? ""

  // Última encuesta escaneada del canal seleccionado.
  const allPolls = channels.length > 0 ? await listWeekendPollsWithReactions(50) : []
  const channel = celulas.find((cell) => cell.celula === selectedCelula && cell.channelId)
  const latest = channel
    ? allPolls
        .filter((entry) => entry.poll.channelId === channel.channelId)
        .sort((a, b) => Number(b.poll.messageTs) - Number(a.poll.messageTs))[0] ?? null
    : null

  const pollSaturday = latest?.poll.saturdayDate ?? null
  const pollSunday = latest?.poll.sundayDate ?? null

  // Fechas efectivas: encuesta → ?sab/?dom → próximo finde. Así el tablero
  // funciona incluso sin encuesta de Slack (modo manual).
  const today = todayISO()
  const defaultSaturday = nextSaturdayISO(today)
  const saturdayDate = pollSaturday ?? params.sab ?? defaultSaturday
  const sundayDate = pollSunday ?? params.dom ?? addDays(defaultSaturday, 1)
  const workedLastWeekend = await getWorkedLastWeekend(saturdayDate)

  const candidates: GuaridasCandidate[] = (latest?.reactions ?? []).map((reaction) => ({
    personId: reaction.personId,
    displayName: reaction.personId ? reaction.personId : `Slack · ${reaction.slackUserId}`,
    slackUserId: reaction.slackUserId,
    choice: reaction.dayChoice,
    conflict: reaction.conflict === 1,
    workedLastWeekend: reaction.personId ? workedLastWeekend.has(reaction.personId) : false,
  }))

  // Candidatos MANUALES (sin Slack): merge deduplicando por persona — si el
  // chico ya reaccionó en la encuesta, gana su reacción de Slack.
  const manualRows = selectedCelula ? await listManualCandidates(selectedCelula) : []
  const presentPersonIds = new Set(candidates.flatMap((c) => (c.personId ? [c.personId] : [])))
  for (const manual of manualRows) {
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
  const manualPersonIds = manualRows.map((row) => row.personId)

  const quotas = {
    saturday: (await getWeekendQuota(saturdayDate)) ?? 5,
    sunday: (await getWeekendQuota(sundayDate)) ?? 5,
  }

  const assignments =
    saturdayDate && sundayDate
      ? await getWeekendAssignmentsInRange(
          saturdayDate < sundayDate ? saturdayDate : sundayDate,
          saturdayDate < sundayDate ? sundayDate : saturdayDate,
        )
      : []
  const initialAssignments = {
    saturday: assignments.filter((row) => row.date === saturdayDate).map((row) => `p:${row.personId}`),
    sunday: assignments.filter((row) => row.date === sundayDate).map((row) => `p:${row.personId}`),
  }

  // Nombres de personas para candidatos vinculados + selector manual (bulk).
  // Siempre se fetchea: el selector manual debe listar gente incluso sin
  // encuesta (modo manual), y respeta el scope por rol (supervisor = su
  // célula, PM = todas).
  const allMembers = await listMembersGlobalWithPerson()
  const nameByPerson = new Map<string, string>()
  for (const member of allMembers) {
    if (member.personId) {
      nameByPerson.set(member.personId, member.displayName ?? member.name)
    }
  }
  for (const candidate of candidates) {
    if (candidate.personId) {
      candidate.displayName = nameByPerson.get(candidate.personId) ?? `Persona · ${candidate.personId.slice(0, 8)}`
    }
  }

  const scopeMembers =
    user.role === "supervisor" && user.celula
      ? allMembers.filter((member) => member.celula === user.celula)
      : allMembers
  const linkTargets = (() => {
    const byPerson = new Map<string, { displayName: string; celula: string | null }>()
    for (const member of scopeMembers) {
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

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Guaridas"
        title="Guaridas de finde"
        description="Reacciones de la encuesta de los miércoles, armado con cupos y colores por participación del finde pasado."
      />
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
              const { setWeekendChannelAction } = await import("@/lib/actions/guaridas")
              await setWeekendChannelAction(
                String(formData.get("celula") ?? user.celula ?? ""),
                String(formData.get("channelId") ?? ""),
              )
            }}
            className="flex flex-wrap items-end gap-3"
          >
            <div className="space-y-1.5">
              <label htmlFor="guaridas-celula" className="block text-xs text-muted-foreground">
                Célula
              </label>
              <input
                id="guaridas-celula"
                name="celula"
                defaultValue={user.celula ?? ""}
                required
                className="h-9 w-40 rounded-md border border-input bg-transparent px-3 text-sm"
              />
            </div>
            <div className="min-w-0 flex-1 space-y-1.5">
              <label htmlFor="guaridas-channel-id" className="block text-xs text-muted-foreground">
                ID del canal
              </label>
              <input
                id="guaridas-channel-id"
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
        <GuaridasBoard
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
          candidates={candidates}
          quotas={quotas}
          initialAssignments={initialAssignments}
          linkTargets={linkTargets}
          viewer={{ id: user.id, name: user.username }}
          scanSummary={latest ? new Date(latest.poll.scannedAt).toLocaleString("es-AR") : null}
          dates={{ saturday: saturdayDate, sunday: sundayDate }}
          hasPoll={latest !== null}
          manualPersonIds={manualPersonIds}
        />
      )}
    </div>
  )
}
