import { requirePm } from "@/lib/auth-guard";
import { todayISO } from "@/lib/domain/date";
import {
  getPmBachesOverview,
  resolveBachesCelula,
  resolveBachesRange,
  selectPmBachesGroups,
} from "@/lib/services/baches-overview";
import { listCelulas } from "@/lib/db/repos/people";
import { BachesView } from "@/components/feature/baches/baches-view";

export const metadata = {
  title: "Baches / Inactividad",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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
  const allGroups = await getPmBachesOverview(range.desde, range.hasta);
  // Célula elegida → filtro que preserva el agrupado (orden y subtotales).
  // "Todas las células" → ranking plano global DESC (totalSeconds, bacheCount)
  // en un grupo sintético; [] sin personas para reusar el empty de la vista.
  const groups = selectPmBachesGroups(allGroups, celula);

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
      rangeError={range.rangeError}
      celula={celula}
      celulas={celulas}
    />
  );
}
