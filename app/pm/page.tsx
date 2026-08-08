import { UsersIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { PmOverviewTable } from "@/components/feature/pm-overview-table"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { requirePm } from "@/lib/auth-guard"
import { getPmOverview } from "@/lib/services/pm"

export const metadata = {
  title: "Supervisores",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export default async function PmPage() {
  await requirePm()
  const overview = await getPmOverview()

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Project Manager"
        title="Supervisores"
        description="Vista comparativa: planillas, sync y objetivos de cada supervisor — entrá para ver el detalle de su equipo."
      />

      {overview.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UsersIcon />
            </EmptyMedia>
            <EmptyTitle>Sin supervisores aún</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <EmptyDescription>
              No hay cuentas de supervisor registradas en el sistema.
            </EmptyDescription>
          </EmptyContent>
        </Empty>
      ) : (
        <PmOverviewTable rows={overview} />
      )}
    </div>
  )
}
