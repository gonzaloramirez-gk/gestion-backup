import Link from "next/link";
import { UsersIcon } from "lucide-react";

import { PageHeader } from "@/components/layout/page-header";
import { AppleCard } from "@/components/feature/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { requirePm } from "@/lib/auth-guard";
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members";
import { buildRoster, groupRosterByCelula } from "@/lib/domain/pm-matcheadores";

export const metadata = {
  title: "Matcheadores",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * /pm/matcheadores — global PM roster of ALL users grouped by celula,
 * ordered celula+name, each row linking to its stable person profile.
 * Roster-only by design (no per-row stats: that fan-out would be N+1);
 * stats load on the profile route.
 */
export default async function PmMatcheadoresPage() {
  await requirePm();
  const globalMembers = await listMembersGlobalWithPerson();
  const groups = groupRosterByCelula(buildRoster(globalMembers));
  const total = groups.reduce((sum, group) => sum + group.rows.length, 0);

  return (
    <div className="mx-auto w-full max-w-4xl space-y-6">
      <PageHeader
        eyebrow={`PM · Matcheadores · ${total} ${total === 1 ? "persona" : "personas"}`}
        title="Matcheadores"
      />

      {groups.length === 0 ? (
        <AppleCard>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <UsersIcon />
              </EmptyMedia>
              <EmptyTitle>Sin matcheadores</EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <EmptyDescription>
                Todavía no hay personas vinculadas en ninguna célula.
              </EmptyDescription>
            </EmptyContent>
          </Empty>
        </AppleCard>
      ) : (
        <div className="space-y-6">
          {groups.map((group) => (
            <section key={group.celula} aria-label={`Célula ${group.celula}`}>
              <AppleCard>
                <h2 className="px-1 pb-2 text-sm font-semibold tracking-tight text-foreground tabular-nums">
                  {group.celula} · {group.rows.length}
                </h2>
                <ul className="divide-y divide-foreground/5">
                  {group.rows.map((row) => (
                    <li key={row.personId}>
                      <Link
                        href={`/pm/matcheadores/${encodeURIComponent(row.personId)}`}
                        aria-label={`Ver perfil de ${row.label}`}
                        className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 outline-none transition-colors hover:bg-foreground/5 focus-visible:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-foreground/30"
                      >
                        <span className="min-w-0 truncate text-sm font-medium text-foreground">
                          {row.label}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                          {row.memberIds.length > 1 ? `${row.memberIds.length} filas` : "1 fila"}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </AppleCard>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
