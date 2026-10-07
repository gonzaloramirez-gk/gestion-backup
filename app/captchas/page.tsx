import Link from "next/link";
import { redirect } from "next/navigation";

import { AppleCard } from "@/components/feature/card";
import { PersonAvatar } from "@/components/feature/person-avatar";
import { PageHeader } from "@/components/layout/page-header";
import { requireAuth } from "@/lib/auth-guard";
import { getCaptchaEmailLinksMap } from "@/lib/db/repos/captcha-links";
import { listCaptchaTasksByDate } from "@/lib/db/repos/captcha-tasks";
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members";
import { getUserById } from "@/lib/db/repos/users";
import {
  aggregateCaptchaUserDay,
  captchaNotJoined,
  hourlyCaptchaCompleted,
  joinCaptchaWithRoster,
  rankCaptchaCompleted,
  rankCaptchaFlagged,
} from "@/lib/domain/captcha";
import { toArgDate } from "@/lib/domain/date";
import { CaptchaLinkForm } from "@/components/feature/captchas/captcha-link-form";
import { PmChart, PM_SEMANTIC } from "@/components/feature/pm-dashboard/mono-charts";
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

export default async function CaptchasPage({
  searchParams,
}: {
  searchParams: Promise<{ fecha?: string; celula?: string }>;
}) {
  const userId = await requireAuth();
  const user = await getUserById(userId);
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) redirect("/");

  const params = await searchParams;
  const today = toArgDate(new Date().toISOString());
  const fecha = params.fecha && /^\d{4}-\d{2}-\d{2}$/.test(params.fecha) ? params.fecha : today;

  const [rows, members] = await Promise.all([listCaptchaTasksByDate(fecha), listMembersGlobalWithPerson()]);

  const stats = aggregateCaptchaUserDay(
    rows.map((row) => ({
      id: row.id,
      phone_id: row.phone_id,
      host: row.host,
      provider: row.provider,
      completion_reason: row.completion_reason,
      completed_by: row.completed_by,
      created_at: row.created_at ?? 0,
      claimed_at: row.claimed_at,
      completed_at: row.completed_at,
    })),
  );
  const manualLinks = await getCaptchaEmailLinksMap(stats.map((entry) => entry.email));
  const roster = members.map((member) => ({
    email: member.email,
    personId: member.personId,
    displayName: member.displayName ?? member.name,
    picture: member.picture ?? null,
    celula: member.celula,
  }));
  const { ranked, unmapped } = joinCaptchaWithRoster(stats, roster, manualLinks);
  const linkTargets = roster
    .filter((entry) => entry.personId && entry.displayName)
    .map((entry) => ({ personId: entry.personId!, displayName: entry.displayName!, celula: entry.celula }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName, "es"));
  const celulas = [...new Set(roster.map((entry) => entry.celula).filter((c): c is string => !!c))].sort((a, b) =>
    a.localeCompare(b, "es"),
  );
  const celula = params.celula && celulas.includes(params.celula) ? params.celula : null;

  const completed = rankCaptchaCompleted(ranked, celula);
  const banned = rankCaptchaFlagged(ranked, "banned", celula);
  const timedOut = rankCaptchaFlagged(ranked, "timed_out", celula);
  const activeEmails = new Set(stats.map((entry) => entry.email));
  const missing = captchaNotJoined(roster, activeEmails, celula);
  const totals = {
    taken: stats.reduce((acc, entry) => acc + entry.taken, 0),
    completed: stats.reduce((acc, entry) => acc + entry.completed, 0),
    banned: stats.reduce((acc, entry) => acc + entry.banned, 0),
    timedOut: stats.reduce((acc, entry) => acc + entry.timedOut, 0),
  };
  const scopedRows = celula
    ? rows.filter((row) => ranked.some((entry) => entry.email === row.completed_by && entry.celula === celula))
    : rows;
  const hourly = hourlyCaptchaCompleted(
    scopedRows.map((row) => ({
      id: row.id,
      phone_id: row.phone_id,
      host: row.host,
      provider: row.provider,
      completion_reason: row.completion_reason,
      completed_by: row.completed_by,
      created_at: row.created_at ?? 0,
      claimed_at: row.claimed_at,
      completed_at: row.completed_at,
    })),
  );
  const hourlyHasMovement = hourly.some((bucket) => bucket.completed > 0);
  const avgOf = (values: Array<number | null>): number | null => {
    const valid = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (valid.length === 0) return null;
    return valid.reduce((acc, v) => acc + v, 0) / valid.length;
  };
  const avgWait = avgOf(ranked.map((entry) => entry.avgWaitSeconds));
  const avgResolve = avgOf(ranked.map((entry) => entry.avgResolveSeconds));
  const hostTop = (() => {
    const counts = new Map<string, number>();
    for (const row of scopedRows) counts.set(row.host ?? "—", (counts.get(row.host ?? "—") ?? 0) + 1);
    return [...counts.entries()]
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 5);
  })();

  const href = (nextCelula: string | null) => {
    const query = new URLSearchParams({ fecha });
    if (nextCelula) query.set("celula", nextCelula);
    return `/captchas?${query.toString()}`;
  };

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader eyebrow="Seguimiento" title="Captcha" />
      <AppleCard>
        <form method="get" action="/captchas" className="flex flex-wrap items-end gap-3">
          <label className="space-y-1.5 text-xs text-muted-foreground">
            Fecha
            <input type="date" name="fecha" defaultValue={fecha} className="block w-40 rounded-md border px-2 py-1.5" />
          </label>
          {celula ? <input type="hidden" name="celula" value={celula} /> : null}
          <button type="submit" className="rounded-full bg-foreground px-3.5 py-2 text-sm font-medium text-background">
            Actualizar
          </button>
          <p className="ml-auto text-xs text-muted-foreground tabular-nums">
            {rows.length} tareas · {stats.length} usuarios · Sin célula: {unmapped.length}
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
          Día {fecha} · tick hasta {new Date().toLocaleTimeString("es-AR")} · {celula ?? "todas las células"}
        </p>
      </AppleCard>

      <AppleCard>
        <h2 className="text-[15px] font-semibold">Completed por hora ART{celula ? ` · ${celula}` : ""}</h2>
        {!hourlyHasMovement ? (
          <p className="mt-2 text-sm text-muted-foreground">Sin movimiento este día.</p>
        ) : (
          <MonoRoundedAreaChart
            data={hourly.map((bucket) => ({ hora: bucket.label, completed: bucket.completed }))}
            xKey="hora"
            series={[{ key: "completed", label: "Completed" }]}
            colors={[PM_SEMANTIC.onTime]}
            height={220}
          />
        )}
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-xl bg-foreground/5 p-3">
            <p className="text-xs text-muted-foreground">Espera media</p>
            <p className="text-lg font-semibold tabular-nums">{avgWait === null ? "—" : `${Math.round(avgWait)}s`}</p>
          </div>
          <div className="rounded-xl bg-foreground/5 p-3">
            <p className="text-xs text-muted-foreground">Resolución media</p>
            <p className="text-lg font-semibold tabular-nums">
              {avgResolve === null ? "—" : `${Math.round(avgResolve)}s`}
            </p>
          </div>
          <div className="col-span-2 rounded-xl bg-foreground/5 p-3">
            <p className="text-xs text-muted-foreground">Top host</p>
            <p className="truncate text-sm font-medium">
              {hostTop.length === 0 ? "—" : hostTop.map((h) => `${h.name} (${h.value})`).join(" · ")}
            </p>
          </div>
        </div>
      </AppleCard>

      <div className="grid gap-6 md:grid-cols-2">
        <AppleCard>
          <h2 className="text-[15px] font-semibold">Funnel del día</h2>
          <PmChart
            spec={{
              kind: "donut",
              data: [
                { name: "Completed", value: totals.completed },
                { name: "Banned", value: totals.banned },
                { name: "Timed out", value: totals.timedOut },
              ],
              colors: [PM_SEMANTIC.onTime, PM_SEMANTIC.late, PM_SEMANTIC.justified],
            }}
            height={220}
          />
        </AppleCard>
        <AppleCard>
          <h2 className="text-[15px] font-semibold">Top Completed</h2>
          <PmChart
            spec={{
              kind: "bar",
              layout: "horizontal",
              data: completed.slice(0, 8).map((row) => ({ label: row.displayName, value: row.completed })),
              colors: [PM_SEMANTIC.onTime],
            }}
            height={220}
          />
        </AppleCard>
      </div>

      <AppleCard>
        <h2 className="text-[15px] font-semibold">Ranking Completed{celula ? ` · ${celula}` : ""}</h2>
        {completed.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Sin movimiento este día.</p>
        ) : (
          <ul className="mt-2 divide-y divide-foreground/10">
            {completed.slice(0, 30).map((row, index) => (
              <li key={row.email} className="flex items-center gap-3 py-2">
                <span className="w-6 shrink-0 text-sm text-muted-foreground tabular-nums">{index + 1}</span>
                <PersonAvatar name={row.displayName} picture={row.picture} className="size-8" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{row.displayName}</span>
                  <span className="block text-xs text-muted-foreground">
                    primera {artHourMinute(row.firstSeenIso)}
                    {row.celula ? ` · ${row.celula}` : ""}
                  </span>
                </span>
                <span className="text-sm font-semibold tabular-nums">{row.completed}</span>
              </li>
            ))}
          </ul>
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
                <li key={row.email} className="flex items-center gap-3 py-2">
                  <PersonAvatar name={row.displayName} picture={row.picture} className="size-7" />
                  <span className="min-w-0 flex-1 truncate text-sm">{row.displayName}</span>
                  <span className="text-sm font-semibold tabular-nums">{row.banned}</span>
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
                <li key={row.email} className="flex items-center gap-3 py-2">
                  <PersonAvatar name={row.displayName} picture={row.picture} className="size-7" />
                  <span className="min-w-0 flex-1 truncate text-sm">{row.displayName}</span>
                  <span className="text-sm font-semibold tabular-nums">{row.timedOut}</span>
                </li>
              ))}
            </ul>
          )}
        </AppleCard>
      </div>

      <AppleCard>
        <h2 className="text-[15px] font-semibold">No ingresaron hoy{celula ? ` · ${celula}` : ""}</h2>
        <p className="text-xs text-muted-foreground">
          Roster sin ninguna tarea hasta el tick ({missing.length}).
        </p>
        {missing.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Entraron todos.</p>
        ) : (
          <ul className="mt-2 grid grid-cols-1 gap-1 sm:grid-cols-2">
            {missing.slice(0, 60).map((entry) => (
              <li key={`${entry.celula}-${entry.displayName}`} className="flex items-center gap-3 rounded-xl px-2 py-1.5">
                <PersonAvatar name={entry.displayName ?? "?"} picture={entry.picture} className="size-7" />
                <span className="min-w-0 flex-1 truncate text-sm">{entry.displayName}</span>
                {entry.celula && !celula ? (
                  <span className="shrink-0 text-[11px] text-muted-foreground">{entry.celula}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {unmapped.length > 0 ? (
          <div className="mt-4 space-y-3 border-t border-foreground/10 pt-3">
            <h3 className="text-sm font-semibold">Sin célula: {unmapped.length} para vincular</h3>
            {unmapped.slice(0, 20).map((entry) => (
              <div key={entry.email} className="space-y-1 rounded-xl bg-foreground/5 p-3">
                <p className="truncate text-sm font-medium">{entry.email}</p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  tomadas {entry.taken} · completed {entry.completed} · primera {artHourMinute(entry.firstSeenIso)}
                </p>
                <CaptchaLinkForm email={entry.email} targets={linkTargets} />
              </div>
            ))}
          </div>
        ) : null}
      </AppleCard>
    </div>
  );
}
