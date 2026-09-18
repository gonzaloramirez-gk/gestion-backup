import { PageHeader } from "@/components/layout/page-header";
import { ActivityView } from "@/components/feature/supervisor-activity/activity-view";
import { requirePm } from "@/lib/auth-guard";
import { listHistoryGrouped } from "@/lib/db/repos/gap-justifications-switch";
import { getSupervisorActivity } from "@/lib/services/supervisor-activity";
import { isISODate, todayISO } from "@/lib/domain/date";

export const metadata = {
  title: "Actividad supervisores",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Props = {
  searchParams: Promise<{ desde?: string; hasta?: string; tab?: string }>;
};

/**
 * Actividad de supervisores (solo PM) en dos pestañas por URL: asignaciones
 * (hora, cantidad por día, tarea y usuarios) y justificaciones de baches
 * (spec V1). Filtros GET desde/hasta con default hoy — mismo patrón que /pm
 * (isISODate, rango inválido → hoy). Cada tab carga SOLO sus datos en el
 * server (getSupervisorActivity o listHistoryGrouped, condicional); otro
 * valor de tab cae a asignaciones.
 */
export default async function ActividadPage({ searchParams }: Props) {
  await requirePm();
  const params = await searchParams;

  const tab =
    params.tab === "justificaciones" ? "justificaciones" : "asignaciones";

  const today = todayISO();
  const desdeParam =
    params.desde && isISODate(params.desde) ? params.desde : today;
  const hastaParam =
    params.hasta && isISODate(params.hasta) ? params.hasta : today;
  const [desde, hasta] =
    desdeParam <= hastaParam ? [desdeParam, hastaParam] : [today, today];

  if (tab === "justificaciones") {
    const justifications = await listHistoryGrouped(desde, hasta);
    return (
      <div className="space-y-6">
        <PageHeader
          title="Actividad supervisores"
          description="Motivo y link de los baches justificados, por supervisor y usuario."
        />
        <ActivityView
          tab={tab}
          days={[]}
          desde={desde}
          hasta={hasta}
          justifications={justifications}
        />
      </div>
    );
  }

  const days = await getSupervisorActivity(desde, hasta);
  return (
    <div className="space-y-6">
      <PageHeader
        title="Actividad supervisores"
        description="Hora de asignación, cantidad por día, tarea y usuarios asignados."
      />
      <ActivityView
        tab={tab}
        days={days}
        desde={desde}
        hasta={hasta}
        justifications={[]}
      />
    </div>
  );
}
