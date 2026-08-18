import type { Metadata } from "next"
import { FingerprintIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { AppleCard, AppleCardTitle } from "@/components/feature/card"
import { AttendanceForm } from "@/components/feature/attendance-form"
import { AttendanceLog } from "@/components/feature/attendance-log"
import { AccessLogsSection } from "@/components/feature/daily-task-access-logs"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { getMembers } from "@/lib/services/members"
import { getAttendanceByDate } from "@/lib/services/attendance"
import { listAccessLogs } from "@/lib/db/repos/login-logs"
import { celulaByPersonIndex } from "@/lib/services/daily-tasks"
import { AttendanceFilter } from "@/components/feature/attendance-filter"
import { isISODate, todayISO } from "@/lib/domain/date"

export const metadata: Metadata = {
  title: "Asistencias",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type AttendancePageProps = {
  searchParams: Promise<{ date?: string | string[] }>
}

export default async function AttendancePage({ searchParams }: AttendancePageProps) {
  const { date: dateParam } = await searchParams
  const selectedDate = typeof dateParam === "string" && isISODate(dateParam) ? dateParam : todayISO()
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const [members, marks, accessLogs, celulaByPerson] = await Promise.all([
    getMembers(userId),
    getAttendanceByDate(userId, selectedDate),
    // Logs de acceso del MISMO día seleccionado (quién entró a Mis tareas).
    listAccessLogs({ date: selectedDate }),
    celulaByPersonIndex(),
  ])
  // Células presentes en el roster global (selector de los logs de acceso).
  const celulas = [...new Set(Object.values(celulaByPerson).flat())].sort((a, b) => a.localeCompare(b, "es"))
  const defaultCelula = user?.celula && celulas.includes(user.celula) ? user.celula : null

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <PageHeader
        title="Asistencias"
        description="Registrá quién estuvo activo y a qué hora marcó presencia. La entrada a Mis tareas marca presencia automáticamente."
      />

      <section aria-labelledby="attendance-new-heading">
        <AppleCard>
          <AppleCardTitle id="attendance-new-heading">Nuevo registro</AppleCardTitle>
          <AttendanceForm members={members} />
        </AppleCard>
      </section>

      <section aria-labelledby="attendance-log-heading">
        <AppleCard>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <AppleCardTitle id="attendance-log-heading">
              Registro de asistencias — {selectedDate === todayISO() ? "hoy" : selectedDate}
            </AppleCardTitle>
            <AttendanceFilter date={selectedDate} />
          </div>
          {marks.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FingerprintIcon />
                </EmptyMedia>
                <EmptyTitle>
                  {selectedDate === todayISO() ? "Sin marcas hoy" : `Sin marcas el ${selectedDate}`}
                </EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <EmptyDescription>
                  {selectedDate === todayISO()
                    ? "Cargá la primera asistencia con el formulario de arriba, o esperá a que alguien entre a Mis tareas."
                    : "No hay registros para ese día — cambiá la fecha para ver otro día."}
                </EmptyDescription>
              </EmptyContent>
            </Empty>
          ) : (
            <AttendanceLog members={members} marks={marks} />
          )}
        </AppleCard>
      </section>

      {/* Logs de acceso del día — quién entró a Mis tareas, cuándo y desde dónde */}
      <AccessLogsSection
        entries={accessLogs}
        selectedDate={selectedDate}
        celulas={celulas}
        celulaByPerson={celulaByPerson}
        defaultCelula={defaultCelula}
      />
    </div>
  )
}
