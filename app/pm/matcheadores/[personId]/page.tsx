import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeftIcon, ArrowRightIcon, GlobeIcon, MessageSquareTextIcon, MonitorIcon } from "lucide-react";

import { AppleCard } from "@/components/feature/card";
import {
  MatcheadorLateStrip,
  MatcheadorRangeTrack,
  type DayPreview,
} from "@/components/feature/matcheador-period-charts";
import { PersonAvatar } from "@/components/feature/person-avatar";
import { IpProvidersLine } from "@/components/feature/ip-providers";
import { IpRiskBadge } from "@/components/feature/ip-risk-badge";
import { ReprimandForm } from "@/components/feature/reprimand-form";
import { ReprimandList } from "@/components/feature/reprimand-list";
import { TrackingRecordCard } from "@/components/feature/tracking-record-card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";
import { requirePm } from "@/lib/auth-guard";
import { getPersonById } from "@/lib/db/repos/people-switch";
import { listMembersByPersonIds } from "@/lib/db/repos/members-switch";
import { getUserById } from "@/lib/db/repos/users-switch";
import { listLogsByPerson } from "@/lib/db/repos/login-logs-switch";
import { listSanctionsUpTo } from "@/lib/db/repos/timeoff-switch";
import { getByMember } from "@/lib/services/tracking";
import { getTimeOffByMember } from "@/lib/services/timeoff";
import { listReprimandsForPerson } from "@/lib/services/reprimands";
import { listVacationsByMember } from "@/lib/services/vacations";
import { listMeetingsByMembers } from "@/lib/services/google-meetings";
import { LATE_LOGIN_THRESHOLD } from "@/lib/services/notifications";
import {
  addDays,
  eachDateInRange,
  formatArgShortDay,
  toArgTime,
  todayISO,
} from "@/lib/domain/date";
import { TIME_OFF_STATUS_LABEL, TIME_OFF_TYPE_LABEL } from "@/lib/domain/timeoff";
import { VACATION_STATUS_LABEL, daysBetween } from "@/lib/domain/vacations";
import {
  firstLoginsPerDay,
  paginateList,
  sortNewestFirst,
  utcMinutesOfDay,
} from "@/lib/domain/pm-matcheadores";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Filas del bloque "Accesos" — los primeros 10 como adelanto, mismo tamaño que /asistencias/[personId]. */
const ACCESS_PAGE_SIZE = 10;

/**
 * Registros por página del bloque "Feedback". Menos que Accesos porque cada
 * registro lleva el texto completo del supervisor: cinco notas ya llenan la
 * pantalla y el resto son un scroll, no una lectura.
 */
const FEEDBACK_PAGE_SIZE = 5;

type Props = {
  params: Promise<{ personId: string }>;
  /**
   * El bloque Feedback pagina con su propio parámetro (`?feedback=`); los que
   * valen 1 no se escriben en la URL. Accesos muestra sólo los primeros 10 con
   * salida al historial completo, sin parámetro.
   */
  searchParams: Promise<{ feedback?: string | string[] }>;
};

/** Número de página pedido por query (?feedback), 1 si no vino. */
function readPageParam(value: string | string[] | undefined): number {
  return Number(typeof value === "string" ? value : "1") || 1;
}

/**
 * Href del bloque Feedback: mueve su parámetro y conserva la forma base, así
 * "?feedback=2" sobrevive a la navegación del bloque.
 */
function blockHref(
  baseHref: string,
  current: { feedback: number },
  block: "feedback",
  page: number,
): string {
  const next = { ...current, [block]: page };
  const params = new URLSearchParams();
  if (next.feedback > 1) params.set("feedback", String(next.feedback));
  const query = params.toString();
  return query ? `${baseHref}?${query}` : baseHref;
}

/**
 * Timestamp de acceso con la misma forma que /asistencias/[personId]: una sola
 * línea, es-AR y zona ART explícita. Es la fuente de verdad de las filas del
 * bloque, así que se replica literal en vez de componer con los helpers cortos
 * de fecha (que parten el día y la hora en dos columnas).
 */
function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString("es-AR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Argentina/Buenos_Aires",
  });
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { personId } = await params;
  const person = await getPersonById(personId);
  return { title: person ? `${person.displayName} · Matcheador` : "Matcheador" };
}

