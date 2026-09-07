import { PageHeader } from "@/components/layout/page-header";
import { ActivityView } from "@/components/feature/supervisor-activity/activity-view";
import { requirePm } from "@/lib/auth-guard";
import { getSupervisorActivity } from "@/lib/services/supervisor-activity";
import { isISODate, todayISO } from "@/lib/domain/date";

export const metadata = {
  title: "Actividad supervisores",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Props = {
  searchParams: Promise<{ desde?: string; hasta?: string }>;
};

/**
 * Actividad de supervisores (solo PM): a qué hora asignan, cuántas veces
 * asignan por día, qué tarea y a qué usuarios. Filtros GET desde/hasta con
 * default hoy — mismo patrón que /pm (isISODate, rango inválido → hoy).
 */
export default async function ActividadPage({ searchParams }: Props) {
  await requirePm();
  const params = await searchParams;

  const today = todayISO();
  const desdeParam =
    params.desde && isISODate(params.desde) ? params.desde : today;
  const hastaParam =
    params.hasta && isISODate(params.hasta) ? params.hasta : today;
  const [desde, hasta] =
    desdeParam <= hastaParam ? [desdeParam, hastaParam] : [today, today];

  const days = await getSupervisorActivity(desde, hasta);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Actividad supervisores"
        description="Hora de asignación, cantidad por día, tarea y usuarios asignados."
      />
      <ActivityView days={days} desde={desde} hasta={hasta} />
    </div>
  );
}
