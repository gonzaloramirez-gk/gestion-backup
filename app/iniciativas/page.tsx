import { redirect } from "next/navigation"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /iniciativas — alias: la vista unificada de seguimiento
 * (reporte diario + catálogo de iniciativas) vive en /seguimiento.
 */
export default function IniciativasPage() {
  redirect("/seguimiento")
}
