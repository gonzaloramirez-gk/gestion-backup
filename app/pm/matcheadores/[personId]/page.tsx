import type { Metadata } from "next";
import Link from "next/link";
import {
  ArrowLeftIcon,
  CalendarDaysIcon,
  ClockIcon,
  LuggageIcon,
  MessageSquareTextIcon,
  MonitorIcon,
  OctagonXIcon,
} from "lucide-react";

import { PageHeader } from "@/components/layout/page-header";
import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requirePm } from "@/lib/auth-guard";
import { getPersonById } from "@/lib/db/repos/people";
import { listMembersByPersonIds } from "@/lib/db/repos/members";
import { listLogsByPerson } from "@/lib/db/repos/login-logs";
import { listSanctionsUpTo } from "@/lib/db/repos/timeoff";
import { getByMember } from "@/lib/services/tracking";
import { getTimeOffByMember } from "@/lib/services/timeoff";
import { listVacationsByMember } from "@/lib/services/vacations";
import { listMeetingsByMembers } from "@/lib/services/google-meetings";
import { loadBachesOverview } from "@/lib/services/baches-overview";
import { LATE_LOGIN_THRESHOLD } from "@/lib/services/notifications";
import { addDays, todayISO } from "@/lib/domain/date";
import { firstLoginsPerDay, utcMinutesOfDay } from "@/lib/domain/pm-matcheadores";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Props = {
  params: Promise<{ personId: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { personId } = await params;
  const person = await getPersonById(personId);
  return { title: person ? `${person.displayName} · Matcheador` : "Matcheador" };
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("es-AR", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Argentina/Buenos_Aires",
  });
}

/**
 * /pm/matcheadores/[personId] — read-only per-person composite over existing
 * sources (no writes, no actions imported). Unknown personId renders a
 * not-found state with a back link; zero member rows is a valid person
 * whose blocks all render empty. Default range: last 30d, meetings 45d.
 */
