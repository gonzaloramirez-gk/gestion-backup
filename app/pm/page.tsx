import { PageHeader } from "@/components/layout/page-header";
import { PmDashboardView } from "@/components/feature/pm-dashboard/view";
import { requirePm } from "@/lib/auth-guard";
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch";
import { listHistoryGrouped } from "@/lib/db/repos/gap-justifications-switch";
import { listSupervisorsForPm } from "@/lib/db/repos/users-switch";
import { getPmDashboard } from "@/lib/services/pm-dashboard";
import { listLicensesWeek } from "@/lib/services/peopleforce";
import { isISODate, todayISO } from "@/lib/domain/date";
import { listEmployeeWarnings } from "@/lib/db/repos/employee-late-warnings-switch";

export const metadata = {
  title: "Panel PM",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Props = {
  searchParams: Promise<{ desde?: string; hasta?: string; celula?: string }>;
};

/**
 * Bento server-first del PM (spec pm-dashboard): zona roja (M1 logins
 * tardíos, M2 cambio de ubicación, M6 baches), KPIs y bloques por dominio.
 * Los searchParams (desde/hasta/celula) se validan contra isISODate y la
 * lista REAL de células del roster global (patrón app/analytics); cualquier
 * valor inválido cae al default "hoy, todas las células". La navegación a
 * los drilldowns /pm/[userId] vive en el navbar (menú "Células").
 */
export default async function PmPage({ searchParams }: Props) {
  await requirePm();
  const params = await searchParams;

  const today = todayISO();
  const desdeParam =
    params.desde && isISODate(params.desde) ? params.desde : today;
  const hastaParam =
    params.hasta && isISODate(params.hasta) ? params.hasta : today;
  // Rango inválido (desde > hasta) → default hoy: filtros siempre sanos.
  const [desde, hasta] =
    desdeParam <= hastaParam ? [desdeParam, hastaParam] : [today, today];

  const globalMembers = await listMembersGlobalWithPerson();
  const allCelulas = [
    ...new Set(
      globalMembers.map((m) => m.celula).filter((c): c is string => Boolean(c)),
    ),
  ].sort((a, b) => a.localeCompare(b, "es"));
  const celula =
    params.celula && allCelulas.includes(params.celula) ? params.celula : null;

  const [data, licensesWeek, employeeWarnings, justifications, supervisors] = await Promise.all([
    getPmDashboard({ desde, hasta, celula }, { roster: globalMembers }),
    listLicensesWeek(),
    listEmployeeWarnings({ desde, hasta, celula }),
    listHistoryGrouped(desde, hasta),
    listSupervisorsForPm(),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader title="Panel Project Manager" />
      <PmDashboardView
        data={data}
        filters={{ desde, hasta, celula }}
        celulas={allCelulas}
        licensesWeek={licensesWeek}
        employeeWarnings={employeeWarnings}
        justifications={justifications}
        supervisors={supervisors.map((supervisor) => ({
          id: supervisor.id,
          username: supervisor.username,
          celula: supervisor.celula,
        }))}
      />
    </div>
  );
}
