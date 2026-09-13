import { requireAuth } from "@/lib/auth-guard";
import { todayISO } from "@/lib/domain/date";
import {
  getSupervisorBachesOverview,
  resolveBachesRange,
} from "@/lib/services/baches-overview";
import { BachesView } from "@/components/feature/baches/baches-view";

export const metadata = {
  title: "Baches / Inactividad",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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
  const { celula, groups } = await getSupervisorBachesOverview(userId, range.desde, range.hasta);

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
      rangeError={range.rangeError}
    />
  );
}
