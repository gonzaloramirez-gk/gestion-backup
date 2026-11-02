import type { Metadata } from "next";
import { CalendarDaysIcon } from "lucide-react";

import { AppleCard } from "@/components/feature/card";
import { PersonAvatar } from "@/components/feature/person-avatar";
import { CaptchaUserDialog } from "@/components/feature/captchas/captcha-user-dialog";
import { requirePerson } from "@/lib/auth-guard";
import { todayISO } from "@/lib/domain/date";
import { getCaptchaCelulaRankings } from "@/lib/services/captcha-celula";
import { getMisTareasCaptchaUserRangeAction } from "./actions";

export const metadata: Metadata = {
  title: "Captchas",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** ISO → "HH:MM ART" (hora de Argentina). */
function artHourMinute(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("es-AR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(date);
  return `${parts} ART`;
}

/**
 * /mis-tareas/captchas — ranking Completed + Banned de la célula del empleado.
 *
 * Mismas reglas que `/captchas` (orden por completed + banned, supervisores
 * afuera), pero acotado: el server resuelve SOLO los emails de su célula, así
 * nunca ve el ranking del resto del proyecto. Filtro desde/hasta con la fecha
 * ART de hoy como primera vista.
 */
export default async function MisTareasCaptchasPage({
  searchParams,
}: {
  searchParams: Promise<{ desde?: string; hasta?: string }>;
}) {
  const personId = await requirePerson();
  const params = await searchParams;
  const today = todayISO();

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const rawDesde = params.desde && DATE_RE.test(params.desde) ? params.desde : null;
  const rawHasta = params.hasta && DATE_RE.test(params.hasta) ? params.hasta : null;
  let desde = rawDesde ?? rawHasta ?? today;
  let hasta = rawHasta ?? rawDesde ?? today;
  if (desde > hasta) [desde, hasta] = [hasta, desde];
  const isRange = desde !== hasta;
  const rangeLabel = isRange ? `Rango ${desde} → ${hasta}` : `Día ${desde}`;

  const rankings = await getCaptchaCelulaRankings({ personId, desde, hasta });

  return (
    <div className="space-y-8">
      <header>
        <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">Captchas</h2>
        <p className="mt-1.5 inline-flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
          <CalendarDaysIcon className="size-4" aria-hidden />
          Ranking Completed + Banned de tu célula · {rangeLabel}
        </p>
      </header>

      <AppleCard>
        <form method="get" action="/mis-tareas/captchas" className="flex flex-wrap items-end gap-3">
          <label className="space-y-1.5 text-xs text-muted-foreground">
            Desde
            <input type="date" name="desde" defaultValue={desde} className="block w-40 rounded-md border px-2 py-1.5" />
          </label>
          <label className="space-y-1.5 text-xs text-muted-foreground">
            Hasta
            <input type="date" name="hasta" defaultValue={hasta} className="block w-40 rounded-md border px-2 py-1.5" />
          </label>
          <button type="submit" className="rounded-full bg-foreground px-3.5 py-2 text-sm font-medium text-background">
            Actualizar
          </button>
        </form>
      </AppleCard>

      {rankings.length === 0 ? (
        <AppleCard className="py-10">
          <div className="flex flex-col items-center gap-3 text-center">
            <CalendarDaysIcon className="size-8 text-muted-foreground/50" aria-hidden />
            <p className="text-base font-semibold tracking-tight text-foreground">Todavía no estás vinculado</p>
            <p className="mx-auto max-w-md text-sm text-muted-foreground">
              Tu cuenta no matchea con ninguna célula. Avisale a tu supervisor para que te vincule y puedas ver el
              ranking de tu célula.
            </p>
          </div>
        </AppleCard>
      ) : (
        rankings.map(({ celula, ranking, totals }) => (
          <AppleCard key={celula}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-[15px] font-semibold">Ranking Completed + Banned · {celula}</h3>
              <p className="text-xs text-muted-foreground tabular-nums">
                {totals.completed} completed · {totals.banned} banned · {ranking.length} personas
              </p>
            </div>
            {ranking.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">
                {isRange ? "Sin movimiento en el rango." : "Sin movimiento este día."}
              </p>
            ) : (
              <ul className="mt-2 divide-y divide-foreground/10">
                {ranking.map((row, index) => (
                  <li key={row.email}>
                    <CaptchaUserDialog
                      email={row.email}
                      displayName={row.displayName}
                      fecha={hasta}
                      desde={desde}
                      hasta={hasta}
                      loadTasks={getMisTareasCaptchaUserRangeAction}
                    >
                      <span className="w-6 shrink-0 text-sm text-muted-foreground tabular-nums">{index + 1}</span>
                      <PersonAvatar name={row.displayName} picture={row.picture} className="size-8" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{row.displayName}</span>
                        <span className="block text-xs text-muted-foreground">
                          {row.completed} completed · {row.banned} banned · Hora de inicio{" "}
                          {artHourMinute(row.firstSeenIso)}
                        </span>
                      </span>
                      <span className="text-sm font-semibold tabular-nums">{row.completed + row.banned}</span>
                    </CaptchaUserDialog>
                  </li>
                ))}
              </ul>
            )}
          </AppleCard>
        ))
      )}
    </div>
  );
}
