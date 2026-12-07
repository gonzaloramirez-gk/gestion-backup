import type { Metadata } from "next"
import { redirect } from "next/navigation"

import { MisTareasTodayView } from "@/components/feature/mis-tareas-today"
import { getPersonSession } from "@/lib/auth"
import { todaysForPerson } from "@/lib/services/daily-tasks"
import { getOfficialLeaveTypeForPerson } from "@/lib/services/peopleforce"
import { isPersonSanctionedOn } from "@/lib/services/timeoff"
import { markAttendanceForPerson } from "@/lib/services/attendance"
import { getProductivitySwitchState } from "@/lib/services/productivity-hours"
import { ProductivityHoursSwitch } from "@/components/feature/productivity-hours-switch"
import { toArgDate } from "@/lib/domain/date"

export const metadata: Metadata = {
  title: "Mis tareas",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /mis-tareas — today's assignments for the logged-in person (ART date).
 * Tracking is 100% passive: cards are plain POST forms; there are no status
 * buttons (spec 4.1). Unmatched Google accounts (personId null) land in an
 * empty "not linked yet" state (spec 1.x).
 *
 * The render lives in MisTareasTodayView so the page keeps data fetching
 * separate from presentation.
 */
export default async function MisTareasPage() {
  const session = await getPersonSession()
  if (!session) redirect("/mis-tareas/login")

  // Automatic attendance: entering /mis-tareas is the mandatory daily
  // check-in. The supervisor panel and /asistencias turn green from this
  // mark alone — no manual click needed (manual mark/unmark still works).
  if (session.personId) {
    await markAttendanceForPerson(session.personId)
  }

  const assignments = session.personId ? await todaysForPerson(session.personId) : []
  const today = toArgDate(new Date().toISOString())
  // Badge de licencia (REQ-7): licencia oficial de la sesión que cubre hoy.
  const onLeaveType = session.personId ? await getOfficialLeaveTypeForPerson(session.personId, today) : null
  // Badge de sanción: sanción manual que cubre hoy ([start, end] inclusive),
  // paralela a la licencia.
  const isSanctioned = session.personId ? await isPersonSanctionedOn(session.personId, today) : false
  // Modo "Horas de productividad": solo para la lista que administra el PM.
  const productivity = session.personId ? await getProductivitySwitchState(session.personId) : null

  return (
    <MisTareasTodayView
      assignments={assignments}
      today={today}
      linked={Boolean(session.personId)}
      onLeaveType={onLeaveType}
      isSanctioned={isSanctioned}
      productivitySwitch={
        productivity?.enabled ? <ProductivityHoursSwitch state={productivity} /> : null
      }
    />
  )
}
