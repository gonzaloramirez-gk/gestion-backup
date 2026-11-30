import Link from "next/link";
import { redirect } from "next/navigation";

import { PageHeader } from "@/components/layout/page-header";
import { PmProductivityView } from "@/components/feature/productivity-hours/pm-productivity-view";
import { PmProductivityHistoryView } from "@/components/feature/productivity-hours/pm-productivity-history";
import { getCurrentUser } from "@/lib/auth-guard";
import { addDays, isISODate, todayISO } from "@/lib/domain/date";
import { getPmProductivityDashboard } from "@/lib/services/productivity-hours-dashboard";
import { getPmProductivityHistory } from "@/lib/services/productivity-hours-history";

export const metadata = {
  title: "Horas de productividad",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Props = {
  searchParams: Promise<{ desde?: string; hasta?: string; tab?: string }>;
};

/**
 * /horas-productividad — misma vista que el PM, scoped a la célula del
 * supervisor y en SOLO LECTURA: la lista de habilitados la administra el PM.
 * El filtro por célula se hace server-side en los servicios.
 */
export default async function SupervisorProductivityPage({ searchParams }: Props) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (user.role === "pm") redirect("/pm/horas-productividad");
  if (user.role !== "supervisor") redirect("/");

  if (!user.celula) {
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow="Mi célula"
          title="Horas de productividad"
          description="Uso y tiempo declarado por las personas habilitadas en tu célula."
        />
        <div className="rounded-2xl border border-border/70 bg-card p-6 text-sm text-muted-foreground">
          Todavía no tenés una célula asignada. Pedile al PM que configure tu célula.
        </div>
      </div>
    );
  }

  const params = await searchParams;
  const tab = params.tab === "historial" ? "historial" : "resumen";

  const today = todayISO();
  const defaultFrom = addDays(today, -6);
  const desde = params.desde && isISODate(params.desde) ? params.desde : defaultFrom;
  const hasta = params.hasta && isISODate(params.hasta) ? params.hasta : today;
  const [from, to] = desde <= hasta ? [desde, hasta] : [defaultFrom, today];

  const tabs = [
    { id: "resumen", label: "Resumen" },
    { id: "historial", label: "Historial" },
  ] as const;
  const tabHref = (id: string): string =>
    `/horas-productividad?${new URLSearchParams({ tab: id, desde: from, hasta: to }).toString()}`;

  const data =
    tab === "historial"
      ? null
      : await getPmProductivityDashboard(from, to, undefined, user.celula);
  const history =
    tab === "historial"
      ? await getPmProductivityHistory(from, to, undefined, user.celula)
      : null;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Mi célula"
        title="Horas de productividad"
        description={
          tab === "historial"
            ? "Registro auditable de activaciones, cierres y cambios de la lista en tu célula."
            : "Uso actual y tiempo declarado por las personas habilitadas en tu célula. La gestión de la lista la hace el PM."
        }
      />
      <div className="flex flex-wrap items-center gap-1.5">
        {tabs.map((entry) => (
          <Link
            key={entry.id}
            href={tabHref(entry.id)}
            prefetch={false}
            className={
              entry.id === tab
                ? "rounded-full bg-foreground px-3 py-1 text-xs font-semibold text-background"
                : "rounded-full bg-foreground/5 px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/10"
            }
          >
            {entry.label}
          </Link>
        ))}
      </div>
      <form className="flex flex-wrap items-end gap-2" method="get">
        <input type="hidden" name="tab" value={tab} />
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
      {data ? <PmProductivityView data={data} readOnly /> : null}
      {history ? <PmProductivityHistoryView data={history} /> : null}
    </div>
  );
}