export default async function PmMatcheadorProfilePage({ params }: Props) {
  await requirePm();
  const { personId } = await params;
  const person = await getPersonById(personId);

  if (!person) {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <PageHeader eyebrow="PM · Matcheadores" title="Persona no encontrada" />
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MessageSquareTextIcon />
            </EmptyMedia>
            <EmptyTitle>Sin resultados</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <EmptyDescription>La persona que buscás no existe o fue eliminada.</EmptyDescription>
          </EmptyContent>
        </Empty>
        <div className="flex justify-center">
          <Link
            href="/pm/matcheadores"
            className="inline-flex items-center gap-1.5 rounded-full bg-foreground px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90"
          >
            <ArrowLeftIcon className="size-4" aria-hidden />
            Volver a matcheadores
          </Link>
        </div>
      </div>
    );
  }

  const members = await listMembersByPersonIds([personId]);
  const memberIds = members.map((m) => m.id);
  const today = todayISO();
  const desde = addDays(today, -30);
  const meetingsDesde = addDays(today, -45);
  const lateCutoff = LATE_LOGIN_THRESHOLD.hour * 60 + LATE_LOGIN_THRESHOLD.minute;

  const [trackingGroups, timeOffGroups, meetingsByMember, vacationGroups, logPage, allSanctions, bachesGroups] =
    await Promise.all([
      Promise.all(members.map((m) => getByMember(m.userId, m.id))),
      Promise.all(members.map((m) => getTimeOffByMember(m.userId, m.id))),
      listMeetingsByMembers(
        members.map((m) => ({ id: m.id, personId: m.personId })),
        meetingsDesde,
        today,
      ),
      Promise.all(memberIds.map((id) => listVacationsByMember(id))),
      listLogsByPerson(personId, { offset: 0, limit: 2000 }),
      listSanctionsUpTo(today),
      loadBachesOverview(desde, today, null),
    ]);

  const feedback = trackingGroups
    .flat()
    .sort((a, b) => b.record.recordDate.localeCompare(a.record.recordDate))
    .slice(0, 5);
  const ratings = feedback.map((f) => f.record.rating).filter((r): r is number => r !== null);
  const avgRating = ratings.length ? ratings.reduce((s, r) => s + r, 0) / ratings.length : null;

  const timeOff = timeOffGroups.flat().filter((e) => e.startDate <= today && e.endDate >= desde);
  const meetings = [...meetingsByMember.values()]
    .flat()
    .sort((a, b) => b.start.localeCompare(a.start))
    .slice(0, 10);
  const vacations = vacationGroups
    .flat()
    .filter((v) => v.endDate >= desde)
    .sort((a, b) => b.startDate.localeCompare(a.startDate))
    .slice(0, 10);
  const tardios = firstLoginsPerDay([...logPage.logs].reverse())
    .filter((d) => d.artDay >= desde && utcMinutesOfDay(d.firstLoginAt) > lateCutoff)
    .sort((a, b) => b.artDay.localeCompare(a.artDay));
  const sanctions = allSanctions.filter((s) => memberIds.includes(s.memberId) && s.endDate >= desde);
  const baches = bachesGroups.flatMap((g) =>
    g.persons.filter((p) => p.key === personId || (p.key.startsWith("member:") && memberIds.includes(p.key.slice(7)))),
  );
  const bacheNetSeconds = baches.reduce((s, b) => s + b.netSeconds, 0);
  const bacheNetCount = baches.reduce((s, b) => s + b.netCount, 0);
  const recentAccess = logPage.logs.slice(0, 10);

  return (
    <div className="mx-auto w-full max-w-4xl space-y-6">
      <PageHeader
        eyebrow={`PM · Matcheadores · últimos 30 días (${desde} → ${today})`}
        title={person.displayName}
      />

      <div>
        <Link
          href="/pm/matcheadores"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeftIcon className="size-4" aria-hidden />
          Volver a matcheadores
        </Link>
      </div>

      <AppleCard>
        <AppleCardHeader>
          <MessageSquareTextIcon className="size-4 text-muted-foreground" aria-hidden />
          <div>
            <AppleCardTitle>Feedback</AppleCardTitle>
            <AppleCardDescription>
              {avgRating !== null ? (
                <span className="tabular-nums">Promedio {avgRating.toFixed(1)} / 5 · últimos {feedback.length} registros.</span>
              ) : (
                "Seguimiento de la persona en sus células."
              )}
            </AppleCardDescription>
          </div>
        </AppleCardHeader>
        {feedback.length === 0 ? (
          <EmptyBlock title="Sin feedback" description="Todavía no hay registros de seguimiento para esta persona." />
        ) : (
          <ul className="divide-y divide-foreground/5">
            {feedback.map((f) => (
              <li key={f.record.id} className="flex items-center justify-between gap-3 py-2.5">
                <span className="text-sm text-foreground tabular-nums">{f.record.recordDate}</span>
                <span className="text-sm text-muted-foreground tabular-nums">
                  {f.record.rating !== null ? `${f.record.rating} / 5` : "Sin puntaje"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </AppleCard>

      <AppleCard>
        <AppleCardHeader>
          <CalendarDaysIcon className="size-4 text-muted-foreground" aria-hidden />
          <div>
            <AppleCardTitle>Calendario</AppleCardTitle>
            <AppleCardDescription>Ausencias de los últimos 30 días y reuniones de los últimos 45 días.</AppleCardDescription>
          </div>
        </AppleCardHeader>
        {timeOff.length === 0 && meetings.length === 0 ? (
          <EmptyBlock title="Sin movimientos" description="No hay ausencias ni reuniones en el período." />
        ) : (
          <ul className="divide-y divide-foreground/5">
            {timeOff.map((e) => (
              <li key={e.id} className="flex items-center justify-between gap-3 py-2.5">
                <span className="text-sm text-foreground">Ausencia · {e.type}</span>
                <span className="text-sm text-muted-foreground tabular-nums">{e.startDate} → {e.endDate}</span>
              </li>
            ))}
            {meetings.map((m) => (
              <li key={m.id} className="flex items-center justify-between gap-3 py-2.5">
                <span className="min-w-0 truncate text-sm text-foreground">{m.title ?? "Reunión"}</span>
                <span className="shrink-0 text-sm text-muted-foreground tabular-nums">{formatDateTime(m.start)}</span>
              </li>
            ))}
          </ul>
        )}
      </AppleCard>

      <AppleCard>
        <AppleCardHeader>
          <LuggageIcon className="size-4 text-muted-foreground" aria-hidden />
          <div>
            <AppleCardTitle>Vacaciones</AppleCardTitle>
            <AppleCardDescription>Solicitudes que cubren los últimos 30 días.</AppleCardDescription>
          </div>
        </AppleCardHeader>
        {vacations.length === 0 ? (
          <EmptyBlock title="Sin vacaciones" description="No hay solicitudes en el período." />
        ) : (
          <ul className="divide-y divide-foreground/5">
            {vacations.map((v) => (
              <li key={v.id} className="flex items-center justify-between gap-3 py-2.5">
                <span className="text-sm text-foreground tabular-nums">{v.startDate} → {v.endDate}</span>
                <span className="text-sm text-muted-foreground">{v.status}</span>
              </li>
            ))}
          </ul>
        )}
      </AppleCard>

      <AppleCard>
        <AppleCardHeader>
          <ClockIcon className="size-4 text-muted-foreground" aria-hidden />
          <div>
            <AppleCardTitle>Ingresos tardíos</AppleCardTitle>
            <AppleCardDescription>
              <span className="tabular-nums">Primer ingreso posterior a las 09:30 ART · {tardios.length} días.</span>
            </AppleCardDescription>
          </div>
        </AppleCardHeader>
        {tardios.length === 0 ? (
          <EmptyBlock title="Sin tardíos" description="Todos los ingresos del período fueron a horario." />
        ) : (
          <ul className="divide-y divide-foreground/5">
            {tardios.map((t) => (
              <li key={t.artDay} className="flex items-center justify-between gap-3 py-2.5">
                <span className="text-sm text-foreground tabular-nums">{t.artDay}</span>
                <span className="text-sm text-muted-foreground tabular-nums">{formatDateTime(t.firstLoginAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </AppleCard>

      <AppleCard>
        <AppleCardHeader>
          <OctagonXIcon className="size-4 text-muted-foreground" aria-hidden />
          <div>
            <AppleCardTitle>Suspensiones</AppleCardTitle>
            <AppleCardDescription>Sanciones vigentes en los últimos 30 días.</AppleCardDescription>
          </div>
        </AppleCardHeader>
        {sanctions.length === 0 ? (
          <EmptyBlock title="Sin suspensiones" description="No hay sanciones que cubran el período." />
        ) : (
          <ul className="divide-y divide-foreground/5">
            {sanctions.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-3 py-2.5">
                <span className="text-sm text-foreground tabular-nums">{s.startDate} → {s.endDate}</span>
                <span className="text-sm text-muted-foreground">{s.note ?? s.status}</span>
              </li>
            ))}
          </ul>
        )}
      </AppleCard>

      <AppleCard>
        <AppleCardHeader>
          <MonitorIcon className="size-4 text-muted-foreground" aria-hidden />
          <div>
            <AppleCardTitle>Extras</AppleCardTitle>
            <AppleCardDescription>
              <span className="tabular-nums">
                Baches netos {Math.round(bacheNetSeconds / 60)} min en {bacheNetCount} ventanas · últimos accesos.
              </span>
            </AppleCardDescription>
          </div>
        </AppleCardHeader>
        {baches.length === 0 && recentAccess.length === 0 ? (
          <EmptyBlock title="Sin extras" description="No hay baches ni accesos registrados en el período." />
        ) : (
          <ul className="divide-y divide-foreground/5">
            {recentAccess.map((log) => (
              <li key={log.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <span className="text-sm text-foreground tabular-nums">{formatDateTime(log.loggedInAt)}</span>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {log.location ? `${log.location} · IP ${log.ip ?? "—"}` : (log.ip ?? "sin IP")}
                </span>
              </li>
            ))}
          </ul>
        )}
      </AppleCard>
    </div>
  );
}

function EmptyBlock({ title, description }: { title: string; description: string }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyContent>
    </Empty>
  );
}
