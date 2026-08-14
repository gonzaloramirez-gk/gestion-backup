import { Skeleton } from "@/components/ui/skeleton"

/**
 * Loading state de la vista de tarea — el filtro por célula navega
 * server-side, así que el skeleton da feedback inmediato mientras el
 * server re-renderiza con la célula elegida.
 */
export default function TaskDetailLoading() {
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Skeleton className="h-4 w-24 rounded-full" />
        <Skeleton className="h-9 w-64 rounded-xl" />
      </div>

      {/* Chips de célula */}
      <div className="flex flex-wrap items-center gap-1.5">
        <Skeleton className="h-7 w-20 rounded-full" />
        <Skeleton className="h-7 w-24 rounded-full" />
        <Skeleton className="h-7 w-24 rounded-full" />
        <Skeleton className="h-7 w-24 rounded-full" />
      </div>

      <Skeleton className="h-16 rounded-3xl" />

      {/* Lista de miembros */}
      <Skeleton className="h-96 rounded-3xl" />
    </div>
  )
}
