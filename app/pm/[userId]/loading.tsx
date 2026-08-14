import { Skeleton } from "@/components/ui/skeleton"

/**
 * Loading state del drill-down del PM (detalle de un supervisor).
 */
export default function PmUserLoading() {
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Skeleton className="h-4 w-28 rounded-full" />
        <Skeleton className="h-9 w-64 rounded-xl" />
      </div>

      {/* Métricas del supervisor */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-28 rounded-3xl" />
        ))}
      </div>

      <Skeleton className="h-72 rounded-3xl" />
      <Skeleton className="h-96 rounded-3xl" />
    </div>
  )
}
