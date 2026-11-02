import type { Metadata } from "next"
import { notFound } from "next/navigation"

import { ManualLoadCard } from "@/components/feature/manual-load-card"
import { requirePerson } from "@/lib/auth-guard"
import { hasActiveProfile, valuesOf } from "@/lib/db/repos/manual-loads-switch"
import { getManualLoadPageData } from "@/lib/services/manual-loads"

export const metadata: Metadata = {
  title: "Carga manual",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /mis-tareas/carga-manual — carga del trabajo externo no trackeado.
 *
 * Acceso por PERFIL (migración 113), no por email: sin fila en
 * `manual_load_profiles` la página es 404. El ítem del sidebar se oculta, pero
 * eso es cosmético — el gate real es este `notFound()` y el re-chequeo de la
 * server action.
 */
export default async function CargaManualPage() {
  const personId = await requirePerson()
  if (!(await hasActiveProfile(personId))) notFound()

  const data = await getManualLoadPageData(personId)

  return (
    <div className="space-y-8">
      <header>
        <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">Carga manual</h2>
        <p className="mt-1.5 text-sm text-muted-foreground">{formatLongDate(data.today)}</p>
      </header>

      <div className="max-w-xl space-y-5">
        {data.slots.map(({ profile, load }) => (
          <ManualLoadCard
            // El remount por `updatedAt` refresca los defaultValues después de
            // guardar (y devuelve la card a modo lectura).
            key={`${profile.bu}|${profile.track}|${profile.activity}|${load?.updatedAt ?? "new"}`}
            bu={profile.bu}
            track={profile.track}
            activity={profile.activity}
            teamOwner={profile.teamOwner}
            initial={load ? valuesOf(load) : null}
          />
        ))}
      </div>
    </div>
  )
}

/** "Martes, 20 de octubre de 2026" a partir de un YYYY-MM-DD (ART). */
function formatLongDate(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  })
}
