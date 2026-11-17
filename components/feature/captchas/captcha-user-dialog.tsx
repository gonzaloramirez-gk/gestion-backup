"use client";

import { useState } from "react";
import { toast } from "sonner";

import { MonoRoundedAreaChart } from "@/components/ui/mono-rounded-area";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { PM_SEMANTIC } from "@/components/feature/pm-dashboard/mono-charts";
import { halfHourBucketsToChart } from "@/lib/domain/captcha";
import type { CaptchaRangeSummary } from "@/lib/domain/captcha";

/** Loader del detalle: supervisor (/captchas) o persona (mis-tareas). */
export type CaptchaUserSummaryLoader = (
  email: string,
  desde: string,
  hasta: string,
) => Promise<{ ok: true; summary: CaptchaRangeSummary } | { ok: false; error: string }>;

function artHM(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("es-AR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(date);
}

/** Fila clickeable que abre el modal de actividad del usuario (un día o un rango). */
export function CaptchaUserDialog({
  email,
  displayName,
  fecha,
  desde,
  hasta,
  loadTasks,
  children,
}: {
  email: string;
  displayName: string;
  /** Compat un día (se ignora si vienen desde/hasta). */
  fecha: string;
  desde?: string;
  hasta?: string;
  /** Default: acción supervisor de /captchas. mis-tareas pasa la de persona. */
  loadTasks?: CaptchaUserSummaryLoader;
  children: React.ReactNode;
}) {
  const from = desde ?? fecha;
  const to = hasta ?? fecha;
  const isRange = from !== to;
  const rangeLabel = isRange ? `${from} → ${to}` : from;
  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState<CaptchaRangeSummary | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next || summary !== null || loading) return;
    setLoading(true);
    try {
      const result = loadTasks
        ? await loadTasks(email, from, to)
        : await import("@/app/captchas/actions").then(({ getCaptchaUserRangeAction }) =>
            getCaptchaUserRangeAction(email, from, to),
          );
      if (result.ok) setSummary(result.summary);
      else toast.error(result.error);
    } catch {
      toast.error("No se pudo cargar la actividad");
    } finally {
      setLoading(false);
    }
  }

  const hourly = summary ? halfHourBucketsToChart(summary.halfHourAny) : [];
  const jornada = (() => {
    if (!summary || summary.taken === 0) return null;
    const first = summary.firstCompletedIso;
    const last = summary.lastCompletedIso;
    const spanMinutes =
      first && last ? Math.max(0, Math.round((new Date(last).getTime() - new Date(first).getTime()) / 60000)) : null;
    const byReason = new Map(Object.entries(summary.reasonCounts));
    const best = hourly.length > 0 ? hourly.reduce((a, b) => (b.completed > a.completed ? b : a)) : null;
    return { first, last, spanMinutes, byReason, best, total: summary.taken };
  })();
  const avgWait = summary?.avgWaitSeconds ?? null;
  const avgResolve = summary?.avgResolveSeconds ?? null;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger
        render={
          <button
            type="button"
            className="flex w-full cursor-pointer items-center gap-3 py-2 text-left hover:bg-foreground/5"
          />
        }
      >
        {children}
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] max-w-6xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {displayName} · {rangeLabel}
          </DialogTitle>
        </DialogHeader>
        {loading || summary === null ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Cargando actividad…</p>
        ) : summary.taken === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {isRange ? "Sin tareas en el rango." : "Sin tareas este día."}
          </p>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                { label: "Tomadas", value: `${summary.taken}` },
                { label: "Espera media", value: avgWait === null ? "—" : `${Math.round(avgWait)}s` },
                { label: "Resuelve media", value: avgResolve === null ? "—" : `${Math.round(avgResolve)}s` },
                { label: "Hora de inicio", value: artHM(summary.firstClaimedIso) },
              ].map((kpi) => (
                <div key={kpi.label} className="rounded-xl bg-foreground/5 p-2.5">
                  <p className="text-[11px] text-muted-foreground">{kpi.label}</p>
                  <p className="text-base font-semibold tabular-nums">{kpi.value}</p>
                </div>
              ))}
            </div>
            <div>
              <p className="mb-1 text-xs font-medium text-muted-foreground">
                {isRange ? "Ritmo del rango (completed por bloque de 30 min)" : "Ritmo del día (completed por bloque de 30 min)"}
              </p>
              {hourly.length === 0 ? (
                <p className="py-4 text-center text-sm text-muted-foreground">Sin horarios válidos.</p>
              ) : (
                <MonoRoundedAreaChart
                  data={hourly.map((bucket) => ({ bloque: bucket.label, completed: bucket.completed }))}
                  xKey="bloque"
                  series={[{ key: "completed", label: "Completed" }]}
                  colors={[PM_SEMANTIC.onTime]}
                  height={180}
                />
              )}
            </div>
            {jornada ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl bg-foreground/5 p-3">
                  <p className="text-[11px] text-muted-foreground">Jornada</p>
                  <p className="text-sm font-semibold tabular-nums">
                    {artHM(jornada.first)} → {artHM(jornada.last)}
                  </p>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {jornada.spanMinutes === null ? "—" : `${jornada.spanMinutes} min activo`} · mejor bloque{" "}
                    {jornada.best ? `${jornada.best.label} (${jornada.best.completed})` : "—"}
                  </p>
                </div>
                <div className="rounded-xl bg-foreground/5 p-3">
                  <p className="text-[11px] text-muted-foreground">Motivos</p>
                  <div className="mt-1 space-y-1">
                    {[...jornada.byReason.entries()]
                      .sort((a, b) => b[1] - a[1])
                      .map(([reason, count]) => (
                        <div key={reason} className="flex items-center justify-between text-xs tabular-nums">
                          <span className="truncate">{reason}</span>
                          <span className="font-medium">
                            {count} · {Math.round((count / jornada.total) * 100)}%
                          </span>
                        </div>
                      ))}
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
