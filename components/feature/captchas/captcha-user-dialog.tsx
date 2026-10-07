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
  const avg = (values: Array<number | null>): number | null => {
    const valid = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return valid.length === 0 ? null : valid.reduce((a, b) => a + b, 0) / valid.length;
  };
  const avgWait = avg((tasks ?? []).map((t) => t.waitSeconds));
  const avgResolve = avg((tasks ?? []).map((t) => t.resolveSeconds));

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger
        render={<button type="button" className="flex w-full items-center gap-3 py-2 text-left hover:bg-foreground/5" />}
      >
        {children}
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] max-w-4xl overflow-y-auto">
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
            <ul className="divide-y divide-foreground/10">
              {tasks.map((task) => (
                <li key={task.id} className="flex items-center gap-2 py-1.5 text-xs tabular-nums">
                  <span className="w-12 shrink-0">{artHM(task.claimedIso)}</span>
                  <span className="w-12 shrink-0 text-muted-foreground">→ {artHM(task.completedIso)}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    {task.reason}
                    {task.host ? ` · ${task.host}` : ""}
                  </span>
                  <span>{task.resolveSeconds === null ? "—" : `${Math.round(task.resolveSeconds)}s`}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
