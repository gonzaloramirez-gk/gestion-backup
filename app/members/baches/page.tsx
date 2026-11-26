import { unstable_cache } from "next/cache";
import { requireAuth } from "@/lib/auth-guard";
import { todayISO } from "@/lib/domain/date";
import {
  getSupervisorBachesOverview,
  resolveBachesRange,
} from "@/lib/services/baches-overview";
import { BachesView } from "@/components/feature/baches/baches-view";
import { getProductivitySummaryByPersonDay } from "@/lib/services/productivity-hours-history";

export const metadata = {
  title: "Baches / Inactividad",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * El overview de baches es caro (entregas + planillas + cobertura + exceso) y
 * varios supervisores de la misma célula lo piden casi al mismo tiempo. Un TTL
 * corto comparte el cálculo sin volver la vista stale: 60 s es menos que el
 * próximo sync de plataforma. La clave incluye userId (roster/célula propia).
 */
const getCachedSupervisorBachesOverview = unstable_cache(
  (userId: string, desde: string, hasta: string) =>
    getSupervisorBachesOverview(userId, desde, hasta),
  ["members-baches-overview"],
  { revalidate: 60 },
);

type Props = {
  searchParams: Promise<{ periodo?: string; ref?: string; desde?: string; hasta?: string }>;
};

/**
 * Baches de MI célula (scope forzado a la `users.celula` del supervisor).
 * Sin célula → empty amable, nunca crash.
 */
export default async function MembersBachesPage({ searchParams }: Props) {
  const userId = await requireAuth();
  const range = resolveBachesRange(await searchParams);
  const { celula, groups } = await getCachedSupervisorBachesOverview(userId, range.desde, range.hasta);
  const productivity = await getProductivitySummaryByPersonDay(
    groups.flatMap((group) => group.persons.map((person) => person.key)),
    range.desde,
    range.hasta,
  );

  return (
    <BachesView
      eyebrow="Miembros"
      basePath="/members/baches"
      periodo={range.periodo}
      refParam={range.ref}
      desde={range.desde}
      hasta={range.hasta}
      today={todayISO()}
      hasScope={celula !== null}
      showCelulaSections={false}
      groups={groups}
      productivity={productivity}
      rangeError={range.rangeError}
    />
  );
}
