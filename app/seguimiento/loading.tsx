import { Skeleton } from "@/components/ui/skeleton"

/**
 * Loading state de /seguimiento — espeja la estructura de la page (filtros +
 * pills primero, reporte vía Suspense después) para que el primer paint no
 * sea un vacío hasta que el server resuelva roster + scoped.
 */
export default function SeguimientoLoading() {
  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <div className="space-y-2">
        <Skeleton className="h-4 w-28 rounded-full" />
        <Skeleton className="h-9 w-64 rounded-xl" />
      </div>

      {/* Filtros + pills de iniciativas */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <Skeleton className="h-7 w-20 rounded-full" />
          <Skeleton className="h-7 w-24 rounded-full" />
          <Skeleton className="h-7 w-24 rounded-full" />
          <Skeleton className="h-7 w-24 rounded-full" />
        </div>

        <Skeleton className="h-16 rounded-3xl" />
      </div>

      {/* Reporte (llega vía Suspense en la page) */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-28 rounded-3xl" />
        ))}
      </div>

      <Skeleton className="h-96 rounded-3xl" />
    </div>
  )
}
