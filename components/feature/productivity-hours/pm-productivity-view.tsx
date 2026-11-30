"use client";

/**
 * PM view for "Horas de productividad" (S12/S13).
 *
 * The hero is the WHEN grid: one row per enabled person, one column per day, and
 * every declared interval drawn on a 24 h track. That answers the real question
 * ("who was in the mode, which day, from when to when") without a single derived
 * KPI hiding it. Charts below only add context; the allowlist management stays
 * at the bottom, because administering is not the reason to open this page.
 */
import { useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { MonoRoundedBarChart } from "@/components/ui/mono-rounded-bar";
import { MonoRoundedLineChart } from "@/components/ui/mono-rounded-line";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  addProductivityMemberPmAction,
  revokeProductivityMemberPmAction,
} from "@/lib/actions/productivity-hours-pm";
import type {
  PmProductivityDashboard,
  PmProductivityPerson,
} from "@/lib/services/productivity-hours-dashboard";
import { toArgTime } from "@/lib/domain/date";

const PRODUCTIVITY = "#8b5cf6" // violet-500: color propio de la feature;

function formatMinutes(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString("es-AR", {
    day: "2-digit",
    month: "2-digit",
    timeZone: "America/Argentina/Buenos_Aires",
  });
}

export function PmProductivityView({
  data,
  readOnly = false,
}: {
  data: PmProductivityDashboard;
  /** Supervisor: misma vista, sin alta/baja de la lista (la gestiona el PM). */
  readOnly?: boolean;
}) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [pending, startTransition] = useTransition();
  const t = data.totals;
  const activePeople = data.people.filter((person) => person.active);

  function add() {
    const value = email.trim();
    if (!value) return;
    startTransition(async () => {
      const result = await addProductivityMemberPmAction(value);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setEmail("");
      toast.success(`${value} habilitado`);
      router.refresh();
    });
  }

  function revoke(input: { id: string; email: string }) {
    if (!window.confirm(`¿Dar de baja a ${input.email}? Se cierra su intervalo abierto y se conserva el historial.`)) {
      return;
    }
    startTransition(async () => {
      const result = await revokeProductivityMemberPmAction({ id: input.id });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(`${input.email} dado de baja`);
      router.refresh();
    });
  }

  return (
    <div className="space-y-5">
      {/* Live state — the first thing a PM wants to know. */}
      <section className="relative overflow-hidden rounded-2xl border border-primary/25 bg-card p-5">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 opacity-70"
          style={{
            background:
              "radial-gradient(28rem 18rem at 0% 0%, color-mix(in oklab, #8b5cf6 16%, transparent), transparent 70%)",
          }}
        />
        <div className="relative flex flex-wrap items-end justify-between gap-6">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">Ahora</p>
            <div className="mt-1 flex items-center gap-3">
              <span className="relative flex size-3">
                {t.activeNow > 0 ? (
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-violet-500/60" />
                ) : null}
                <span
                  className={
                    t.activeNow > 0 ? "relative inline-flex size-3 rounded-full bg-violet-500" : "relative inline-flex size-3 rounded-full bg-muted-foreground/40"
                  }
                />
              </span>
              <p className="text-3xl font-semibold leading-none text-foreground">
                {t.activeNow === 0 ? "Nadie en modo" : `${t.activeNow} ${t.activeNow === 1 ? "persona" : "personas"} en modo`}
              </p>
            </div>
            {activePeople.length > 0 ? (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {activePeople.map((person) => (
                  <span
                    key={person.id}
                    className="rounded-full bg-violet-500/10 px-2.5 py-1 text-xs font-medium text-violet-600 dark:text-violet-300"
                  >
                    {person.name}
                    {person.celula ? ` · C${person.celula}` : ""}
                  </span>
                ))}
              </div>
            ) : (
              <p className="mt-2 text-sm text-muted-foreground">
                {t.enabled} habilitados. Todavía nadie encendió el modo en este rango.
              </p>
            )}
          </div>
          <div className="flex gap-6">
            <Stat label="Hoy" value={formatMinutes(t.todaySeconds)} />
            <Stat label="En el rango" value={formatMinutes(t.declaredSeconds)} />
            <Stat label="Adopción" value={`${t.adoptionPct}%`} hint={`${t.adopters}/${t.enabled}`} />
          </div>
        </div>
      </section>

      {/* The hero: WHEN. Each cell is a full ART day; blocks are real intervals. */}
      <section className="rounded-2xl border border-border/70 bg-card p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Cuándo trabajan</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Cada celda es un día completo (00–24 h). Los bloques son los tramos declarados; pasá el mouse para ver el horario exacto.
            </p>
          </div>
          <p className="text-xs text-muted-foreground">
            {data.desde} → {data.hasta}
          </p>
        </div>

        {data.people.length === 0 ? (
          <p className="mt-6 text-sm text-muted-foreground">Todavía no hay nadie habilitado.</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <div
              className="min-w-[640px]"
              style={{
                display: "grid",
                gridTemplateColumns: `minmax(170px, 210px) repeat(${data.days.length}, minmax(56px, 1fr))`,
              }}
            >
              <div />
              {data.days.map((day) => (
                <div
                  key={day.date}
                  className={
                    day.isToday
                      ? "border-b border-violet-500/40 px-1 pb-1.5 text-center"
                      : "border-b border-border/50 px-1 pb-1.5 text-center"
                  }
                >
                  <p className={day.isWeekend ? "text-[10px] uppercase text-muted-foreground/60" : "text-[10px] uppercase text-muted-foreground"}>
                    {day.weekday}
                  </p>
                  <p className={day.isToday ? "text-sm font-semibold text-violet-400" : "text-sm font-medium text-foreground"}>
                    {day.label}
                  </p>
                </div>
              ))}

              {data.people.map((person) => (
                <PersonRow key={person.id} person={person} days={data.days} />
              ))}
            </div>
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-4 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-1.5 w-5 rounded-full bg-violet-500" /> tramo declarado
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-1.5 animate-pulse rounded-full bg-violet-500" /> abierto ahora
          </span>
          <span>Celda vacía = no usó el modo ese día.</span>
        </div>
      </section>

      <div className="grid gap-3 lg:grid-cols-2">
        <Card title="Minutos declarados por día" hint="Suma de todos los tramos del día.">
          <MonoRoundedLineChart data={data.perDay} colors={[PRODUCTIVITY]} height={190} />
        </Card>
        <Card title="Hora de inicio" hint="Cuándo encienden el modo (bloques de 2 h).">
          <MonoRoundedBarChart data={data.startHours} colors={[PRODUCTIVITY]} seriesName="Activaciones" height={190} />
        </Card>
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <Card title="Minutos por célula" hint="Comparación del tiempo declarado en el rango.">
          <MonoRoundedBarChart
            data={data.perCelula}
            colors={[PRODUCTIVITY]}
            seriesName="Minutos"
            layout="horizontal"
            height={190}
          />
        </Card>

        <Card title="Últimas activaciones" hint="Los últimos tramos, más nuevos primero.">
          {data.recent.length === 0 ? (
            <p className="text-sm text-muted-foreground">Sin activaciones en el rango.</p>
          ) : (
            <ul className="divide-y divide-border/60">
              {data.recent.map((event) => (
                <li key={event.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                  <span className="min-w-0 truncate font-medium text-foreground">
                    {event.name}
                    {event.celula ? <span className="ml-2 text-xs font-normal text-muted-foreground">C{event.celula}</span> : null}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {shortDate(event.startedAt)} · {toArgTime(new Date(event.startedAt))}
                    {event.endedAt ? ` → ${toArgTime(new Date(event.endedAt))}` : " → abierto"}
                    {" · "}
                    {formatMinutes(event.seconds)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <section className="rounded-xl border border-border/70 bg-card p-4">
        <h3 className="text-sm font-semibold text-foreground">Lista de habilitados</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {readOnly
            ? "Personas habilitadas por el PM en tu célula. La gestión de la lista la hace el PM."
            : "Solo estas personas ven el switch en mis tareas. Dar de baja cierra su intervalo abierto y conserva el historial."}
        </p>
        {readOnly ? null : (
          <form
            className="mt-3 flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              add();
            }}
          >
            <Input
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="gonzalo.ramirez@grupokelsoft.com"
              aria-label="Email corporativo a habilitar"
              className="w-full sm:max-w-sm"
            />
            <Button type="submit" size="sm" disabled={pending || email.trim() === ""}>
              Habilitar
            </Button>
          </form>
        )}

        {data.people.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">Todavía no hay nadie habilitado.</p>
        ) : (
          <ul className="mt-4 divide-y divide-border/60">
            {data.people.map((person) => (
              <li key={person.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {person.name}
                    {person.celula ? <span className="ml-2 text-xs font-normal text-muted-foreground">Célula {person.celula}</span> : null}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">{person.email}</p>
                </div>
                <div className="flex items-center gap-4">
                  <span className="text-xs text-muted-foreground">
                    {person.activations} act. · {formatMinutes(person.declaredSeconds)}
                  </span>
                  <span
                    className={
                      person.active
                        ? "rounded-full bg-violet-500/10 px-2 py-0.5 text-xs font-medium text-violet-600 dark:text-violet-300"
                        : "text-xs text-muted-foreground"
                    }
                  >
                    {person.active ? "Activo" : "—"}
                  </span>
                  {readOnly ? null : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={pending}
                      onClick={() => revoke({ id: person.id, email: person.email })}
                    >
                      Dar de baja
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function PersonRow({
  person,
  days,
}: {
  person: PmProductivityPerson;
  days: PmProductivityDashboard["days"];
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-border/40 py-2 pr-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground">{person.name}</p>
          <p className="text-[11px] text-muted-foreground">
            {person.celula ? `Célula ${person.celula} · ` : ""}
            {person.activations} act. · {formatMinutes(person.declaredSeconds)}
          </p>
        </div>
        {person.active ? <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-violet-500" /> : null}
      </div>
      {days.map((day) => {
        const cell = person.days.find((entry) => entry.date === day.date);
        const blocks = cell?.blocks ?? [];
        return (
          <div
            key={`${person.id}-${day.date}`}
            className={
              day.isToday
                ? "border-b border-border/40 bg-violet-500/[0.04] px-1 py-2"
                : "border-b border-border/40 px-1 py-2"
            }
          >
            <div className="relative h-2 w-full overflow-hidden rounded-full bg-foreground/[0.06]">
              {blocks.map((block) => (
                <span
                  key={block.id}
                  title={`${block.label} · ${formatMinutes(block.seconds)}`}
                  className={
                    block.open
                      ? "absolute inset-y-0 rounded-full bg-violet-500 shadow-[0_0_8px_0_#8b5cf6]"
                      : "absolute inset-y-0 rounded-full bg-violet-500/80"
                  }
                  style={{ left: `${block.leftPct}%`, width: `${block.widthPct}%`, minWidth: 3 }}
                />
              ))}
            </div>
            <p className="mt-1 truncate text-center text-[10px] text-muted-foreground">
              {cell && cell.totalSeconds > 0 ? formatMinutes(cell.totalSeconds) : "—"}
            </p>
          </div>
        );
      })}
    </>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div>
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-lg font-semibold text-foreground">{value}</p>
      {hint ? <p className="text-[11px] text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function Card({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-border/70 bg-card p-4">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>
      <div className="mt-3">{children}</div>
    </section>
  );
}

