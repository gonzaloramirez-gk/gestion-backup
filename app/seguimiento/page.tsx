import type { Metadata } from "next"
import { redirect } from "next/navigation"

import { PageHeader } from "@/components/layout/page-header"
import { SeguimientoView } from "@/components/feature/seguimiento/seguimiento-view"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { listInitiatives } from "@/lib/db/repos/initiatives"
import { listCelulas } from "@/lib/db/repos/people"
import { isISODate, todayISO } from "@/lib/domain/date"
import {
  getActiveInitiatives,
  getCelulaDailyReport,
  getSupervisorDailyReport,
} from "@/lib/services/seguimiento"

export const metadata: Metadata = {
  title: "Seguimiento",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  searchParams: Promise<{ fecha?: string; schema?: string; celula?: string }>
}

/**
 * /seguimiento (supervisor) — reporte diario por célula: KPIs, rankings
 * (tareas + tiempo promedio, peor-primero con el foco destacado), tabla con
 * drill-down por miembro y bucket sin vincular.
 *
 * searchParams ?fecha=YYYY-MM-DD&schema=<id|todas>&celula=<nombre>: fecha
 * inválida → hoy; schema que no sea una iniciativa activa del día → todas
 * (`schemaId: null` agrega todas); celula desconocida → la propia (default).
 * Default = `user.celula`; sin célula propia → primera de la lista o null
 * (solo selector). La propia va primera en las pills aunque quede vacía.
 */
export default async function SeguimientoPage({ searchParams }: Props) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") redirect("/")

  const params = await searchParams
  const fecha = params.fecha && isISODate(params.fecha) ? params.fecha : todayISO()

  const initiatives = await getActiveInitiatives(fecha)
  const registered = await listInitiatives()
  const schema =
    params.schema && params.schema !== "todas" && initiatives.some((i) => i.schema_id === params.schema)
      ? params.schema
      : null

  const known = await listCelulas()
  const ownCelula = user.celula
  // Propia primero aunque quede vacía (listCelulas solo trae células con
  // miembros activos); resto en el orden conocido.
  const celulas = ownCelula ? [ownCelula, ...known.filter((c) => c !== ownCelula)] : known
  const fallback = ownCelula ?? celulas[0] ?? null
  const celula = params.celula && celulas.includes(params.celula) ? params.celula : fallback

  const report = celula
    ? await getCelulaDailyReport(celula, fecha, schema)
    : await getSupervisorDailyReport(userId, fecha, schema)

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        eyebrow="Seguimiento"
        title="Seguimiento"
        description={
          celula && celula !== ownCelula
            ? `Auditando ${celula} — focos primero, sin vueltas.`
            : "Cómo viene tu célula hoy — focos primero, sin vueltas."
        }
      />
      <SeguimientoView
        report={report}
        initiatives={initiatives}
        registered={registered}
        fecha={fecha}
        schema={schema}
        celulas={celulas}
        celula={celula}
        ownCelula={ownCelula}
      />
    </div>
  )
}
