import Link from "next/link";
import { ChevronLeftIcon, ChevronRightIcon, ClockIcon, ShieldAlertIcon, UsersIcon } from "lucide-react";

import { PageHeader } from "@/components/layout/page-header";
import { AppleCard } from "@/components/feature/card";
import { type DayPreview } from "@/components/feature/matcheador-period-charts";
import { MatcheadoresRoster } from "@/components/feature/matcheadores-roster";
import { MatcheadoresTardios, type TardiosPerson } from "@/components/feature/matcheadores-tardios";
import { PersonAvatar } from "@/components/feature/person-avatar";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { requirePm } from "@/lib/auth-guard";
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch";
import { listSanctionsUpTo } from "@/lib/db/repos/timeoff-switch";
import type { TimeOffStatus } from "@/lib/domain/timeoff";
import { TIME_OFF_STATUS_LABEL } from "@/lib/domain/timeoff";
import { eachDateInRange, formatArgShortDay, todayISO } from "@/lib/domain/date";
import {
  MATCHEADORES_TARDIOS_MIN_MONTH,
  buildRoster,
  groupByStartMonth,
  groupRosterByCelula,
  monthBounds,
  monthLabelEs,
  monthLoginBounds,
  resolveTardiosMonth,
  shiftMonth,
  spanLabel,
  summarizeLateByPerson,
} from "@/lib/domain/pm-matcheadores";
import { LATE_LOGIN_THRESHOLD } from "@/lib/services/notifications";
import { queryFirstLogins } from "@/lib/services/pm-dashboard";
import { cn } from "@/lib/utils";

