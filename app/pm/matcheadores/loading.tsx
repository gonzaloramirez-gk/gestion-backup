import { Skeleton } from "@/components/ui/skeleton";

/**
 * Loading state del roster de matcheadores: cabecera + tabs + filtros
 * (buscador y célula) + grilla de 2 columnas con tira y detalle (misma
 * forma que Tardíos).
 */
export default function PmMatcheadoresLoading() {
  return (
    <div className="mx-auto w-full max-w-4xl space-y-8">
      <div className="space-y-2">
        <Skeleton className="h-4 w-40 rounded-full" />
        <Skeleton className="h-9 w-56 rounded-xl" />
      </div>

      <div className="inline-flex items-center gap-1 rounded-full border border-foreground/10 bg-card p-1">
        <Skeleton className="h-9 w-20 rounded-full" />
        <Skeleton className="h-9 w-24 rounded-full" />
        <Skeleton className="h-9 w-20 rounded-full" />
      </div>

      <div className="flex flex-wrap gap-3">
        <Skeleton className="h-11 min-w-0 flex-1 basis-48 rounded-lg" />
        <Skeleton className="h-11 w-full rounded-lg sm:w-48" />
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {[0, 1, 2, 3].map((card) => (
          <div
            key={card}
            aria-hidden
            className="flex flex-col gap-6 rounded-3xl bg-card p-6 text-card-foreground ring-1 ring-foreground/5"
          >
            <div className="flex items-center gap-3">
              <Skeleton className="size-8 shrink-0 rounded-full" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <Skeleton className="h-4 w-3/4 rounded-full" />
                <Skeleton className="h-3 w-1/3 rounded-full" />
              </div>
              <Skeleton className="h-3 w-16 shrink-0 rounded-full" />
            </div>
            <Skeleton className="h-16 w-full rounded-md" />
            <ul className="divide-y divide-foreground/5">
              {[0, 1, 2].map((row) => (
                <li key={row} className="flex min-h-[44px] items-center justify-between gap-3 py-2">
                  <Skeleton className="h-4 w-28 rounded-full" />
                  <div className="flex shrink-0 items-center gap-2.5">
                    <Skeleton className="h-4 w-12 rounded-full" />
                    <Skeleton className="h-3 w-16 rounded-full" />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}
