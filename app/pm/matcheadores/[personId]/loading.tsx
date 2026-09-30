import { Skeleton } from "@/components/ui/skeleton";

/** Ancho de una celda de la tira de 30 días (mismo `gap-[3px]` que la página). */
const STRIP_CELLS = 30;
/** Registros por página del bloque "Feedback" — mismo conteo que la página. */
const FEEDBACK_RECORDS = 5;

/**
 * Un registro de feedback en skeleton: línea de encabezado (estrellas + fecha +
 * hora), el texto del comentario y la fila colapsable de evaluación.
 */
function RecordSkeleton({ lines }: { lines: number }) {
  return (
    <div className="rounded-2xl bg-muted/40 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Skeleton className="h-4 w-[5.75rem] rounded-full" />
        <Skeleton className="h-3 w-28 rounded-full" />
        <Skeleton className="h-3 w-10 rounded-full" />
      </div>
      <div className="mt-2 space-y-2">
        {Array.from({ length: lines }).map((_, line) => (
          <Skeleton key={line} className="h-3.5 w-full rounded-full" />
        ))}
      </div>
      <div className="mt-3 border-t border-foreground/5 pt-2">
        <Skeleton className="h-3 w-32 rounded-full" />
      </div>
    </div>
  );
}

/**
 * Loading state del perfil de matcheador. La forma replica la página real:
 * encabezado con avatar + ledger de 3 filas, el historial de feedback a ancho
 * completo (línea de tendencia + N registros de texto), la tira de 30 días de
 * ingresos tardíos y el grupo silencioso del pie con sus barras de rango. El
 * último bloque replica además el pie de la tabla de accesos (salida al
 * historial completo).
 */
export default function PmMatcheadorProfileLoading() {
  return (
    <div className="mx-auto w-full max-w-4xl space-y-10" aria-busy>
      <Skeleton className="h-11 w-44 rounded-lg" />

      <div className="space-y-6 rounded-(--radius-card) bg-card p-(--card-spacing) ring-1 ring-foreground/5 [--card-spacing:--spacing(6)]">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:gap-8">
          <div className="flex min-w-0 flex-1 items-center gap-4">
            <Skeleton className="size-14 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-8 w-56 rounded-lg" />
              <Skeleton className="h-4 w-72 max-w-full rounded-full" />
            </div>
          </div>
          <div className="w-full shrink-0 space-y-1 lg:w-64 lg:border-l lg:border-foreground/5 lg:pl-8">
            {[0, 1, 2].map((row) => (
              <div key={row} className="flex min-h-[44px] items-baseline justify-between gap-3 py-2">
                <Skeleton className="h-4 w-28 rounded-full" />
                <Skeleton className="h-4 w-16 rounded-full" />
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Feedback: tendencia + registros de texto, el bloque que domina. */}
      <section aria-hidden className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 pb-3">
          <Skeleton className="h-5 w-24 rounded-lg" />
          <Skeleton className="h-4 w-40 rounded-full" />
        </div>
        <Skeleton className="h-3 w-56 max-w-full rounded-full" />
        <div className="space-y-3">
          {Array.from({ length: FEEDBACK_RECORDS }).map((_, record) => (
            <RecordSkeleton key={record} lines={record === 0 ? 3 : 2} />
          ))}
        </div>
        <div className="flex flex-col items-center gap-1 border-t border-foreground/5 pt-3">
          <Skeleton className="h-11 w-44 rounded-lg lg:h-8" />
        </div>
      </section>

      {/* Ingresos tardíos: la tira de 30 días y su lista de días. */}
      <section aria-hidden>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 pb-3">
          <Skeleton className="h-5 w-40 rounded-lg" />
          <Skeleton className="h-4 w-32 rounded-full" />
        </div>
        <div className="space-y-5 rounded-(--radius-card) bg-card p-(--card-spacing) ring-1 ring-foreground/5 [--card-spacing:--spacing(6)]">
          <div className="space-y-2">
            <div className="flex h-16 items-end gap-[3px]">
              {Array.from({ length: STRIP_CELLS }).map((_, cell) => (
                <Skeleton key={cell} className="min-w-0 flex-1 rounded-[2px]" style={{ height: "55%" }} />
              ))}
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <Skeleton className="h-3 w-12 rounded-full" />
              <Skeleton className="h-3 w-12 rounded-full" />
            </div>
          </div>
          <div className="space-y-1 divide-y divide-foreground/5">
            {[0, 1, 2, 3].map((row) => (
              <div key={row} className="flex min-h-[44px] items-center justify-between gap-3 py-2">
                <Skeleton className="h-4 w-32 max-w-full rounded-full" />
                <Skeleton className="h-4 w-16 shrink-0 rounded-full" />
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="space-y-8" aria-hidden>
        {[0, 1, 2, 3].map((block) => (
          <div key={block}>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 pb-3">
              <Skeleton className="h-5 w-36 rounded-lg" />
              <Skeleton className="h-4 w-28 rounded-full" />
            </div>
            <div className="space-y-4 rounded-(--radius-card) bg-card p-(--card-spacing) ring-1 ring-foreground/5 [--card-spacing:--spacing(6)]">
              {block === 0 || block === 2 ? <Skeleton className="h-2 w-full rounded-full" /> : null}
              <div className="space-y-1 divide-y divide-foreground/5">
                {[0, 1, 2].map((row) => (
                  <div key={row} className="flex min-h-[44px] items-center justify-between gap-3 py-2">
                    {block === 3 ? (
                      <span className="flex min-w-0 items-center gap-1.5">
                        <Skeleton className="size-3.5 shrink-0 rounded-[2px]" />
                        <Skeleton className="h-4 w-40 max-w-full rounded-full" />
                      </span>
                    ) : (
                      <Skeleton className="h-4 w-40 max-w-full rounded-full" />
                    )}
                    <Skeleton className="h-4 w-24 shrink-0 rounded-full" />
                  </div>
                ))}
              </div>
              {block === 3 ? (
                <div className="flex flex-col items-center gap-1 border-t border-foreground/5 pt-3">
                  <Skeleton className="h-4 w-44 rounded-full" />
                </div>
              ) : null}
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
