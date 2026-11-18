"use client";

/**
 * PM view for "Horas de productividad" (S12/S13).
 *
 * One screen, three jobs: manage the allowlist, see who is using the mode right
 * now, and compare declared time per person and per cell. The charts reuse the
 * exact components from the PM dashboard (`MonoRoundedBarChart`), because a
 * second visual language for the same data would be noise, not info.
 */
import { useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { MonoRoundedBarChart } from "@/components/ui/mono-rounded-bar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  addProductivityMemberPmAction,
  revokeProductivityMemberPmAction,
} from "@/lib/actions/productivity-hours-pm";
import type { PmProductivityDashboard } from "@/lib/services/productivity-hours-dashboard";
import { toArgTime } from "@/lib/domain/date";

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

export function PmProductivityView({ data }: { data: PmProductivityDashboard }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [pending, startTransition] = useTransition();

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

  const t = data.totals;

  return (
    <div className="space-y-6">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi label="Habilitados" value={String(t.enabled)} hint={`${t.adopters} usaron el modo en el rango`} />
        <Kpi label="Activos ahora" value={String(t.activeNow)} hint={t.activeNow === 1 ? "1 persona en modo" : "personas en modo"} highlight={t.activeNow > 0} />
        <Kpi label="Activaciones" value={String(t.activations)} hint={`${data.desde} → ${data.hasta}`} />
        <Kpi label="Tiempo declarado" value={formatMinutes(t.declaredSeconds)} hint={`promedio ${formatMinutes(t.avgSeconds)} por activación`} />
      </div>

      <section className="rounded-xl border border-border/70 bg-card p-4">
        <h3 className="text-sm font-semibold text-foreground">Lista de habilitados</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Solo estas personas ven el switch en mis tareas. Dar de baja cierra su intervalo abierto y conserva el historial.
        </p>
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

        {data.members.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">Todavía no hay nadie habilitado.</p>
        ) : (
          <ul className="mt-4 divide-y divide-border/60">
            {data.members.map((member) => (
              <li key={member.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {member.name}
                    {member.celula ? <span className="ml-2 text-xs font-normal text-muted-foreground">Célula {member.celula}</span> : null}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">{member.email}</p>
                </div>
                <div className="flex items-center gap-4">
                  <span className="text-xs text-muted-foreground">
                    {member.activations} act. · {formatMinutes(member.declaredSeconds)}
                  </span>
                  <span
                    className={
                      member.active
                        ? "rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                        : "text-xs text-muted-foreground"
                    }
                  >
                    {member.active ? "Activo" : "—"}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={pending}
                    onClick={() => revoke({ id: member.id, email: member.email })}
                  >
                    Dar de baja
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="grid gap-3 lg:grid-cols-2">
        <ChartCard title="Activaciones por día" hint="Cuántas veces se encendió el modo en el rango.">
          <MonoRoundedBarChart data={data.perDay} seriesName="Activaciones" height={200} />
        </ChartCard>
        <ChartCard title="Hora de inicio" hint="Distribución por bloques de 2 horas (ART).">
          <MonoRoundedBarChart data={data.startHours} seriesName="Activaciones" height={200} />
        </ChartCard>
      </div>

      <ChartCard title="Minutos declarados por célula" hint="Tiempo total del rango, en minutos.">
        <MonoRoundedBarChart data={data.perCelula} seriesName="Minutos" layout="horizontal" height={220} />
      </ChartCard>

      <section className="rounded-xl border border-border/70 bg-card p-4">
        <h3 className="text-sm font-semibold text-foreground">Últimas activaciones</h3>
        {data.recent.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Sin activaciones en el rango.</p>
        ) : (
          <ul className="mt-3 divide-y divide-border/60">
            {data.recent.map((event) => (
              <li key={event.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="font-medium text-foreground">{event.name}</span>
                <span className="text-xs text-muted-foreground">
                  {shortDate(event.startedAt)} · {toArgTime(new Date(event.startedAt))}
                  {event.endedAt ? ` → ${toArgTime(new Date(event.endedAt))}` : " → abierto"}
                  {" · "}
                  {formatMinutes(event.seconds)}
                  {event.celula ? ` · Célula ${event.celula}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function Kpi({ label, value, hint, highlight }: { label: string; value: string; hint: string; highlight?: boolean }) {
  return (
    <div className="rounded-xl border border-border/70 bg-card p-4">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={highlight ? "mt-1 text-2xl font-semibold text-primary" : "mt-1 text-2xl font-semibold text-foreground"}>{value}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

function ChartCard({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-border/70 bg-card p-4">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>
      <div className="mt-3">{children}</div>
    </section>
  );
}
