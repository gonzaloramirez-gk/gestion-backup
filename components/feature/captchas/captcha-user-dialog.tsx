"use client";

import { useState } from "react";
import { toast } from "sonner";

import { MonoRoundedAreaChart } from "@/components/ui/mono-rounded-area";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { PM_SEMANTIC } from "@/components/feature/pm-dashboard/mono-charts";
import { halfHourCaptchaCompleted } from "@/lib/domain/captcha";
import type { CaptchaUserTask } from "@/app/captchas/actions";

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

/** Fila clickeable que abre el modal de actividad del día del usuario. */
export function CaptchaUserDialog({
  email,
  displayName,
  fecha,
  children,
}: {
  email: string;
  displayName: string;
  fecha: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [tasks, setTasks] = useState<CaptchaUserTask[] | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next || tasks !== null || loading) return;
    setLoading(true);
    try {
      const { getCaptchaUserDayAction } = await import("@/app/captchas/actions");
      const result = await getCaptchaUserDayAction(email, fecha);
      if (result.ok) setTasks(result.tasks);
      else toast.error(result.error);
    } catch {
      toast.error("No se pudo cargar la actividad");
    } finally {
      setLoading(false);
    }
  }

  const hourly = halfHourCaptchaCompleted((tasks ?? []).map((task) => task.completedIso));
  const summary = (() => {
    const list = tasks ?? [];
    if (list.length === 0) return null;
    const completedTimes = list.map((t) => t.completedIso).filter((v): v is string => !!v).sort();
    const first = completedTimes[0] ?? null;
    const last = completedTimes[completedTimes.length - 1] ?? null;
    const spanMinutes =
      first && last ? Math.max(0, Math.round((new Date(last).getTime() - new Date(first).getTime()) / 60000)) : null;
    const byHost = new Map<string, number>();
    const byReason = new Map<string, number>();
    for (const t of list) {
      byHost.set(t.host ?? "—", (byHost.get(t.host ?? "—") ?? 0) + 1);
      byReason.set(t.reason, (byReason.get(t.reason) ?? 0) + 1);
    }
    const best = hourly.length > 0 ? hourly.reduce((a, b) => (b.completed > a.completed ? b : a)) : null;
    const total = list.length;
    return { first, last, spanMinutes, byHost, byReason, best, total };
  })();
  const avg = (values: Array<number | null>): number | null => {
    const valid = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return valid.length === 0 ? null : valid.reduce((a, b) => a + b, 0) / valid.length;
  };
  const avgWait = avg((tasks ?? []).map((t) => t.waitSeconds));
  const avgResolve = avg((tasks ?? []).map((t) => t.resolveSeconds));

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
            {displayName} · {fecha}
          </DialogTitle>
        </DialogHeader>
        {loading || tasks === null ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Cargando actividad…</p>
        ) : tasks.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Sin tareas este día.</p>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                { label: "Tomadas", value: `${tasks.length}` },
                { label: "Espera media", value: avgWait === null ? "—" : `${Math.round(avgWait)}s` },
                { label: "Resuelve media", value: avgResolve === null ? "—" : `${Math.round(avgResolve)}s` },
                { label: "Primera", value: artHM(tasks[0]?.claimedIso ?? null) },
              ].map((kpi) => (
                <div key={kpi.label} className="rounded-xl bg-foreground/5 p-2.5">
                  <p className="text-[11px] text-muted-foreground">{kpi.label}</p>
                  <p className="text-base font-semibold tabular-nums">{kpi.value}</p>
                </div>
              ))}
            </div>
            <div>
              <p className="mb-1 text-xs font-medium text-muted-foreground">Ritmo del día (completed por bloque de 30 min)</p>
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
            {summary ? (
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-xl bg-foreground/5 p-3">
                  <p className="text-[11px] text-muted-foreground">Jornada</p>
                  <p className="text-sm font-semibold tabular-nums">
                    {artHM(summary.first)} → {artHM(summary.last)}
                  </p>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {summary.spanMinutes === null ? "—" : `${summary.spanMinutes} min activo`} · mejor bloque{" "}
                    {summary.best ? `${summary.best.label} (${summary.best.completed})` : "—"}
                  </p>
                </div>
                <div className="rounded-xl bg-foreground/5 p-3">
                  <p className="text-[11px] text-muted-foreground">Por host</p>
                  <div className="mt-1 space-y-1">
                    {[...summary.byHost.entries()]
                      .sort((a, b) => b[1] - a[1])
                      .slice(0, 5)
                      .map(([host, count]) => (
                        <div key={host} className="flex items-center gap-2 text-xs tabular-nums">
                          <span className="w-20 shrink-0 truncate">{host}</span>
                          <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-foreground/10">
                            <span
                              className="block h-full rounded-full bg-foreground/60"
                              style={{ width: `${Math.round((count / summary.total) * 100)}%` }}
                            />
                          </span>
                          <span className="w-8 shrink-0 text-right font-medium">{count}</span>
                        </div>
                      ))}
                  </div>
                </div>
                <div className="rounded-xl bg-foreground/5 p-3">
                  <p className="text-[11px] text-muted-foreground">Motivos</p>
                  <div className="mt-1 space-y-1">
                    {[...summary.byReason.entries()]
                      .sort((a, b) => b[1] - a[1])
                      .map(([reason, count]) => (
                        <div key={reason} className="flex items-center justify-between text-xs tabular-nums">
                          <span className="truncate">{reason}</span>
                          <span className="font-medium">
                            {count} · {Math.round((count / summary.total) * 100)}%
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
