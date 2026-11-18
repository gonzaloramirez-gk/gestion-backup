import { PageHeader } from "@/components/layout/page-header";
import { PmProductivityView } from "@/components/feature/productivity-hours/pm-productivity-view";
import { requirePm } from "@/lib/auth-guard";
import { addDays, isISODate, todayISO } from "@/lib/domain/date";
import { getPmProductivityDashboard } from "@/lib/services/productivity-hours-dashboard";

export const metadata = {
  title: "Horas de productividad",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Props = {
  searchParams: Promise<{ desde?: string; hasta?: string }>;
};

/**
 * /pm/horas-productividad — PM-only screen (S12/S13): the allowlist, who is in
 * the mode right now, and declared time per person and per cell. Filters are
 * GET params like /pm/actividad; invalid ranges fall back to the last 14 days.
 */
export default async function PmProductivityPage({ searchParams }: Props) {
  await requirePm();
  const params = await searchParams;

  const today = todayISO();
  const defaultFrom = addDays(today, -6);
  const desde = params.desde && isISODate(params.desde) ? params.desde : defaultFrom;
  const hasta = params.hasta && isISODate(params.hasta) ? params.hasta : today;
  const [from, to] = desde <= hasta ? [desde, hasta] : [defaultFrom, today];

  const data = await getPmProductivityDashboard(from, to);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Horas de productividad"
        description="Lista que habilita el modo, uso actual y tiempo declarado por persona y célula."
      />
      <form className="flex flex-wrap items-end gap-2" method="get">
        <label className="text-xs font-medium text-muted-foreground">
          Desde
          <input
            type="date"
            name="desde"
            defaultValue={from}
            className="mt-1 block rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
          />
        </label>
        <label className="text-xs font-medium text-muted-foreground">
          Hasta
          <input
            type="date"
            name="hasta"
            defaultValue={to}
            className="mt-1 block rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
          />
        </label>
        <button
          type="submit"
          className="rounded-md border border-border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-accent"
        >
          Aplicar
        </button>
      </form>
      <PmProductivityView data={data} />
    </div>
  );
}

