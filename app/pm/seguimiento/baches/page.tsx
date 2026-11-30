import { unstable_cache } from "next/cache";
import { requirePm } from "@/lib/auth-guard";
import { todayISO } from "@/lib/domain/date";
import {
  getPmBachesOverview,
  resolveBachesCelula,
  resolveBachesRange,
  selectPmBachesGroups,
} from "@/lib/services/baches-overview";
import { collectInitiativeTasks, getBachesInitiativeMetrics } from "@/lib/services/baches-metrics";
import { listCelulas } from "@/lib/db/repos/people-switch";
import { BachesView } from "@/components/feature/baches/baches-view";
import { getProductivitySummaryByPersonDay } from "@/lib/services/productivity-hours-history";

export const metadata = {
  title: "Baches / Inactividad",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Mismo overview global para todas las PM: el cálculo (entregas del rango +
 * planillas + cobertura + exceso) se comparte 60 s entre visitas. El sync de
 * plataforma corre cada ~10 min, así que el TTL no cambia la lectura de negocio.
 */
const getCachedPmBachesOverview = unstable_cache(
  (desde: string, hasta: string) => getPmBachesOverview(desde, hasta),
  ["pm-baches-overview"],
  { revalidate: 60 },
);

type Props = {
  searchParams: Promise<{ periodo?: string; ref?: string; desde?: string; hasta?: string; celula?: string }>;
};

/** Baches de TODAS las células, agrupadas por célula (solo lectura). */
export default async function PmBachesPage({ searchParams }: Props) {
  await requirePm();
  const params = await searchParams;
  const range = resolveBachesRange(params);
  // ?celula= desconocida/vacía → Todas (nunca una página vacía errónea).
  const celulas = await listCelulas();
  const celula = resolveBachesCelula(params.celula, celulas);
  const cached = await getCachedPmBachesOverview(range.desde, range.hasta);
  let allGroups = cached;
  // Célula elegida → filtro que preserva el agrupado (orden y subtotales).
  // "Todas las células" → ranking plano global DESC (neto, bacheCount)
  // en un grupo sintético; [] sin personas para reusar el empty de la vista.
  let groups = selectPmBachesGroups(allGroups, celula);
  let productivity = await getProductivitySummaryByPersonDay(
    groups.flatMap((group) => group.persons.map((person) => person.key)),
    range.desde,
    range.hasta,
  ).catch(() => ({}));
  // Con productividad activa el overview cacheado (60 s) puede mostrar un
  // bache ya suprimido; recalculamos sin cache para alinear lista y chip.
  if (Object.keys(productivity).length > 0) {
    try {
      allGroups = await getPmBachesOverview(range.desde, range.hasta);
      groups = selectPmBachesGroups(allGroups, celula);
      productivity = await getProductivitySummaryByPersonDay(
        groups.flatMap((group) => group.persons.map((person) => person.key)),
        range.desde,
        range.hasta,
      ).catch(() => ({}));
    } catch {
      // Best-effort: si el recálculo falla, queda el overview cacheado.
    }
  }
  // Promedios por iniciativa/usuario: filas persistidas (084), 0 agregación al
  // vuelo en render (M1.3). El drill-down es solo lectura para la PM.
  const initiativeMetrics = await getBachesInitiativeMetrics(collectInitiativeTasks(groups));

  return (
    <BachesView
      eyebrow="Seguimiento"
      basePath="/pm/seguimiento/baches"
      periodo={range.periodo}
      refParam={range.ref}
      desde={range.desde}
      hasta={range.hasta}
      today={todayISO()}
      hasScope
      showCelulaSections={celula !== null}
      groups={groups}
      productivity={productivity}
      rangeError={range.rangeError}
      celula={celula}
      celulas={celulas}
      initiativeMetrics={initiativeMetrics}
    />
  );
}
