import Link from "next/link";
import { redirect } from "next/navigation";

import { AppleCard } from "@/components/feature/card";
import { PersonAvatar } from "@/components/feature/person-avatar";
import { PageHeader } from "@/components/layout/page-header";
import { Badge } from "@/components/ui/badge";
import { requireAuth } from "@/lib/auth-guard";
import { getCaptchaEmailLinksMap } from "@/lib/db/repos/captcha-links-switch";
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch";
import { listOfficialOnDate } from "@/lib/db/repos/peopleforce-switch";
import { listTimeOffCovering } from "@/lib/db/repos/timeoff-switch";
import { getUserById, listGuardiasPreloadedUsers } from "@/lib/db/repos/users-switch";
import { ensurePeopleForceCached } from "@/lib/services/peopleforce";
import { readCaptchaRangeSummaries } from "@/lib/services/captcha-rollup";
import { TIME_OFF_TYPE_LABEL } from "@/lib/domain/timeoff";
import {
  captchaNotJoined,
  captchaSupervisorSets,
  halfHourBucketsToHourly,
  joinCaptchaWithRoster,
  rankCaptchaCompletedPlusBanned,
  rankCaptchaFlagged,
  splitCaptchaSupervisors,
} from "@/lib/domain/captcha";
import { toArgDate } from "@/lib/domain/date";
import { CaptchaBotTab } from "@/components/feature/captchas/captcha-bot-tab";
import { CaptchaLinkForm } from "@/components/feature/captchas/captcha-link-form";
import { CaptchaUserDialog } from "@/components/feature/captchas/captcha-user-dialog";
import { PM_SEMANTIC } from "@/components/feature/pm-dashboard/mono-charts";
import { MonoRoundedAreaChart } from "@/components/ui/mono-rounded-area";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function artHourMinute(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("es-AR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(date);
  return `${parts} ART`;
}

/** Pills Dashboard | Bot de /captchas (links, estado por URL). */
function CaptchaTabs({
  active,
  desde,
  hasta,
  celula,
}: {
  active: "dashboard" | "bot";
  desde: string;
  hasta: string;
  celula: string | null;
}) {
  const dashboardQuery = new URLSearchParams({ desde, hasta });
  if (celula) dashboardQuery.set("celula", celula);
  const base = "rounded-full px-3 py-1 text-sm";
  const on = "bg-foreground font-medium text-background";
  const off = "bg-foreground/5 text-muted-foreground";
  return (
    <div className="flex flex-wrap gap-1.5">
      <Link
        href={`/captchas?${dashboardQuery.toString()}`}
        aria-current={active === "dashboard" ? "page" : undefined}
        className={`${base} ${active === "dashboard" ? on : off}`}
      >
        Dashboard
      </Link>
      <Link
        href="/captchas?tab=bot"
        aria-current={active === "bot" ? "page" : undefined}
        className={`${base} ${active === "bot" ? on : off}`}
      >
        Bot
      </Link>
    </div>
  );
}

export default async function CaptchasPage({
  searchParams,
}: {
  searchParams: Promise<{ fecha?: string; desde?: string; hasta?: string; celula?: string; tab?: string; rcPage?: string }>;
}) {
  const userId = await requireAuth();
  const user = await getUserById(userId);
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) redirect("/");
  // El vínculo manual email→persona es supervisor-only en el server. El PM
  // puede ver la lista, pero no el formulario que terminaría en "No autorizado".
  const canLinkCaptcha = user.role === "supervisor";

  const params = await searchParams;
  const today = toArgDate(new Date().toISOString());

  if (params.tab === "bot") {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader eyebrow="Seguimiento" title="Captcha" />
        <CaptchaTabs active="bot" desde={today} hasta={today} celula={null} />
        <CaptchaBotTab />
      </div>
    );
  }

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const legacyFecha = params.fecha && DATE_RE.test(params.fecha) ? params.fecha : null;
  const rawDesde = (params.desde && DATE_RE.test(params.desde) ? params.desde : null) ?? legacyFecha;
  const rawHasta = (params.hasta && DATE_RE.test(params.hasta) ? params.hasta : null) ?? legacyFecha;
  let desde = rawDesde ?? rawHasta ?? today;
  let hasta = rawHasta ?? rawDesde ?? today;
  if (desde > hasta) [desde, hasta] = [hasta, desde];
  const isRange = desde !== hasta;
  // Compat: diálogos por día y chequeo de licencias usan el fin del rango.
  const fecha = hasta;

  const [summaries, members, preloadedSupervisors, manualLeaves] = await Promise.all([
    readCaptchaRangeSummaries(desde, hasta),
    listMembersGlobalWithPerson(),
    listGuardiasPreloadedUsers(),
    listTimeOffCovering(fecha),
  ]);

  // Mismo shape que antes (CaptchaUserDayStats + histogramas): la página no
  // distingue si el día salió de crudo o del roll-up.
  const stats = summaries;
  const manualLinks = await getCaptchaEmailLinksMap(stats.map((entry) => entry.email));
  const roster = members.map((member) => ({
    email: member.email,
    personId: member.personId,
    displayName: member.displayName ?? member.name,
    picture: member.picture ?? null,
    celula: member.celula,
  }));
  const { ranked, unmapped } = joinCaptchaWithRoster(stats, roster, manualLinks);
  const { personIds: supervisorPersonIds, emails: supervisorEmails } = captchaSupervisorSets(preloadedSupervisors);
  const split = splitCaptchaSupervisors(ranked, unmapped, supervisorPersonIds, supervisorEmails);
  const effectiveRanked = split.workers;
  const supervisorRanked = split.supervisors;
  const unmappedRest = split.unmappedRest;
  const linkTargets = roster
    .filter((entry) => entry.personId && entry.displayName)
    .map((entry) => ({ personId: entry.personId!, displayName: entry.displayName!, celula: entry.celula }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName, "es"));
  const celulas = [...new Set(roster.map((entry) => entry.celula).filter((c): c is string => !!c))].sort((a, b) =>
    a.localeCompare(b, "es"),
  );
  const celula = params.celula && celulas.includes(params.celula) ? params.celula : null;

  const completed = rankCaptchaCompletedPlusBanned(effectiveRanked, celula);
  const RC_PAGE_SIZE = 30;
  const rcTotalPages = Math.max(1, Math.ceil(completed.length / RC_PAGE_SIZE));
  const rcParsed = Number.parseInt(params.rcPage ?? "1", 10);
  const rcPage = Number.isFinite(rcParsed) && rcParsed >= 1 ? Math.min(rcParsed, rcTotalPages) : 1;
  const rcStart = (rcPage - 1) * RC_PAGE_SIZE;
  const rcVisible = completed.slice(rcStart, rcStart + RC_PAGE_SIZE);
  const banned = rankCaptchaFlagged(effectiveRanked, "banned", celula);
  const timedOut = rankCaptchaFlagged(effectiveRanked, "timed_out", celula);
  const activeEmails = new Set(stats.map((entry) => entry.email));
  // Licencias (2026-11-23): quien tiene ausencia cargada NO desaparece de la
  // lista — se queda con un badge para que se lea "está de licencia" y no
  // "no hizo ninguna". Fuentes: manual/vacaciones (time_off) + PeopleForce
  // oficial. Lazy ensure cierra la carrera de la mañana.
  await ensurePeopleForceCached();
  const missingBase = captchaNotJoined(roster, activeEmails, celula);
  const missingPersonIds = missingBase.map((entry) => entry.personId).filter((id): id is string => !!id);
  const officialLeaves = missingPersonIds.length > 0 ? await listOfficialOnDate(missingPersonIds, fecha) : [];
  // memberId → personId: una persona puede tener varias filas de member (una
  // por célula/tenant) y la ausencia cuelga de UNA cualquiera de ellas.
  const personByMemberId = new Map<string, string>();
  for (const member of members) {
    if (member.personId) personByMemberId.set(member.id, member.personId);
  }
  const leaveLabelByPerson = new Map<string, string>();
  for (const leave of manualLeaves) {
    const personId = personByMemberId.get(leave.memberId);
    if (!personId || leaveLabelByPerson.has(personId)) continue;
    leaveLabelByPerson.set(personId, TIME_OFF_TYPE_LABEL[leave.type]);
  }
  // PeopleForce pisa el manual: es la licencia oficial.
  for (const leave of officialLeaves) {
    leaveLabelByPerson.set(leave.personId, leave.leaveType?.trim() || "Licencia");
  }
  const missing = missingBase.map((entry) => ({
    ...entry,
    leaveLabel: entry.personId ? leaveLabelByPerson.get(entry.personId) ?? null : null,
  }));
  const totals = {
    taken: stats.reduce((acc, entry) => acc + entry.taken, 0),
    completed: stats.reduce((acc, entry) => acc + entry.completed, 0),
    banned: stats.reduce((acc, entry) => acc + entry.banned, 0),
    timedOut: stats.reduce((acc, entry) => acc + entry.timedOut, 0),
  };
  // El chart de la página cuenta SOLO `classify === "completed"`, por hora ART.
  // Suma los 48 bloques por email en scope y los colapsa a 24 horas.
  const scopedEmails = celula
    ? new Set(ranked.filter((entry) => entry.celula === celula).map((entry) => entry.email))
    : null;
  const halfHour = new Array<number>(48).fill(0);
  for (const entry of summaries) {
    if (scopedEmails && !scopedEmails.has(entry.email)) continue;
    for (let i = 0; i < 48; i += 1) halfHour[i] = (halfHour[i] ?? 0) + (entry.halfHourCompleted[i] ?? 0);
  }
  const hourly = halfHourBucketsToHourly(halfHour);
  const hourlyHasMovement = hourly.some((bucket) => bucket.completed > 0);

  const href = (nextCelula: string | null) => {
    const query = isRange ? new URLSearchParams({ desde, hasta }) : new URLSearchParams({ fecha: desde });
    if (nextCelula) query.set("celula", nextCelula);
    return `/captchas?${query.toString()}`;
  };

  const rcHref = (nextPage: number) => {
    const query = isRange ? new URLSearchParams({ desde, hasta }) : new URLSearchParams({ fecha: desde });
    if (celula) query.set("celula", celula);
    if (nextPage > 1) query.set("rcPage", String(nextPage));
    return `/captchas?${query.toString()}`;
  };

  const rangeLabel = isRange ? `Rango ${desde} → ${hasta}` : `Día ${desde}`;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader eyebrow="Seguimiento" title="Captcha" />
      <CaptchaTabs active="dashboard" desde={desde} hasta={hasta} celula={celula} />
      <AppleCard>
        <form method="get" action="/captchas" className="flex flex-wrap items-end gap-3">
          <label className="space-y-1.5 text-xs text-muted-foreground">
            Desde
            <input type="date" name="desde" defaultValue={desde} className="block w-40 rounded-md border px-2 py-1.5" />
          </label>
          <label className="space-y-1.5 text-xs text-muted-foreground">
            Hasta
            <input type="date" name="hasta" defaultValue={hasta} className="block w-40 rounded-md border px-2 py-1.5" />
          </label>
          {celula ? <input type="hidden" name="celula" value={celula} /> : null}
          <button type="submit" className="rounded-full bg-foreground px-3.5 py-2 text-sm font-medium text-background">
            Actualizar
          </button>
          <p className="ml-auto text-xs text-muted-foreground tabular-nums">
            {totals.taken} tareas · {stats.length} usuarios · Sin célula: {unmappedRest.length}
          </p>
        </form>
        <div className="mt-3 flex flex-wrap gap-1.5">
          <Link
            href={href(null)}
            aria-current={!celula ? "page" : undefined}
            className={`rounded-full px-3 py-1 text-sm ${!celula ? "bg-foreground font-medium text-background" : "bg-foreground/5 text-muted-foreground"}`}
          >
            Todas
          </Link>
          {celulas.map((entry) => (
            <Link
              key={entry}
              href={href(entry)}
              aria-current={entry === celula ? "page" : undefined}
              className={`rounded-full px-3 py-1 text-sm ${entry === celula ? "bg-foreground font-medium text-background" : "bg-foreground/5 text-muted-foreground"}`}
            >
              {entry}
            </Link>
          ))}
        </div>
      </AppleCard>

      <AppleCard>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            { label: "Tomadas", value: totals.taken },
            { label: "Completed", value: totals.completed },
            { label: "Banned phone", value: totals.banned },
            { label: "Timed out", value: totals.timedOut },
          ].map((kpi) => (
            <div key={kpi.label} className="rounded-xl bg-foreground/5 p-3">
              <p className="text-xs text-muted-foreground">{kpi.label}</p>
              <p className="text-2xl font-semibold tabular-nums">{kpi.value}</p>
            </div>
          ))}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          {rangeLabel} · tick hasta {new Date().toLocaleTimeString("es-AR")} · {celula ?? "todas las células"}
        </p>
      </AppleCard>

      <AppleCard>
        <h2 className="text-[15px] font-semibold">Ranking Completed + Banned{celula ? ` · ${celula}` : ""}</h2>
        {completed.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">{isRange ? "Sin movimiento en el rango." : "Sin movimiento este día."}</p>
        ) : (
          <>
            <ul className="mt-2 divide-y divide-foreground/10">
              {rcVisible.map((row, index) => (
                <li key={row.email}>
                  <CaptchaUserDialog email={row.email} displayName={row.displayName} fecha={fecha} desde={desde} hasta={hasta}>
                    <span className="w-6 shrink-0 text-sm text-muted-foreground tabular-nums">{rcStart + index + 1}</span>
                    <PersonAvatar name={row.displayName} picture={row.picture} className="size-8" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{row.displayName}</span>
                      <span className="block text-xs text-muted-foreground">
                        {row.completed} completed · {row.banned} banned · Hora de inicio {artHourMinute(row.firstSeenIso)}
                        {row.celula ? ` · ${row.celula}` : ""}
                      </span>
                    </span>
                    <span className="text-sm font-semibold tabular-nums">{row.completed + row.banned}</span>
                </CaptchaUserDialog>
              </li>
            ))}
            </ul>
            {rcTotalPages > 1 ? (
              <div className="mt-3 flex items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground tabular-nums">
                  Página {rcPage} de {rcTotalPages} · {completed.length} total
                </p>
                <div className="flex gap-1.5">
                  {rcPage > 1 ? (
                    <Link href={rcHref(rcPage - 1)} className="rounded-full bg-foreground/5 px-3 py-1 text-sm text-muted-foreground">
                      Anterior
                    </Link>
                  ) : null}
                  {rcPage < rcTotalPages ? (
                    <Link href={rcHref(rcPage + 1)} className="rounded-full bg-foreground px-3 py-1 text-sm font-medium text-background">
                      Siguiente
                    </Link>
                  ) : null}
                </div>
              </div>
            ) : null}
          </>
        )}
      </AppleCard>

      <div className="grid gap-6 md:grid-cols-2">
        <AppleCard>
          <h2 className="text-[15px] font-semibold">Banned phone</h2>
          {banned.length === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">Sin baneados.</p>
          ) : (
            <ul className="mt-2 divide-y divide-foreground/10">
              {banned.slice(0, 20).map((row) => (
                <li key={row.email}>
                  <CaptchaUserDialog email={row.email} displayName={row.displayName} fecha={fecha} desde={desde} hasta={hasta}>
                        <PersonAvatar name={row.displayName} picture={row.picture} className="size-7" />
                      <span className="min-w-0 flex-1 truncate text-sm">{row.displayName}</span>
                      <span className="text-sm font-semibold tabular-nums">{row.banned}</span>
                    </CaptchaUserDialog>
                </li>
              ))}
            </ul>
          )}
        </AppleCard>
        <AppleCard>
          <h2 className="text-[15px] font-semibold">Timed out</h2>
          {timedOut.length === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">Sin timed out.</p>
          ) : (
            <ul className="mt-2 divide-y divide-foreground/10">
              {timedOut.slice(0, 20).map((row) => (
                <li key={row.email}>
                  <CaptchaUserDialog email={row.email} displayName={row.displayName} fecha={fecha} desde={desde} hasta={hasta}>
                        <PersonAvatar name={row.displayName} picture={row.picture} className="size-7" />
                      <span className="min-w-0 flex-1 truncate text-sm">{row.displayName}</span>
                      <span className="text-sm font-semibold tabular-nums">{row.timedOut}</span>
                    </CaptchaUserDialog>
                </li>
              ))}
            </ul>
          )}
        </AppleCard>
      </div>

      <AppleCard>
        <h2 className="text-[15px] font-semibold">
          Sin marcar como completed o banned al menos 1 ({missing.length}){celula ? ` · ${celula}` : ""}
        </h2>
        {missing.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Entraron todos.</p>
        ) : (
          <ul className="mt-2 grid grid-cols-1 gap-1 sm:grid-cols-2">
            {missing.slice(0, 60).map((entry) => (
              <li key={`${entry.celula}-${entry.displayName}`} className="flex items-center gap-3 rounded-xl px-2 py-1.5">
                <PersonAvatar name={entry.displayName ?? "?"} picture={entry.picture} className="size-7" />
                <span className="min-w-0 flex-1 truncate text-sm">{entry.displayName}</span>
                {entry.leaveLabel ? (
                  <Badge
                    variant="outline"
                    className="shrink-0 border-transparent bg-timeoff-license/10 text-timeoff-license"
                    title="Tiene una licencia cargada para la fecha"
                  >
                    {entry.leaveLabel}
                  </Badge>
                ) : null}
                {entry.celula && !celula ? (
                  <span className="shrink-0 text-[11px] text-muted-foreground">{entry.celula}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {unmappedRest.length > 0 ? (
          <div className="mt-4 space-y-3 border-t border-foreground/10 pt-3">
            <h3 className="text-sm font-semibold">
              {canLinkCaptcha
                ? `Sin célula: ${unmappedRest.length} para vincular`
                : `Sin célula: ${unmappedRest.length}`}
            </h3>
            {unmappedRest.slice(0, 20).map((entry) => (
              <div key={entry.email} className="space-y-1 rounded-xl bg-foreground/5 p-3">
                <p className="truncate text-sm font-medium">{entry.email}</p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  tomadas {entry.taken} · completed {entry.completed} · primera {artHourMinute(entry.firstSeenIso)}
                </p>
                {canLinkCaptcha ? (
                  <CaptchaLinkForm email={entry.email} targets={linkTargets} />
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Solo un supervisor puede vincular este email.
                  </p>
                )}
              </div>
            ))}
          </div>
        ) : null}
      </AppleCard>

      <AppleCard>
        <h2 className="text-[15px] font-semibold">Ranking supervisores</h2>
        <p className="text-xs text-muted-foreground">Completed + banned de supervisores, fuera de los rankings de célula.</p>
        {supervisorRanked.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Sin movimiento de supervisores.</p>
        ) : (
          <ul className="mt-2 divide-y divide-foreground/10">
            {supervisorRanked.slice(0, 30).map((row, index) => (
              <li key={row.email}>
                <CaptchaUserDialog email={row.email} displayName={row.displayName} fecha={fecha} desde={desde} hasta={hasta}>
                    <span className="w-6 shrink-0 text-sm text-muted-foreground tabular-nums">{index + 1}</span>
                    <PersonAvatar name={row.displayName} picture={row.picture} className="size-8" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{row.displayName}</span>
                      <span className="block text-xs text-muted-foreground">
                        {row.completed} completed · {row.banned} banned · Hora de inicio {artHourMinute(row.firstSeenIso)}
                        {row.celula ? ` · ${row.celula}` : ""}
                      </span>
                    </span>
                    <span className="text-sm font-semibold tabular-nums">{row.completed + row.banned}</span>
                </CaptchaUserDialog>
              </li>
            ))}
          </ul>
        )}
      </AppleCard>

      <AppleCard>
        <h2 className="text-[15px] font-semibold">Completed por hora ART{celula ? ` · ${celula}` : ""}</h2>
        {!hourlyHasMovement ? (
          <p className="mt-2 text-sm text-muted-foreground">{isRange ? "Sin movimiento en el rango." : "Sin movimiento este día."}</p>
        ) : (
          <MonoRoundedAreaChart
            data={hourly.map((bucket) => ({ hora: bucket.label, completed: bucket.completed }))}
            xKey="hora"
            series={[{ key: "completed", label: "Completed" }]}
            colors={[PM_SEMANTIC.onTime]}
            height={220}
          />
        )}
      </AppleCard>
    </div>
  );
}
