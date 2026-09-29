import { Skeleton } from "@/components/ui/skeleton";

/**
 * Loading state del roster de matcheadores: cabecera + grupos con filas.
 */
export default function PmMatcheadoresLoading() {
  return (
    <div className="mx-auto w-full max-w-4xl space-y-6">
      <div className="space-y-2">
        <Skeleton className="h-4 w-40 rounded-full" />
        <Skeleton className="h-9 w-56 rounded-xl" />
      </div>

      {[0, 1].map((group) => (
        <div key={group} className="space-y-2 rounded-3xl border border-foreground/10 p-4">
          <Skeleton className="h-5 w-32 rounded-full" />
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-11 rounded-xl" />
          ))}
        </div>
      ))}
    </div>
  );
}