export const metadata = {
  title: "Matcheadores",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type MatcheadoresTab = "todos" | "sanciones" | "tardios";

type Props = {
  searchParams: Promise<{ tab?: string | string[]; mes?: string | string[] }>;
};

/** ?tab= shareable (mismo patrón que /pm/actividad): valor desconocido cae a todos. */
function readTab(value: string | string[] | undefined): MatcheadoresTab {
  const single = Array.isArray(value) ? value[0] : value;
  return single === "sanciones" || single === "tardios" ? single : "todos";
}

function readParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Pestañas por URL (Links con aria-current, el server carga solo el tab
 * activo — mismo patrón que ActivityView): el link activo suma min-h-44 y
 * anillo de foco por el límite duro de badesign, el resto del lenguaje
 * (píldoras rounded-full, activo invertido) es el del repo.
 */
function MatcheadoresTabs({ tab, mes }: { tab: MatcheadoresTab; mes: string }) {
  const linkClass = (active: boolean) =>
    cn(
      "inline-flex min-h-[44px] items-center rounded-full px-3 text-sm font-medium outline-none transition-colors",
      "focus-visible:ring-2 focus-visible:ring-ring/60",
      active ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
    );
  return (
    <nav
      aria-label="Secciones de matcheadores"
      className="inline-flex items-center gap-1 rounded-full border border-foreground/10 bg-card p-1"
    >
      <Link
        href="/pm/matcheadores"
        aria-current={tab === "todos" ? "page" : undefined}
        className={linkClass(tab === "todos")}
      >
        Todos
      </Link>
      <Link
        href="/pm/matcheadores?tab=sanciones"
        aria-current={tab === "sanciones" ? "page" : undefined}
        className={linkClass(tab === "sanciones")}
      >
        Sanciones
      </Link>
      <Link
        href={`/pm/matcheadores?tab=tardios&mes=${mes}`}
        aria-current={tab === "tardios" ? "page" : undefined}
        className={linkClass(tab === "tardios")}
      >
        Tardíos
      </Link>
    </nav>
  );
}

/** Una sanción ya resuelta a persona (filas sin personId se saltean en el join). */
type SanctionRow = {
  id: string;
  startDate: string;
  endDate: string;
  status: TimeOffStatus;
  note: string | undefined;
  personId: string;
  label: string;
  celula: string | null;
  picture: string | null;
};

function Shell({ tab, mes, children }: { tab: MatcheadoresTab; mes: string; children: React.ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-4xl space-y-8">
      <PageHeader eyebrow="PM · Matcheadores" title="Matcheadores" />
      <MatcheadoresTabs tab={tab} mes={mes} />
      {children}
    </div>
  );
}

/**
 * /pm/matcheadores — roster global PM con tres pestañas por URL:
 * - todos (default): roster agrupado por célula con filtro instantáneo.
 * - sanciones: tabla de sanciones por mes de inicio (startDate desc).
 * - tardios: atrasos del mes (?mes=YYYY-MM) con la tira reutilizada.
 * Cada tab carga SOLO sus datos en el server; sin stats por fila en todos
 * por diseño (ese fan-out sería N+1). Contrato read-only: sin mutations.
 */
export default async function PmMatcheadoresPage({ searchParams }: Props) {
  await requirePm();
  const params = await searchParams;
  const tab = readTab(params.tab);
  const today = todayISO();
  // El mes se resuelve siempre (los links de tabs lo preservan en tardíos).
  const mes = resolveTardiosMonth(readParam(params.mes), today);

  if (tab === "sanciones") {
    const [globalMembers, sanctions] = await Promise.all([
      listMembersGlobalWithPerson(),
      listSanctionsUpTo(today),
    ]);
    const memberToPerson = new Map<string, { personId: string; label: string; celula: string | null; picture: string | null }>();
    for (const row of buildRoster(globalMembers)) {
      for (const memberId of row.memberIds) {
        memberToPerson.set(memberId, {
          personId: row.personId,
          label: row.label,
          celula: row.celula,
          picture: row.picture,
        });
      }
    }
    // Un renglón por sanción; members con personId NULL se saltean en silencio
    // (misma regla que el roster y el perfil).
    const rows: SanctionRow[] = sanctions.flatMap((sanction) => {
      const person = memberToPerson.get(sanction.memberId);
      if (!person) return [];
      return [
        {
          id: sanction.id,
          startDate: sanction.startDate,
          endDate: sanction.endDate,
          status: sanction.status,
          note: sanction.note,
          ...person,
        },
      ];
    });
    const groups = groupByStartMonth(rows);

    return (
      <Shell tab={tab} mes={mes}>
        {groups.length === 0 ? (
          <AppleCard>
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ShieldAlertIcon />
                </EmptyMedia>
                <EmptyTitle>Sin sanciones</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <EmptyDescription>No hay sanciones registradas.</EmptyDescription>
              </EmptyContent>
            </Empty>
          </AppleCard>
        ) : (
          <div className="space-y-8">
            {groups.map((group) => (
              <section key={group.month} aria-label={`Sanciones de ${group.label}`}>
                <div className="flex items-baseline justify-between gap-3 px-1 pb-3">
                  <h2 className="text-sm font-semibold tracking-tight text-foreground">{group.label}</h2>
                  <p className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {group.items.length} {group.items.length === 1 ? "sanción" : "sanciones"}
                  </p>
                </div>
                <AppleCard>
                  <table className="w-full border-collapse text-sm">
                    <thead className="hidden sm:table-header-group">
                      <tr className="border-b border-foreground/10 text-left">
                        <th scope="col" className="px-3 py-2 text-xs font-medium text-muted-foreground">
                          Usuario
                        </th>
                        <th scope="col" className="px-3 py-2 text-xs font-medium text-muted-foreground">
                          Desde
                        </th>
                        <th scope="col" className="px-3 py-2 text-xs font-medium text-muted-foreground">
                          Hasta
                        </th>
                        <th scope="col" className="px-3 py-2 text-right text-xs font-medium text-muted-foreground">
                          Duración
                        </th>
                        <th scope="col" className="px-3 py-2 text-right text-xs font-medium text-muted-foreground">
                          Estado
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {group.items.map((row) => (
                        <tr
                          key={row.id}
                          className="block border-t border-foreground/5 first:border-t-0 sm:table-row"
                        >
                          <td className="block px-1 pt-2 pb-1 sm:table-cell sm:px-3 sm:py-3">
                            <Link
                              href={`/pm/matcheadores/${encodeURIComponent(row.personId)}`}
                              aria-label={`Ver perfil de ${row.label}`}
                              className="flex min-h-[44px] items-center gap-3 rounded-xl px-2 py-1 outline-none transition-colors hover:bg-foreground/5 focus-visible:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-foreground/30"
                            >
                              <PersonAvatar name={row.label} picture={row.picture} className="size-8" />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium text-foreground">
                                  {row.label}
                                </span>
                                <span className="block truncate text-xs text-muted-foreground">
                                  {row.celula ?? "Sin célula"}
                                  {row.note ? ` · ${row.note}` : ""}
                                </span>
                              </span>
                            </Link>
                          </td>
                          <td className="block px-3 py-0.5 text-sm text-foreground tabular-nums sm:table-cell sm:py-3">
                            <span className="text-xs text-muted-foreground sm:hidden">Desde </span>
                            {formatArgShortDay(row.startDate)}
                          </td>
                          <td className="block px-3 py-0.5 text-sm text-foreground tabular-nums sm:table-cell sm:py-3">
                            <span className="text-xs text-muted-foreground sm:hidden">Hasta </span>
                            {formatArgShortDay(row.endDate)}
                          </td>
                          <td className="block px-3 py-0.5 text-sm text-muted-foreground tabular-nums sm:table-cell sm:py-3 sm:text-right">
                            <span className="text-xs text-muted-foreground sm:hidden">Duración </span>
                            {spanLabel(row.startDate, row.endDate)}
                          </td>
                          <td className="block px-3 pt-0.5 pb-3 text-sm text-muted-foreground sm:table-cell sm:px-3 sm:py-3 sm:text-right">
                            <span className="text-xs text-muted-foreground sm:hidden">Estado </span>
                            {TIME_OFF_STATUS_LABEL[row.status]}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </AppleCard>
              </section>
            ))}
          </div>
        )}
      </Shell>
    );
  }

  if (tab === "tardios") {
    const { firstDay, lastDay } = monthBounds(mes);
    const monthDays = eachDateInRange(firstDay, lastDay);
    const currentMonth = today.slice(0, 7);
    const prevMes = shiftMonth(mes, -1);
    const nextMes = shiftMonth(mes, 1);
    const lateCutoff = LATE_LOGIN_THRESHOLD.hour * 60 + LATE_LOGIN_THRESHOLD.minute;

    const [firstLoginRows, globalMembers] = await Promise.all([
      queryFirstLogins(monthLoginBounds(mes)),
      listMembersGlobalWithPerson(),
    ]);
    // Solo personas con ≥1 día tardío, orden alfabético es-locale (regla en
    // el dominio); el rótulo final puede venir del roster, así que se
    // reordena por label acá para que lo visible quede alfabético.
    const summaries = summarizeLateByPerson(firstLoginRows, lateCutoff);
    const rosterByPerson = new Map(buildRoster(globalMembers).map((row) => [row.personId, row]));

    // Datos serializables para el wrapper cliente (sin Maps ni funciones).
    const persons: TardiosPerson[] = summaries
      .map((summary) => {
        const person = rosterByPerson.get(summary.personId);
        const label = person?.label ?? summary.personName ?? "Persona sin nombre";
        // La misma tira del perfil, a escala mes (28–31 celdas DayPreview).
        const firstByDay = new Map(summary.byDay.map((day) => [day.artDay, day] as const));
        const days: DayPreview[] = monthDays.map((day) => {
          const found = firstByDay.get(day) ?? null;
          return {
            kind: "day",
            day,
            state: found === null ? "none" : found.late ? "late" : "onTime",
            minutesLate: found?.late ? found.minutesLate : 0,
            firstLoginAt: found?.firstLoginAt ?? null,
          };
        });
        const lateDetails = summary.byDay
          .filter((day) => day.late)
          .sort((a, b) => a.artDay.localeCompare(b.artDay))
          .map((day) => ({
            artDay: day.artDay,
            firstLoginAt: day.firstLoginAt,
            minutesLate: day.minutesLate,
          }));
        return {
          personId: summary.personId,
          label,
          celula: person?.celula ?? null,
          picture: person?.picture ?? summary.picture,
          lateDays: summary.lateDays,
          lateDetails,
          days,
        };
      })
      .sort((a, b) => a.label.localeCompare(b.label, "es"));

    const arrowClass =
      "inline-flex h-11 w-11 items-center justify-center rounded-full border border-foreground/10 text-foreground outline-none transition-colors hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/60";

    return (
      <Shell tab={tab} mes={mes}>
        <div className="flex items-center justify-between gap-3">
          {mes > MATCHEADORES_TARDIOS_MIN_MONTH ? (
            <Link
              href={`/pm/matcheadores?tab=tardios&mes=${prevMes}`}
              aria-label={`Ver ${monthLabelEs(prevMes)}`}
              className={arrowClass}
            >
              <ChevronLeftIcon className="size-4" aria-hidden />
            </Link>
          ) : (
            <span aria-hidden className="inline-flex h-11 w-11 items-center justify-center rounded-full border border-foreground/5 text-muted-foreground/40">
              <ChevronLeftIcon className="size-4" aria-hidden />
            </span>
          )}
          <div className="text-center">
            <h2 aria-live="polite" className="text-sm font-semibold tracking-tight text-foreground">
              {monthLabelEs(mes)}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">Primer ingreso posterior a las 09:30 ART</p>
          </div>
          {mes < currentMonth ? (
            <Link
              href={`/pm/matcheadores?tab=tardios&mes=${nextMes}`}
              aria-label={`Ver ${monthLabelEs(nextMes)}`}
              className={arrowClass}
            >
              <ChevronRightIcon className="size-4" aria-hidden />
            </Link>
          ) : (
            <span aria-hidden className="inline-flex h-11 w-11 items-center justify-center rounded-full border border-foreground/5 text-muted-foreground/40">
              <ChevronRightIcon className="size-4" aria-hidden />
            </span>
          )}
        </div>

        {persons.length === 0 ? (
          <AppleCard>
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ClockIcon />
                </EmptyMedia>
                <EmptyTitle>Sin tardíos</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <EmptyDescription>
                  Todos los ingresos de {monthLabelEs(mes).toLowerCase()} fueron a horario.
                </EmptyDescription>
              </EmptyContent>
            </Empty>
          </AppleCard>
        ) : (
          <MatcheadoresTardios persons={persons} desde={firstDay} hasta={lastDay} />
        )}
      </Shell>
    );
  }

  const globalMembers = await listMembersGlobalWithPerson();
  const groups = groupRosterByCelula(buildRoster(globalMembers));

  return (
    <Shell tab={tab} mes={mes}>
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
              <EmptyDescription>Todavía no hay personas vinculadas en ninguna célula.</EmptyDescription>
            </EmptyContent>
          </Empty>
        </AppleCard>
      ) : (
        <MatcheadoresRoster
          groups={groups.map((group) => ({
            celula: group.celula,
            rows: group.rows.map((row) => ({
              personId: row.personId,
              label: row.label,
              picture: row.picture,
            })),
          }))}
        />
      )}
    </Shell>
  );
}
