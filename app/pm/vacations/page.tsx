import type { Metadata } from "next"

import { PageHeader } from "@/components/layout/page-header"
import { AppleCard } from "@/components/feature/card"
import { PmVacationsView } from "@/components/feature/pm-vacations-view"
import { requirePm } from "@/lib/auth-guard"
import { listSupervisorsForPm } from "@/lib/db/repos/users"
import { getAllHolidaysCached } from "@/lib/services/holidays"
import { listVacationsByCelula } from "@/lib/services/vacations"
import {
  getSupervisorVacationConfig,
  listSupervisorVacationsByCelula,
} from "@/lib/services/supervisor-vacations"

export const metadata: Metadata = {
  title: "Vacaciones",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /pm/vacations (PM) — espejo de /vacations para TODAS las células: el PM ve
 * el MISMO calendario mensual readOnly (bandas + feriados, sin selección) y
 * TODAS las solicitudes de cada célula en grilla de 2 columnas, con su
 * columna de aprobación (approve/reject PM). Las células se construyen desde
 * listSupervisorsForPm() agrupando por cellKey (users.celula del supervisor,
 * fallback legacy a su id); un selector por píldoras cambia la célula
 * activa (default: la primera). El PM NO edita ni cancela pedidos — solo
 * aprueba/rechaza su columna (Edit/Cancel queda en manos del supervisor).
 * Además recibe la card "Feriados" (vista completa por mes) donde SÍ puede
 * crear/editar/cancelar feriados (source 'manual' + holiday_removals, ver
 * lib/actions/holidays.ts).
 */
export default async function PmVacationsPage() {
  await requirePm()

  const [supervisors, holidays] = await Promise.all([listSupervisorsForPm(), getAllHolidaysCached()])

  const byKey = new Map<string, { cellKey: string; label: string }>()
  for (const sup of supervisors) {
    const cellKey = sup.celula ?? sup.id
    if (!byKey.has(cellKey)) byKey.set(cellKey, { cellKey, label: sup.celula ?? sup.username })
  }
  const cells = [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label, "es"))

  const requestsByCell = Object.fromEntries(
    await Promise.all(cells.map(async (cell) => [cell.cellKey, await listVacationsByCelula(cell.cellKey)] as const)),
  )

  // Vacaciones de supervisores por célula (solo PM + supervisores las ven) +
  // nombres y config de máx de bloques por supervisor para la card del PM.
  const supervisorRequestsByCell = Object.fromEntries(
    await Promise.all(
      cells.map(async (cell) => [cell.cellKey, await listSupervisorVacationsByCelula(cell.cellKey)] as const),
    ),
  )
  const supervisorNames = Object.fromEntries(supervisors.map((sup) => [sup.id, sup.username]))
  const supervisorConfigs = Object.fromEntries(
    await Promise.all(
      supervisors.map(async (sup) => [sup.id, (await getSupervisorVacationConfig(sup.id)).maxBlocks] as const),
    ),
  )

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <PageHeader
        eyebrow="Vacaciones"
        title="Vacaciones"
        description="Todas las células: calendario y solicitudes de vacaciones de cada una."
      />

      {cells.length === 0 ? (
        <AppleCard>
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">No hay supervisores registrados.</p>
        </AppleCard>
      ) : (
        <PmVacationsView
          cells={cells}
          requestsByCell={requestsByCell}
          holidays={holidays}
          supervisorRequestsByCell={supervisorRequestsByCell}
          supervisorNames={supervisorNames}
          supervisorConfigs={supervisorConfigs}
        />
      )}
    </div>
  )
}