/** "4,2" — decimal es-AR con un dígito (nunca "4.20" ni "4,20"). */
function decimal1(value: number): string {
  return value.toLocaleString("es-AR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

/** Días inclusive de un rango [start, end] ("3 días", "1 día"). */
function spanDays(start: string, end: string): number {
  return Math.max(1, daysBetween(start, end) + 1);
}

function spanLabel(start: string, end: string): string {
  const days = spanDays(start, end);
  return `${days} ${days === 1 ? "día" : "días"}`;
}

/** "15 sept → 22 sept" con rango colapsado cuando es un solo día. */
function rangeLabel(start: string, end: string): string {
  return start === end ? formatArgShortDay(start) : `${formatArgShortDay(start)} → ${formatArgShortDay(end)}`;
}

/**
 * Dirección de la tendencia del historial, en una línea y sin gráfico: cuánto
 * vale la última nota contra la primera, con la comparación explícita para que
 * no haya que interpretar una flecha que apunta al revés del orden de la
 * lista. `null` cuando no hay dos notas con puntaje (no hay tendencia).
 */
function trendLabel(ratingsOldestFirst: number[]): string | null {
  if (ratingsOldestFirst.length < 2) return null;
  const delta = ratingsOldestFirst[ratingsOldestFirst.length - 1] - ratingsOldestFirst[0];
  if (delta === 0) return "sin cambios desde la primera nota";
  return `${delta > 0 ? "+" : "−"}${decimal1(Math.abs(delta))} desde la primera nota`;
}

/**
 * Gráficos — CSS puro, sin librería de charts: barras de altura proporcional
 * y rangos posicionados sobre la misma ventana de 30 días. La forma y las
 * áreas sensibles viven en `matcheador-period-charts` (cliente); el servidor
 * arma las filas planas que cruzan el límite, sin Maps ni funciones.
 */

/** Última figura del encabezado: valor a la derecha, siempre tabular. */
function LedgerRow({ label, value, muted }: { label: string; value: string; muted?: boolean }) {
  return (
    <div className="flex min-h-[44px] items-baseline justify-between gap-3 py-2">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "shrink-0 text-sm font-semibold tabular-nums",
          muted ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Bloques
// ---------------------------------------------------------------------------

/** Encabezado de bloque: título + descriptor a la derecha, una sola jerarquía. */
function SectionHead({ id, title, note }: { id: string; title: string; note: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 pb-3">
      <h2 id={id} className="text-base font-semibold tracking-tight text-foreground">
        {title}
      </h2>
      <p className="shrink-0 text-xs text-muted-foreground tabular-nums">{note}</p>
    </div>
  );
}

function EmptyBlock({ title, description }: { title: string; description: string }) {
  return (
    <Empty className="py-6">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyContent>
    </Empty>
  );
}

/**
 * /pm/matcheadores/[personId] — compuesto por persona sobre las fuentes
 * existentes. Única escritura: el form de apercibimientos, que postea a
 * `/api/pm/apercibimientos` (ruta PM-only) — no importa server actions. Un
 * personId desconocido muestra not-found con back link; cero filas de miembro
 * es una persona válida cuyos bloques quedan vacíos. Rango default: últimos
 * 30d, reuniones 45d.
 *
 * Jerarquía de lectura: encabezado (identidad + ledger), el historial completo
 * de Feedback (a ancho completo, porque el texto de los supervisores es lo
 * que el matcheador vino a leer), Ingresos tardíos y un grupo silencioso al
 * pie (sanciones, apercibimientos, calendario, vacaciones, accesos).
 */
export default async function PmMatcheadorProfilePage({ params, searchParams }: Props) {
  await requirePm();
  const { personId } = await params;
  const { feedback: feedbackParam } = await searchParams;
  const requestedFeedbackPage = readPageParam(feedbackParam);
  const person = await getPersonById(personId);

  if (!person) {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
          Persona no encontrada
        </h1>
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
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-foreground px-4 py-2 text-sm font-medium text-background outline-none transition-[opacity,transform] duration-150 ease-out hover:opacity-90 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-2"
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

  const [trackingGroups, timeOffGroups, meetingsByMember, vacationGroups, logPage, accessPage, allSanctions, reprimands] =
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
      // El bloque Accesos muestra sólo este adelanto (primeros 10); el conteo
      // total alimenta el note y el resto vive en /pm/accesos/[personId].
      listLogsByPerson(personId, { offset: 0, limit: ACCESS_PAGE_SIZE }),
      listSanctionsUpTo(today),
      // Apercibimientos: registro propio person-scoped (no time_off), sin
      // ventana de período — se ve el histórico completo.
      listReprimandsForPerson(personId),
    ]);

  // Células de los vínculos (users.celula del owner), para el encabezado.
  const ownerIds = [...new Set(members.map((m) => m.userId))];
  const owners = await Promise.all(ownerIds.map((id) => getUserById(id)));
  const celulas = [...new Set(owners.flatMap((u) => (u?.celula ? [u.celula] : [])))].sort((a, b) =>
    a.localeCompare(b, "es"),
  );

  // Feedback: historial COMPLETO de la persona, en orden cronológico inverso
  // (más nuevo primero) con el mismo desempate que el historial del
  // supervisor. Los deltas de evaluación se calculan contra el registro
  // inmediatamente anterior en la lista completa, así la primera fila de cada
  // página también los tiene aunque el anterior haya quedado en la página
  // anterior.
  const feedbackAll = sortNewestFirst(trackingGroups.flat());
  const feedbackPage = paginateList(feedbackAll, requestedFeedbackPage, FEEDBACK_PAGE_SIZE);
  const feedbackOffset = (feedbackPage.page - 1) * FEEDBACK_PAGE_SIZE;
  const feedbackRows = feedbackPage.items.map((entry, index) => ({
    entry,
    previousEvaluations: feedbackAll[feedbackOffset + index + 1]?.evaluations,
  }));
  const feedbackTotal = feedbackPage.total;
  const ratings = feedbackAll
    .map((f) => f.record.rating)
    .filter((r): r is number => r !== null)
    .reverse();
  const avgRating = ratings.length ? ratings.reduce((s, r) => s + r, 0) / ratings.length : null;
  const feedbackTrend = trendLabel(ratings);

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

  // Ventana amplia (2000 filas) que alimenta SÓLO la tira de 30 días: hay que
  // ver todos los ingresos del período para separar "a horario" de "sin
  // ingreso". El bloque "Accesos" no la usa — trae su propio adelanto de 10.
  // Todos los primeros ingresos del período (no sólo los tardíos).
  const firstLogins = firstLoginsPerDay([...logPage.logs].reverse()).filter(
    (d) => d.artDay >= desde && d.artDay <= today,
  );
  const tardios = firstLogins
    .filter((d) => utcMinutesOfDay(d.firstLoginAt) > lateCutoff)
    .sort((a, b) => b.artDay.localeCompare(a.artDay));
  const minutesLate = (iso: string) => utcMinutesOfDay(iso) - lateCutoff;

  // La tira se arma como un array plano de filas (no Maps: no cruzan el
  // límite servidor → cliente). `firstLoginAt` viaja para que la tarjeta
  // muestre la hora real del primer ingreso, no sólo el delay.
  const firstByDay = new Map(firstLogins.map((d) => [d.artDay, d.firstLoginAt] as const));
  const stripDays: DayPreview[] = eachDateInRange(desde, today).map((day) => {
    const first = firstByDay.get(day) ?? null;
    const late = first !== null && utcMinutesOfDay(first) > lateCutoff;
    return {
      kind: "day",
      day,
      state: first === null ? "none" : late ? "late" : "onTime",
      minutesLate: late && first ? minutesLate(first) : 0,
      firstLoginAt: first,
    };
  });

  const sanctions = allSanctions.filter((s) => memberIds.includes(s.memberId) && s.endDate >= desde);

  const accessLogs = accessPage.logs;
  const accessTotal = accessPage.total;
  const baseHref = `/pm/matcheadores/${personId}`;
  const feedbackPageNumber = feedbackPage.page;
  const feedbackTotalPages = feedbackPage.totalPages;
  /** Estado de paginación del bloque Feedback, para armar hrefs que lo preserven. */
  const blockPages = { feedback: feedbackPageNumber };

  const metaLine = [
    celulas.length > 0 ? celulas.join(" · ") : "Sin célula",
    person.googleEmail,
    `${members.length} ${members.length === 1 ? "vínculo" : "vínculos"}`,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="mx-auto w-full max-w-4xl space-y-10">
      <Link
        href="/pm/matcheadores"
        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg text-sm font-medium text-muted-foreground outline-none transition-[color,transform] duration-150 ease-out hover:text-foreground active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <ArrowLeftIcon className="size-4" aria-hidden />
        Volver a matcheadores
      </Link>

      <AppleCard>
        <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:gap-8">
          <div className="flex min-w-0 flex-1 items-center gap-4">
            <PersonAvatar name={person.displayName} picture={person.picture} className="size-14 text-lg" />
            <div className="min-w-0">
              <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
                {person.displayName}
              </h1>
              <p className="mt-0.5 truncate text-sm text-muted-foreground" title={metaLine}>
                {metaLine}
              </p>
            </div>
          </div>

          <dl className="w-full shrink-0 divide-y divide-foreground/5 lg:w-64 lg:shrink lg:border-l lg:border-foreground/5 lg:pl-8 lg:divide-y-0">
            <LedgerRow
              label="Feedback promedio"
              value={avgRating !== null ? `${decimal1(avgRating)} / 5` : "Sin datos"}
              muted={avgRating === null}
            />
            <LedgerRow
              label="Ingresos tardíos"
              value={`${tardios.length} ${tardios.length === 1 ? "día" : "días"}`}
              muted={tardios.length === 0}
            />
            <LedgerRow
              label="Suspensiones"
              value={sanctions.length === 0 ? "Ninguna" : `${sanctions.length}`}
              muted={sanctions.length === 0}
            />
            <LedgerRow
              label="Apercibimientos"
              value={reprimands.length === 0 ? "Ninguno" : `${reprimands.length}`}
              muted={reprimands.length === 0}
            />
          </dl>
        </div>
      </AppleCard>

      {/* Señal dominante #1 — el texto de los supervisores manda. A ancho
          completo y con la misma presentación del historial de seguimiento, así
          el matcheador lee exactamente lo que el supervisor escribió. */}
      <section aria-labelledby="perfil-feedback">
        <SectionHead
          id="perfil-feedback"
          title="Feedback"
          note={
            feedbackTotal === 0
              ? "Sin registros"
              : avgRating !== null
                ? `Promedio ${decimal1(avgRating)} / 5 · ${feedbackTotal} ${feedbackTotal === 1 ? "registro" : "registros"}`
                : `${feedbackTotal} ${feedbackTotal === 1 ? "registro" : "registros"}`
          }
        />
        {feedbackTotal === 0 ? (
          <AppleCard>
            <EmptyBlock title="Sin feedback" description="Todavía no hay registros de seguimiento para esta persona." />
          </AppleCard>
        ) : (
          <div className="flex flex-col gap-3">
            {feedbackTrend ? (
              <p className="text-xs text-muted-foreground tabular-nums">Tendencia · {feedbackTrend}</p>
            ) : null}

            <ul className="space-y-3">
              {feedbackRows.map(({ entry, previousEvaluations }) => (
                <TrackingRecordCard
                  key={entry.record.id}
                  entry={entry}
                  previousEvaluations={previousEvaluations}
                />
              ))}
            </ul>

            {feedbackTotalPages > 1 ? (
              <div className="flex flex-col items-center gap-1 border-t border-foreground/5 pt-3">
                <Pagination>
                  <PaginationContent>
                    {feedbackPageNumber > 1 ? (
                      <PaginationItem>
                        <PaginationPrevious
                          className="h-11 lg:h-8"
                          href={blockHref(baseHref, blockPages, "feedback", feedbackPageNumber - 1)}
                          text="Anterior"
                        />
                      </PaginationItem>
                    ) : null}
                    <PaginationItem>
                      <span className="px-3 text-xs text-muted-foreground tabular-nums">
                        Página {feedbackPageNumber} de {feedbackTotalPages}
                      </span>
                    </PaginationItem>
                    {feedbackPageNumber < feedbackTotalPages ? (
                      <PaginationItem>
                        <PaginationNext
                          className="h-11 lg:h-8"
                          href={blockHref(baseHref, blockPages, "feedback", feedbackPageNumber + 1)}
                          text="Siguiente"
                        />
                      </PaginationItem>
                    ) : null}
                  </PaginationContent>
                </Pagination>
              </div>
            ) : null}
          </div>
        )}
      </section>

      {/* Señal dominante #2. */}
      <section aria-labelledby="perfil-tardios">
        <SectionHead
          id="perfil-tardios"
          title="Ingresos tardíos"
          note={`Primer ingreso posterior a las 09:30 ART · ${tardios.length} ${tardios.length === 1 ? "día" : "días"}`}
        />
        <AppleCard>
          <div className="flex flex-col gap-5">
            <MatcheadorLateStrip days={stripDays} desde={desde} hasta={today} />
            {tardios.length === 0 ? (
              <EmptyBlock title="Sin tardíos" description="Todos los ingresos del período fueron a horario." />
            ) : (
              <ul className="divide-y divide-foreground/5">
                {tardios.map((t) => (
                  <li key={t.artDay} className="flex min-h-[44px] items-center justify-between gap-3 py-2">
                    <span className="truncate text-sm text-foreground">{formatArgShortDay(t.artDay)}</span>
                    <span className="flex shrink-0 items-baseline gap-2.5">
                      <span className="text-sm text-foreground tabular-nums">
                        {toArgTime(new Date(t.firstLoginAt))}
                      </span>
                      <span className="w-20 text-right text-xs text-destructive tabular-nums">
                        +{minutesLate(t.firstLoginAt)} min
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </AppleCard>
      </section>

      {/* Grupo silencioso: cuatro lecturas del mismo período, un solo marco. */}
      <section aria-label="Detalle del período" className="space-y-8">
        <div aria-labelledby="perfil-suspensiones">
          <SectionHead
            id="perfil-suspensiones"
            title="Suspensiones"
            note={sanctions.length === 0 ? "Ninguna en el período" : `${sanctions.length} en el período`}
          />
          {sanctions.length === 0 ? (
            <AppleCard>
              <EmptyBlock title="Sin suspensiones" description="No hay sanciones que cubran el período." />
            </AppleCard>
          ) : (
            <AppleCard>
              <div className="flex flex-col gap-4">
                <MatcheadorRangeTrack
                  desde={desde}
                  hasta={today}
                  scope="sanciones"
                  segments={sanctions.map((s) => ({
                    kind: "range",
                    id: s.id,
                    startDate: s.startDate,
                    endDate: s.endDate,
                    label: rangeLabel(s.startDate, s.endDate),
                    duration: spanLabel(s.startDate, s.endDate),
                  }))}
                />
                <ul className="divide-y divide-foreground/5">
                  {sanctions.map((s) => (
                    <li key={s.id} className="flex min-h-[44px] items-center justify-between gap-3 py-2">
                      <span className="flex min-w-0 items-center gap-2">
                        <span aria-hidden className="size-2 shrink-0 rounded-full bg-destructive" />
                        <span className="min-w-0 truncate text-sm font-semibold text-foreground">
                          {s.note ?? TIME_OFF_STATUS_LABEL[s.status]}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-baseline gap-2.5">
                        <span className="text-sm text-muted-foreground tabular-nums">
                          {rangeLabel(s.startDate, s.endDate)}
                        </span>
                        <span className="w-16 text-right text-xs text-muted-foreground tabular-nums">
                          {spanLabel(s.startDate, s.endDate)}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </AppleCard>
          )}
        </div>

        <div aria-labelledby="perfil-apercibimientos">
          <SectionHead
            id="perfil-apercibimientos"
            title="Apercibimientos"
            note={
              reprimands.length === 0
                ? "Sin registros"
                : `${reprimands.length} ${reprimands.length === 1 ? "registro" : "registros"}`
            }
          />
          <AppleCard>
            <div className="flex flex-col gap-5">
              <ReprimandForm kind="pm" personId={personId} personName={person.displayName} />
              <ReprimandList
                mode="pm"
                reprimands={reprimands}
                emptyMessage="Todavía no hay apercibimientos registrados para esta persona."
              />
            </div>
          </AppleCard>
        </div>

        <div aria-labelledby="perfil-calendario">
          <SectionHead
            id="perfil-calendario"
            title="Calendario"
            note={`${timeOff.length + meetings.length} movimientos`}
          />
          <AppleCard>
            {timeOff.length === 0 && meetings.length === 0 ? (
              <EmptyBlock title="Sin movimientos" description="No hay ausencias ni reuniones en el período." />
            ) : (
              <ul className="divide-y divide-foreground/5">
                {timeOff.map((e) => (
                  <li key={e.id} className="flex min-h-[44px] items-center justify-between gap-3 py-2">
                    <span className="min-w-0 truncate text-sm text-foreground">
                      Ausencia · {TIME_OFF_TYPE_LABEL[e.type]}
                    </span>
                    <span className="flex shrink-0 items-baseline gap-2.5">
                      <span className="text-sm text-muted-foreground tabular-nums">
                        {rangeLabel(e.startDate, e.endDate)}
                      </span>
                      <span className="w-16 text-right text-xs text-muted-foreground tabular-nums">
                        {spanLabel(e.startDate, e.endDate)}
                      </span>
                    </span>
                  </li>
                ))}
                {meetings.map((m) => (
                  <li key={m.id} className="flex min-h-[44px] items-center justify-between gap-3 py-2">
                    <span className="min-w-0 truncate text-sm text-foreground">{m.title ?? "Reunión"}</span>
                    <span className="flex shrink-0 items-baseline gap-2.5">
                      <span className="text-sm text-muted-foreground tabular-nums">
                        {formatArgShortDay(m.dateArt)}
                      </span>
                      <span className="w-[7.5rem] text-right text-sm text-muted-foreground tabular-nums">
                        {toArgTime(new Date(m.start))}–{toArgTime(new Date(m.end))}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </AppleCard>
        </div>

        <div aria-labelledby="perfil-vacaciones">
          <SectionHead id="perfil-vacaciones" title="Vacaciones" note={`${vacations.length} solicitudes`} />
          {vacations.length === 0 ? (
            <AppleCard>
              <EmptyBlock title="Sin vacaciones" description="No hay solicitudes en el período." />
            </AppleCard>
          ) : (
            <AppleCard>
              <div className="flex flex-col gap-4">
                <MatcheadorRangeTrack
                  desde={desde}
                  hasta={today}
                  scope="vacaciones"
                  segments={vacations.map((v) => ({
                    kind: "range",
                    id: v.id,
                    startDate: v.startDate,
                    endDate: v.endDate,
                    label: rangeLabel(v.startDate, v.endDate),
                    duration: spanLabel(v.startDate, v.endDate),
                  }))}
                />
                <ul className="divide-y divide-foreground/5">
                  {vacations.map((v) => (
                    <li key={v.id} className="flex min-h-[44px] items-center justify-between gap-3 py-2">
                      <span className="text-sm text-muted-foreground">{VACATION_STATUS_LABEL[v.status]}</span>
                      <span className="flex shrink-0 items-baseline gap-2.5">
                        <span className="text-sm text-foreground tabular-nums">
                          {rangeLabel(v.startDate, v.endDate)}
                        </span>
                        <span className="w-16 text-right text-xs text-muted-foreground tabular-nums">
                          {spanLabel(v.startDate, v.endDate)}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </AppleCard>
          )}
        </div>

        <div aria-labelledby="perfil-extras">
          <SectionHead
            id="perfil-extras"
            title="Accesos"
            note={`${accessTotal} ${accessTotal === 1 ? "ingreso" : "ingresos"}`}
          />
          {accessLogs.length === 0 ? (
            <AppleCard>
              <EmptyBlock title="Sin accesos" description="Todavía no hay ingresos registrados." />
            </AppleCard>
          ) : (
            <AppleCard>
              <ul className="divide-y divide-foreground/5">
                {accessLogs.map((log) => (
                  <li key={log.id} className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 py-2.5">
                    <span className="inline-flex items-center gap-1.5 tabular-nums text-sm text-foreground">
                      <MonitorIcon className="size-3.5 text-muted-foreground" aria-hidden />
                      {formatWhen(log.loggedInAt)}
                    </span>
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
                      <GlobeIcon className="size-3.5 shrink-0" aria-hidden />
                      <span className="truncate">
                        {log.location ? `${log.location} · IP ${log.ip ?? "—"}` : (log.ip ?? "sin IP")}
                      </span>
                    </span>
                    <IpRiskBadge risk={log.ipRisk} isProxy={log.ipIsProxy} />
                    <IpProvidersLine log={log} className="basis-full" />
                  </li>
                ))}
              </ul>

              {/* Un solo corte entre la lista y el pie: salida al historial
                  completo, con la misma forma que /asistencias. */}
              <div className="mt-2 flex flex-col items-center gap-1 border-t border-foreground/5 pt-3">
                <Link
                  href={`/pm/accesos/${personId}`}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg text-sm text-muted-foreground outline-none transition-colors duration-150 ease-out hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
                >
                  Ver el historial completo
                  <ArrowRightIcon className="size-3.5" aria-hidden />
                </Link>
              </div>
            </AppleCard>
          )}
        </div>
      </section>
    </div>
  );
}
