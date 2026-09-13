import { requirePm } from "@/lib/auth-guard";
import { todayISO } from "@/lib/domain/date";
import { getPmBachesOverview, resolveBachesCelula, resolveBachesRange } from "@/lib/services/baches-overview";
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
  // La agregación ya viene ordenada (peor célula primero, Sin célula al
  // final): filtrar preserva ese orden y los subtotales; las barras se
  // reescalan solas porque la vista calcula el máximo sobre lo visible.
  const groups = celula ? allGroups.filter((group) => group.celula === celula) : allGroups;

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
      showCelulaSections
      groups={groups}
      rangeError={range.rangeError}
      celula={celula}
      celulas={celulas}
    />
  );
}
