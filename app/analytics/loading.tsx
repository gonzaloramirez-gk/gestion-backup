import { Skeleton } from "@/components/ui/skeleton"

/**
 * Loading state de analíticas — el selector de tarea/célula navega
 * server-side y re-consulta las 4 series.
 */
export default function AnalyticsLoading() {
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Skeleton className="h-4 w-24 rounded-full" />
        <Skeleton className="h-9 w-56 rounded-xl" />
      </div>

      {/* Chips de tarea + célula */}
      <div className="flex flex-wrap items-center gap-1.5">
        <Skeleton className="h-7 w-20 rounded-full" />
        <Skeleton className="h-7 w-28 rounded-full" />
        <Skeleton className="h-7 w-24 rounded-full" />
      </div>

      {/* Evolución */}
      <Skeleton className="h-80 rounded-3xl" />
      {/* Ritmo por hora */}
      <Skeleton className="h-64 rounded-3xl" />
      {/* Cobertura */}
      <Skeleton className="h-64 rounded-3xl" />
    </div>
  )
}
