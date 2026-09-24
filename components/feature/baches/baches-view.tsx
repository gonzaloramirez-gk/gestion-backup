"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { ActivityIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";

import { PageHeader } from "@/components/layout/page-header";
import { AppleCard } from "@/components/feature/card";
import { BachePersonDialog } from "@/components/feature/pm-dashboard/detail-dialogs";
import { BachesInitiativeMetrics } from "@/components/feature/baches/initiative-metrics";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatDuration, groupBachesByDay } from "@/components/feature/seguimiento/format";
import { addDays } from "@/lib/domain/date";
import {
  BACHE_MIN_SECONDS,
  EXCESS_PERIOD_LABEL,
  formatBacheMinutes,
  parseBacheDaySeconds,
  pauseCutHeaderLabel,
  pauseCutPieceLabel,
} from "@/lib/domain/baches";
import { cn } from "@/lib/utils";
import type {
  BacheCelulaGroup,
  BacheExcessPeriod,
  BacheItem,
  BachePeriodo,
  BacheSwitch,
  BacheTaskEntry,
} from "@/lib/services/baches-overview";
import type { BacheInitiativeMetricGroup } from "@/lib/services/baches-metrics";

export type BachesViewProps = {
  eyebrow: string;
  basePath: string;
  periodo: BachePeriodo;
  refParam: string;
  desde: string;
  hasta: string;
  today: string;
  /** Supervisor sin célula → empty amable (nunca crash). La PM siempre true. */
  hasScope: boolean;
  showCelulaSections: boolean;
  groups: BacheCelulaGroup[];
  /** Error de validación del rango personalizado (solo inline, nunca `alert`). */
  rangeError: string | null;
  /**
   * Filtro de célula (solo vista PM: la página manda la lista conocida +
   * la selección resuelta; null = Todas). Ausente → sin selector (el
   * supervisor ve su célula forzada, intacto).
   */
  celula?: string | null;
  celulas?: string[];
  /**
   * Promedios por iniciativa/usuario precomputados (084) — el page los carga
   * del server (persistidos, 0 agregación al vuelo, M1.3). Ausente/[] → sin
   * sección (degradación segura, M3.3).
   */
  initiativeMetrics?: BacheInitiativeMetricGroup[];
};

/**
 * Columna numérica común: todos los totales/minutos (persona, tarea, día,
 * bache) comparten este ancho + alineación derecha para escanearse en una
 * sola columna. Las filas con chevron (tareas) aportan 24 px naturales
 * (`pr-2` del contenido + icono de 16 px); las filas sin chevron agregan
 * `pr-6` para igualar ese borde derecho.
 */
const NUM_COL = "w-36 shrink-0 text-right tabular-nums sm:w-40";
const NUM_INSET = "pr-6";

/** "YYYY-MM-DD HH:MM:SS" (wall-clock ART) → "HH:MM" textual, sin parseo TZ. */
function formatHM(timestamp: string): string {
  return timestamp.length >= 16 ? timestamp.slice(11, 16) : timestamp;
}

/**
 * Segundos desde medianoche → "HH:MM". Lo usa el recorte del bache: el rango
 * mostrado arranca donde termina lo absorbido (justificado + break), así que
 * el inicio deja de ser un timestamp real y hay que reconstruirlo.
 */
function formatHMFromSeconds(seconds: number): string {
  const clamped = Math.max(0, Math.min(24 * 3600 - 1, Math.round(seconds)));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/** "2026-08-24" → "lun 24/08" (constructor local, sin conversión TZ). */
function formatShortDate(dateISO: string): string {
  const [year, month, day] = dateISO.split("-").map(Number);
  if (!year || !month || !day) return dateISO;
  const weekday = new Date(year, month - 1, day).toLocaleDateString("es-AR", {
    weekday: "short",
  });
  return `${weekday} ${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}`;
}

function hrefFor(basePath: string, params: Record<string, string>): string {
  return `${basePath}?${new URLSearchParams(params).toString()}`;
}

/**
 * Motivos distintos no vacíos de las ventanas justificadas de un conjunto de
 * baches. El dato ya llega en `BacheItem.justificationMotive` (sheets y
 * Supabase lo pueblan); acá solo se agrega para el pill.
 */
function justificationMotives(baches: BacheItem[]): string[] {
  const motives: string[] = [];
  const seen = new Set<string>();
  for (const bache of baches) {
    const motive = bache.justificationMotive?.trim();
    if (motive && !seen.has(motive)) {
      seen.add(motive);
      motives.push(motive);
    }
  }
  return motives;
}

/** Recorte razonable para el Tooltip (el detalle completo vive en el diálogo). */
function truncateMotive(motive: string, max = 160): string {
  return motive.length > max ? `${motive.slice(0, max - 1).trimEnd()}…` : motive;
}

/**
 * Pill "justificado"/"parcial" con el motivo inline vía Tooltip. Sin motivos
 * cargados se pinta el badge como antes (no rompe). `onOpen` lo vuelve botón
 * para abrir el BachePersonDialog ya montado (solo día/supabase, donde la
 * fecha es única); sin `onOpen` es Tooltip no clickeable.
 */
function JustifiedPill({
  className,
  motives,
  onOpen,
  openLabel,
  children,
}: {
  className: string;
  motives: string[];
  onOpen?: () => void;
  openLabel?: string;
  children: ReactNode;
}) {
  if (motives.length === 0) {
    return onOpen ? (
      <button
        type="button"
        onClick={onOpen}
        aria-label={openLabel}
        className={cn(className, "cursor-pointer")}
      >
        {children}
      </button>
    ) : (
      <span className={className}>{children}</span>
    );
  }
  const trigger = onOpen ? (
    <button
      type="button"
      onClick={onOpen}
      aria-label={openLabel}
      className={cn(className, "cursor-pointer")}
    />
  ) : (
    <span className={className} />
  );
  return (
    <Tooltip>
      <TooltipTrigger render={trigger}>{children}</TooltipTrigger>
      <TooltipContent className="block max-w-xs text-left">
        {motives.length === 1 ? (
          <span>{truncateMotive(motives[0])}</span>
        ) : (
          <ul className="space-y-1">
            {motives.map((motive) => (
              <li key={motive}>• {truncateMotive(motive, 120)}</li>
            ))}
          </ul>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Días de una tarea para el detalle: UNIÓN de baches, cambios de iniciativa y
 * exceso por período. Un día con SOLO cambios (todo el hueco cubierto por
 * trabajo en otra iniciativa) o SOLO exceso (todo sub-10-min) también tiene
 * que verse — es el caso "no hay bache ≥10′, ¿por qué?". Los campos
 * `baches`/`totalSeconds` son los del grupo de baches (0/[] si ese día no
 * tiene ninguno), así el resto del render no cambia.
 */
export function taskDays(task: BacheTaskEntry): Array<{
  date: string;
  totalSeconds: number;
  baches: BacheItem[];
  switches: BacheSwitch[];
  excess: BacheExcessPeriod[];
}> {
  const bacheDays = groupBachesByDay(task.baches);
  const switchDays = new Map(groupBachesByDay(task.switches).map((day) => [day.date, day.baches] as const));
  const excessDays = new Map<string, BacheExcessPeriod[]>();
  for (const bucket of task.excessByPeriod ?? []) {
    const list = excessDays.get(bucket.date);
    if (list) list.push(bucket);
    else excessDays.set(bucket.date, [bucket]);
  }
  const dates = [
    ...new Set([...bacheDays.map((day) => day.date), ...switchDays.keys(), ...excessDays.keys()]),
  ].sort();
  return dates.map((date) => {
    const bacheDay = bacheDays.find((day) => day.date === date);
    return {
      date,
      totalSeconds: bacheDay?.totalSeconds ?? 0,
      baches: bacheDay?.baches ?? [],
      switches: switchDays.get(date) ?? [],
      excess: excessDays.get(date) ?? [],
    };
  });
}

export function BachesView({
  eyebrow,
  basePath,
  periodo,
  refParam,
  desde,
  hasta,
  today,
  hasScope,
  showCelulaSections,
  groups,
  rangeError,
  celula = null,
  celulas,
  initiativeMetrics,
}: BachesViewProps) {
  const router = useRouter();
  // Diálogo de justificar/anular para baches Supabase (supervisor): reutiliza
  // el MISMO BachePersonDialog del PM (misma UX/reglas/claves
  // supabase:<schema>|personId|fecha|desde|hasta). Sheets se justifica desde
  // el detalle de la tarea (task-sheet-detail, intacto). La PM es solo lectura
  // (celulas definido → sin botones).
  const [supaJustify, setSupaJustify] = useState<{
    taskId: string;
    personId: string;
    personName: string;
    initiativeTitle: string;
    date: string;
  } | null>(null);
  // Solo la vista del supervisor (sin selector de célula) ofrece justificar;
  // la vista PM (celulas definido) es solo lectura.
  const canOpenSupaJustify = celulas === undefined;
  const prevRef = periodo === "mes" ? addDays(desde, -1) : addDays(refParam, -7);
  const nextRef = periodo === "mes" ? addDays(hasta, 1) : addDays(refParam, 7);
  const canGoNext = hasta < today;
  const isCustom = periodo === "personalizado";
  // El filtro de célula viaja en cada navegación de período (tabs/pager)
  // para no perder la selección al cambiar de rango, y viceversa.
  const scopeParams: Record<string, string> = celula ? { celula } : {};

  const totalSeconds = groups.reduce((sum, group) => sum + group.netSeconds, 0);
  const personCount = groups.reduce((sum, group) => sum + group.persons.length, 0);
  const bacheCount = groups.reduce((sum, group) => sum + group.netCount, 0);
  const justifiedCount = groups.reduce((sum, group) => sum + group.justifiedCount, 0);
  const partialCount = groups.reduce((sum, group) => sum + group.partialCount, 0);
  // Exceso acumulado (sub-10 min por encima del máximo tolerable, por período):
  // ya está sumado al neto de cada persona/tarea; acá se muestra su composición.
  const totalExcessSeconds = groups.reduce((sum, group) => sum + group.excessSeconds, 0);
  // Tope del alcance visible (supervisor = su célula, PM = todas): la barra
  // de cada persona es proporcional a este máximo neto, el peor siempre al 100 %.
  const scopeMax = groups.reduce(
    (max, group) => group.persons.reduce((inner, person) => Math.max(inner, person.netSeconds), max),
    0,
  );

  // Presets deícticos → anclados a hoy; Personalizado preserva el rango
  // visible para no perder contexto al cambiar. Todos preservan ?celula=.
  const tabs: Array<{ id: BachePeriodo; label: string; href: string }> = [
    { id: "semana", label: "Esta semana", href: hrefFor(basePath, { periodo: "semana", ref: today, ...scopeParams }) },
    { id: "mes", label: "Este mes", href: hrefFor(basePath, { periodo: "mes", ref: today, ...scopeParams }) },
    {
      id: "personalizado",
      label: "Personalizado",
      href: hrefFor(basePath, { periodo: "personalizado", desde, hasta, ...scopeParams }),
    },
  ];

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <PageHeader
        eyebrow={eyebrow}
        title="Baches / Inactividad"
        actions={
          <div
            role="tablist"
            aria-label="Período"
            className="flex rounded-full border border-foreground/10 bg-card p-0.5 text-sm"
          >
            {tabs.map((tab) => {
              const active = tab.id === periodo;
              return (
                <Link
                  key={tab.id}
                  role="tab"
                  aria-selected={active}
                  href={tab.href}
                  className={cn(
                    "rounded-full px-3.5 py-1.5 transition-colors",
                    active
                      ? "bg-foreground font-medium text-background shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {tab.label}
                </Link>
              );
            })}
          </div>
        }
      />

      {/* Filtro de célula server-first (GET, solo PM): combina con
          periodo/desde/hasta vía hidden inputs; value "" = Todas (la página
          resuelve vacío/desconocido a Todas). */}
      {celulas !== undefined ? (
        <form method="get" action={basePath} className="flex flex-wrap items-end gap-3">
          <input type="hidden" name="periodo" value={periodo} />
          {isCustom ? (
            <>
              <input type="hidden" name="desde" value={desde} />
              <input type="hidden" name="hasta" value={hasta} />
            </>
          ) : (
            <input type="hidden" name="ref" value={refParam} />
          )}
          <div className="space-y-1.5">
            <Label htmlFor="baches-celula" className="text-xs text-muted-foreground">
              Célula
            </Label>
            <NativeSelect
              id="baches-celula"
              name="celula"
              defaultValue={celula ?? ""}
              onChange={(event) => event.currentTarget.form?.requestSubmit()}
              className="w-44"
            >
              <NativeSelectOption value="">Todas las células</NativeSelectOption>
              {celulas.map((option) => (
                <NativeSelectOption key={option} value={option}>
                  {option}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </form>
      ) : null}

      {/* Filtro personalizado server-first (GET), misma convención que
          SeguimientoFilters: dos date inputs + Actualizar. Solo visible en
          modo personalizado; los presets usan tabs + pager. */}
      {isCustom ? (
        <form method="get" action={basePath} className="flex flex-wrap items-end gap-3">
          <input type="hidden" name="periodo" value="personalizado" />
          {celula ? <input type="hidden" name="celula" value={celula} /> : null}
          <div className="space-y-1.5">
            <Label htmlFor="baches-desde" className="text-xs text-muted-foreground">
              Desde
            </Label>
            <Input
              type="date"
              id="baches-desde"
              name="desde"
              defaultValue={desde}
              max={today}
              aria-invalid={rangeError !== null}
              aria-describedby={rangeError ? "baches-range-error" : undefined}
              className="w-40"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="baches-hasta" className="text-xs text-muted-foreground">
              Hasta
            </Label>
            <Input
              type="date"
              id="baches-hasta"
              name="hasta"
              defaultValue={hasta}
              max={today}
              aria-invalid={rangeError !== null}
              aria-describedby={rangeError ? "baches-range-error" : undefined}
              className="w-40"
            />
          </div>
          <Button type="submit" size="sm">
            Actualizar
          </Button>
        </form>
      ) : (
        /* Pager server-first (GET): semana ±7 días, mes ±1 mes calendario. */
        <div className="flex items-center justify-between gap-3">
          <Link
            href={hrefFor(basePath, { periodo, ref: prevRef, ...scopeParams })}
            aria-label={periodo === "mes" ? "Mes anterior" : "Semana anterior"}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-foreground/10 bg-card px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground active:scale-95"
          >
            <ChevronLeftIcon className="size-4" aria-hidden />
            <span className="hidden sm:inline">Anterior</span>
          </Link>
          <p className="min-w-0 truncate text-center text-sm text-muted-foreground">
            <span className="font-medium text-foreground tabular-nums">
              {formatShortDate(desde)} → {formatShortDate(hasta)}
            </span>{" "}
            ·{" "}
            <Link
              href={hrefFor(basePath, { periodo, ref: today, ...scopeParams })}
              className="underline underline-offset-2 hover:text-foreground"
            >
              Hoy
            </Link>
          </p>
          {canGoNext ? (
            <Link
              href={hrefFor(basePath, { periodo, ref: nextRef, ...scopeParams })}
              aria-label={periodo === "mes" ? "Mes siguiente" : "Semana siguiente"}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-foreground/10 bg-card px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground active:scale-95"
            >
              <span className="hidden sm:inline">Siguiente</span>
              <ChevronRightIcon className="size-4" aria-hidden />
            </Link>
          ) : (
            <span
              aria-disabled
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-foreground/10 bg-card px-3 py-1.5 text-sm text-muted-foreground/40"
            >
              <span className="hidden sm:inline">Siguiente</span>
              <ChevronRightIcon className="size-4" aria-hidden />
            </span>
          )}
        </div>
      )}

      {rangeError ? (
        <p
          id="baches-range-error"
          role="alert"
          className="rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-sm text-destructive"
        >
          {rangeError}
        </p>
      ) : null}

      {!hasScope ? (
        <AppleCard>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ActivityIcon />
              </EmptyMedia>
              <EmptyTitle>Sin célula asignada</EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <EmptyDescription>
                Tu usuario no tiene célula configurada — pedile a la PM que te asigne una para ver los baches de tu
                equipo.
              </EmptyDescription>
            </EmptyContent>
          </Empty>
        </AppleCard>
      ) : groups.length === 0 ? (
        // Con rango inválido el error de arriba ya explica el vacío: no se
        // duplica el mensaje con la card de "sin baches".
        rangeError ? null : (
          <AppleCard>
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ActivityIcon />
                </EmptyMedia>
                <EmptyTitle>Sin baches en el rango</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <EmptyDescription title="Tarea neta ≥10 min o espera neta ≥10 min · almuerzo 12:55–14:05 excluido · break flexible: primeros 15 min por franja (11:00–13:00 / 16:00–17:00) no cuentan">
                  Sin baches ≥10′ del {formatShortDate(desde)} al {formatShortDate(hasta)} · sin almuerzo
                </EmptyDescription>
              </EmptyContent>
            </Empty>
          </AppleCard>
        )
      ) : (
        <>
          {/* Totales NETOS pendientes: lo justificado descuenta del tiempo y
              del conteo pero sigue listado abajo como registro marcado. */}
          <p className="text-sm text-muted-foreground" role="status">
            Total inactivo{" "}
            <span className="font-semibold text-foreground tabular-nums">{formatDuration(totalSeconds)}</span> ·{" "}
            {bacheCount} {bacheCount === 1 ? "bache pendiente" : "baches pendientes"} · {personCount}{" "}
            {personCount === 1 ? "persona" : "personas"}
            {justifiedCount > 0 ? (
              <span className="text-blue-600 dark:text-blue-400">
                {" "}
                · {justifiedCount} {justifiedCount === 1 ? "justificado" : "justificados"}
              </span>
            ) : null}
            {partialCount > 0 ? (
              <span className="text-blue-600 dark:text-blue-400">
                {" "}
                · {partialCount} {partialCount === 1 ? "parcial" : "parciales"}
              </span>
            ) : null}
            {totalExcessSeconds > 0 ? (
              <span className="text-amber-600 dark:text-amber-400">
                {" "}
                · exceso {formatBacheMinutes(totalExcessSeconds)}
              </span>
            ) : null}
          </p>

          {groups.map((group) => (
            <section
              key={group.celula ?? "sin-celula"}
              aria-label={group.celula ?? (showCelulaSections ? "Sin célula" : "Ranking por persona")}
              className="space-y-4"
            >
              {showCelulaSections ? (
                <div className="flex items-baseline justify-between gap-3 border-b border-foreground/10 pb-2">
                  <h2 className="text-lg font-semibold tracking-tight text-foreground">
                    {group.celula ?? "Sin célula"}
                  </h2>
                  <p className="shrink-0 text-sm text-muted-foreground">
                    <span className="font-semibold text-foreground tabular-nums">
                      {formatDuration(group.netSeconds)}
                    </span>{" "}
                    · {group.persons.length} {group.persons.length === 1 ? "persona" : "personas"}
                    {group.justifiedCount > 0 ? (
                      <span className="text-blue-600 dark:text-blue-400">
                        {" "}
                        · {group.justifiedCount}{" "}
                        {group.justifiedCount === 1 ? "justificado" : "justificados"}
                      </span>
                    ) : null}
                    {group.partialCount > 0 ? (
                      <span className="text-blue-600 dark:text-blue-400">
                        {" "}
                        · {group.partialCount}{" "}
                        {group.partialCount === 1 ? "parcial" : "parciales"}
                      </span>
                    ) : null}
                  </p>
                </div>
              ) : null}

              {group.persons.map((person, personIndex) => (
                <AppleCard key={person.key}>
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex min-w-0 items-baseline gap-2">
                      <span className="shrink-0 text-sm text-muted-foreground tabular-nums">
                        <span className="sr-only">Puesto </span>
                        {personIndex + 1}
                      </span>
                      <div className="min-w-0">
                        <h3 className="truncate text-base font-semibold tracking-tight text-foreground">
                          {person.displayName}
                        </h3>
                        <p className="mt-0.5 text-sm text-muted-foreground">
                          {person.netCount} {person.netCount === 1 ? "bache pendiente" : "baches pendientes"} ·{" "}
                          {person.tasks.length} {person.tasks.length === 1 ? "tarea" : "tareas"}
                          {person.justifiedCount > 0 ? (
                            <span className="text-blue-600 dark:text-blue-400">
                              {" "}
                              · {person.justifiedCount}{" "}
                              {person.justifiedCount === 1 ? "justificado" : "justificados"}
                            </span>
                          ) : null}
                          {person.partialCount > 0 ? (
                            <span className="text-blue-600 dark:text-blue-400">
                              {" "}
                              · {person.partialCount}{" "}
                              {person.partialCount === 1 ? "parcial" : "parciales"}
                            </span>
                          ) : null}
                          {person.switchCount > 0 ? (
                            <span className="text-muted-foreground">
                              {" "}
                              · {person.switchCount}{" "}
                              {person.switchCount === 1 ? "cambio de iniciativa" : "cambios de iniciativa"}
                            </span>
                          ) : null}
                          {person.excessSeconds > 0 ? (
                            <span
                              title="Exceso acumulado (sub-10 min por encima del máximo tolerable, por período, tope 1 h). Suma al total; el neto descuenta lo justificado."
                              className="text-amber-600 dark:text-amber-400"
                            >
                              {" "}
                              · Exceso {formatBacheMinutes(person.excessSeconds)}
                            </span>
                          ) : null}
                        </p>
                      </div>
                    </div>
                    <div className={cn(NUM_COL, NUM_INSET, "text-right")}>
                      <p className="text-xl font-semibold tracking-tight text-foreground tabular-nums sm:text-2xl">
                        {formatDuration(person.netSeconds)}
                      </p>
                      <p className="text-xs text-muted-foreground">inactivo pendiente</p>
                    </div>
                  </div>

                  {/* Barra proporcional al máximo neto del alcance: el peor caso
                      llena el 100 %, monocromo sobrio sin acentos nuevos. */}
                  <div
                    className="h-1 overflow-hidden rounded-full bg-foreground/10"
                    aria-hidden="true"
                  >
                    <div
                      className="h-full rounded-full bg-foreground/50"
                      style={{ width: scopeMax > 0 ? `${Math.round((person.netSeconds / scopeMax) * 100)}%` : "0%" }}
                    />
                  </div>

                  <Accordion>
                    {person.tasks.map((task) => (
                      <AccordionItem key={task.taskId} value={task.taskId} className="border-foreground/10">
                        <AccordionTrigger>
                          <span className="flex min-w-0 flex-1 items-baseline justify-between gap-3 pr-2">
                            <span className="min-w-0 truncate text-base font-semibold tracking-tight text-foreground">
                              {task.taskTitle}
                              {task.justifiedCount > 0 ? (
                                <JustifiedPill
                                  className="ml-2 rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400"
                                  motives={justificationMotives(task.baches)}
                                >
                                  {task.justifiedCount}{" "}
                                  {task.justifiedCount === 1 ? "justificado" : "justificados"}
                                </JustifiedPill>
                              ) : null}
                              {task.partialCount > 0 ? (
                                <JustifiedPill
                                  className="ml-2 rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400"
                                  motives={justificationMotives(task.baches)}
                                >
                                  {task.partialCount}{" "}
                                  {task.partialCount === 1 ? "parcial" : "parciales"}
                                </JustifiedPill>
                              ) : null}
                              {task.switchCount > 0 ? (
                                <span
                                  title="Cambios de iniciativa: huecos cubiertos por trabajo en otra iniciativa — no cuentan como bache"
                                  className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                >
                                  {task.switchCount}{" "}
                                  {task.switchCount === 1 ? "cambio de iniciativa" : "cambios de iniciativa"}
                                </span>
                              ) : null}
                              {task.excessSeconds > 0 ? (
                                <span
                                  title="Exceso acumulado: huecos <10 min por encima del máximo tolerable, por período (tope 1 h). Suma al total; el neto descuenta lo justificado."
                                  className="ml-2 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
                                >
                                  Exceso {formatBacheMinutes(task.excessSeconds)}
                                  {task.justifiedExcessSeconds > 0
                                    ? ` · ${formatBacheMinutes(task.justifiedExcessSeconds)} justificado`
                                    : ""}
                                </span>
                              ) : null}
                            </span>
                            <span className={cn(NUM_COL, "shrink-0 text-sm text-muted-foreground")}>
                              <span className="font-semibold text-foreground">
                                {formatDuration(task.netSeconds)}
                              </span>{" "}
                              · {task.netCount}
                            </span>
                          </span>
                        </AccordionTrigger>
                        <AccordionContent>
                          {/* Nivel DÍA (persona → tarea → día → bache): cada
                              día con su subtotal cronológico, luego filas
                              HH:MM–HH:MM sin repetir la fecha. */}
                          <div>
                            {taskDays(task).map((day, dayIndex) => {
                              // Subtotal neto del día: lo justificado y el
                              // break automático descuentan pero la fila sigue
                              // visible como registro.
                              // Minutes-aware (igual que el agregado y el PM
                              // clampado): cada ventana aporta
                              // min(seconds, justifiedSeconds),
                              // no la ventana completa por boolean. El conteo
                              // excluye SOLO los 100 % cubiertos (los parciales
                              // del break cuentan porque sigue habiendo bache).
                              const dayJustifiedSeconds = day.baches.reduce(
                                (sum, bache) =>
                                  sum +
                                  Math.min(
                                    bache.seconds,
                                    bache.justifiedSeconds ?? (bache.justified ? bache.seconds : 0),
                                  ),
                                0,
                              );
                              const dayAutoBreakSeconds = day.baches.reduce(
                                (sum, bache) =>
                                  sum +
                                  Math.min(
                                    bache.seconds,
                                    0,
                                  ),
                                0,
                              );
                              // Solo se LISTA lo que cuenta: cada hueco se recorta por lo
                              // absorbido (justificado) y el rango mostrado arranca
                              // donde termina ese perdón (ej. 11:00–11:35 con 15 de gracia →
                              // 11:15–11:35). Y aplica el MISMO piso del sistema: un residuo
                              // menor a 10 min NO es bache (no se lista ni suma, igual que en
                              // la detección) — evita fragmentos tipo "14:37–14:37 · 17 s"
                              // cuando el break se comió casi todo el hueco.
                              const dayRows = day.baches.flatMap((bache) => {
                                const justified = Math.min(
                                  bache.seconds,
                                  bache.justifiedSeconds ?? (bache.justified ? bache.seconds : 0),
                                );
                                const absorbed = Math.min(bache.seconds, justified)
                                const residual = Math.max(0, bache.seconds - absorbed)
                                if (residual < BACHE_MIN_SECONDS) return []
                                const startSec = parseBacheDaySeconds(bache.from)
                                const shiftedFrom =
                                  startSec === null ? bache.from : formatHMFromSeconds(startSec + absorbed)
                                return [{ bache, from: shiftedFrom, seconds: residual }]
                              })
                              const dayPendingCount = dayRows.length;
                              // Total del día = suma de los residuos listados: así lo que se
                              // ve es exactamente lo que suma (sin fragmentos fantasma).
                              const dayNetSeconds = dayRows.reduce((sum, row) => sum + row.seconds, 0);
                              // Exceso del día (todos los períodos), post-tope (R2).
                              const dayExcessSeconds = day.excess.reduce((sum, bucket) => sum + bucket.seconds, 0);
                              return (
                              <div
                                key={day.date}
                                className={cn(dayIndex > 0 && "mt-2 border-t border-foreground/10 pt-2")}
                              >
                                {/* Día: badge de fecha + tiempos agregados (justificado / breaks)
                                    y el NETO a la derecha. El detalle por ventana ya no repite
                                    "Break automático · X": la suma vive acá. */}
                                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 py-1.5">
                                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                    <span className="rounded-full bg-foreground/10 px-2.5 py-0.5 text-xs font-semibold text-foreground tabular-nums">
                                      {formatShortDate(day.date)}
                                    </span>
                                    <span className="text-xs text-muted-foreground">
                                      {dayPendingCount}{" "}
                                      {dayPendingCount === 1 ? "bache pendiente" : "baches pendientes"}
                                    </span>
                                    {dayJustifiedSeconds > 0 ? (
                                      <JustifiedPill
                                        className="rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400"
                                        motives={justificationMotives(day.baches)}
                                        onOpen={
                                          canOpenSupaJustify && task.taskId.startsWith("supabase:")
                                            ? () =>
                                                setSupaJustify({
                                                  taskId: task.taskId,
                                                  personId: person.key,
                                                  personName: person.displayName,
                                                  initiativeTitle: task.taskTitle,
                                                  date: day.date,
                                                })
                                            : undefined
                                        }
                                        openLabel={`Ver justificaciones del ${formatShortDate(day.date)}`}
                                      >
                                        Justificado {formatDuration(dayJustifiedSeconds)}
                                      </JustifiedPill>
                                    ) : null}
                                    {dayAutoBreakSeconds > 0 ? (
                                      <span
                                        title="Break automático: los primeros 15 min de inactividad de cada franja (mañana 11:00–13:00, tarde 16:00–17:00) no cuentan como bache, una vez por franja/persona/día/tarea."
                                        className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                                      >
                                        Breaks {formatDuration(dayAutoBreakSeconds)}
                                      </span>
                                    ) : null}
                                    {dayExcessSeconds > 0 ? (
                                      <span
                                        title="Exceso del día: huecos <10 min por encima del máximo tolerable, acumulados por período (tope 1 h). Suma al total."
                                        className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
                                      >
                                        Exceso {formatBacheMinutes(dayExcessSeconds)}
                                      </span>
                                    ) : null}
                                  </div>
                                  <p className={cn(NUM_COL, NUM_INSET, "shrink-0 text-sm font-semibold text-foreground")}>
                                    {day.baches.length > 0 ? formatDuration(dayNetSeconds) : null}
                                  </p>
                                </div>
                                <ul className="divide-y divide-foreground/5">
                                  {dayRows.map(({ bache, from, seconds }) => (
                                    <li
                                      key={`${bache.date}|${bache.from}|${bache.to}`}
                                      className="py-1.5"
                                    >
                                      <div className="flex items-baseline justify-between gap-3">
                                      <p className="min-w-0 truncate text-sm text-foreground tabular-nums">
                                        {from}–{formatHM(bache.to)}
                                        {bache.kind === "self" ? (
                                          <span
                                            title="En tarea: pausa dentro de una tarea abierta ≥10min (neto, sin almuerzo)"
                                            className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                          >
                                            En tarea
                                          </span>
                                        ) : bache.kind === "gap" ? (
                                          <span
                                            title="Entre tareas: espera hasta la próxima ≥10min"
                                            className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                          >
                                            Entre tareas
                                          </span>
                                        ) : null}
                                        {bache.fromInitiative || bache.toInitiative ? (
                                          <span
                                            title={`Rotación de iniciativa a ${bache.toInitiative ?? "?"}${bache.isRotation ? " (vuelve a la anterior del día)" : ""}`}
                                            className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                          >
                                            Rotación: {bache.fromInitiative ?? "?"} → {bache.toInitiative ?? "?"}
                                            {bache.isRotation ? ` · vuelve a ${bache.toInitiative ?? "?"}` : ""}
                                          </span>
                                        ) : null}
                                        {bache.crossSource ? (
                                          <span
                                            title="Cambio de fuente: la persona pasó de planilla a Supabase o viceversa"
                                            className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                          >
                                            Planilla ↔ Supabase
                                          </span>
                                        ) : null}
                                        {bache.pieces && bache.pieces.length > 1 ? (
                                          <span
                                            title="El bache cruza el almuerzo: se cuenta neto por tramos, nunca continuo"
                                            className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                          >
                                            {pauseCutHeaderLabel(bache.cuts ?? bache.pieces[0]?.cuts ?? [])}
                                          </span>
                                        ) : null}
                                      </p>
                                      <p className={cn(NUM_COL, NUM_INSET, "shrink-0 text-sm text-muted-foreground")}>
                                        {formatDuration(seconds)}
                                      </p>
                                      </div>
                                      {canOpenSupaJustify && task.taskId.startsWith("supabase:") ? (
                                        <div className="mt-1 flex justify-end">
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setSupaJustify({
                                                taskId: task.taskId,
                                                personId: person.key,
                                                personName: person.displayName,
                                                initiativeTitle: task.taskTitle,
                                                date: bache.date,
                                              })
                                            }
                                            className="shrink-0 rounded-full border border-foreground/15 px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
                                          >
                                            {bache.justified ? "Ver" : "Justificar"}
                                          </button>
                                        </div>
                                      ) : null}
                                      {bache.pieces && bache.pieces.length > 1 ? (
                                        <ul className="mt-0.5 space-y-0.5 pl-4">
                                          {bache.pieces.map((piece) => (
                                            <li
                                              key={`${piece.from}|${piece.to}`}
                                              className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground tabular-nums"
                                            >
                                              <span>
                                                {piece.from}–{piece.to} · {pauseCutPieceLabel(piece.cuts ?? bache.cuts ?? [])}
                                              </span>
                                              <span>{formatDuration(piece.seconds)}</span>
                                            </li>
                                          ))}
                                        </ul>
                                      ) : null}
                                    </li>
                                  ))}
                                </ul>
                                {/* Exceso del día por período (rework-baches Fase 7):
                                    piezas sub-10-min por encima del máximo tolerable,
                                    acumuladas por período (tope 1 h) y ya capeadas.
                                    Suma al total; el neto de la tarea/persona
                                    descuenta lo justificado. Formato canónico de
                                    baches (`formatBacheMinutes`), nunca `formatDuration`. */}
                                {day.excess.length > 0 ? (
                                  <div
                                    title="Exceso: huecos menores a 10 min por encima del máximo tolerable, acumulados por período (tope 1 h). Suma al total; el neto descuenta lo justificado."
                                    className="mt-1.5 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2"
                                  >
                                    <p className="text-[11px] font-medium tracking-wide text-amber-600 uppercase dark:text-amber-400">
                                      Exceso por período
                                    </p>
                                    <ul className="mt-1 space-y-0.5">
                                      {day.excess.map((bucket) => (
                                        <li
                                          key={bucket.period}
                                          className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground tabular-nums"
                                        >
                                          <span>{EXCESS_PERIOD_LABEL[bucket.period]}</span>
                                          <span className="font-medium text-foreground">
                                            {formatBacheMinutes(bucket.seconds)} · {bucket.seconds} s
                                          </span>
                                        </li>
                                      ))}
                                    </ul>
                                    <p className="mt-1 text-[11px] text-muted-foreground/80">
                                      Huecos &lt;10 min por encima del máximo tolerable; suman al total y el neto
                                      descuenta lo justificado.
                                    </p>
                                  </div>
                                ) : null}
                                {/* Sección MUDA de cambios de iniciativa: no son
                                    baches (el hueco lo cubrió trabajo en otra
                                    iniciativa) y no suman a ningún total. Estilo
                                    apagado a propósito: se lee como "esto NO es un
                                    bache" de un vistazo, pero queda visible sin
                                    abrir nada. */}
                                {day.switches.length > 0 ? (
                                  <div
                                    title="No cuenta como bache: la persona trabajó en otra iniciativa en ese rango"
                                    className="mt-1.5 rounded-lg border border-foreground/10 bg-muted/30 px-3 py-2"
                                  >
                                    <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                                      Cambios de iniciativa · {day.switches.length}
                                    </p>
                                    <ul className="mt-1 space-y-0.5">
                                      {day.switches.map((item) => (
                                        <li
                                          key={`${item.date}|${item.from}|${item.to}`}
                                          className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground tabular-nums"
                                        >
                                          <span className="min-w-0 truncate">
                                            {formatHM(item.from)}–{formatHM(item.to)} ·{" "}
                                            {formatDuration(item.seconds)} → {item.coveredBy.join(", ")}
                                          </span>
                                        </li>
                                      ))}
                                    </ul>
                                    <p className="mt-1 text-[11px] text-muted-foreground/80">
                                      No cuenta como bache: la persona trabajó en otra iniciativa en ese rango.
                                    </p>
                                  </div>
                                ) : null}
                              </div>
                              );
                            })}
                          </div>
                        </AccordionContent>
                      </AccordionItem>
                    ))}
                  </Accordion>
                </AppleCard>
              ))}
            </section>
          ))}

          {/* Promedios por iniciativa/usuario (084): filas persistidas que el
              page pasa como prop — el render no agrega nada (M1.3/M4). */}
          {initiativeMetrics && initiativeMetrics.length > 0 ? (
            <BachesInitiativeMetrics groups={initiativeMetrics} desde={desde} hasta={hasta} />
          ) : null}
        </>
      )}
      <BachePersonDialog
        open={supaJustify !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSupaJustify(null);
            router.refresh();
          }
        }}
        personName={supaJustify?.personName ?? ""}
        initiativeTitle={supaJustify?.initiativeTitle ?? ""}
        taskId={supaJustify?.taskId ?? ""}
        memberId=""
        personId={supaJustify?.personId ?? null}
        desde={supaJustify?.date ?? ""}
        hasta={supaJustify?.date ?? ""}
      />
    </div>
  );
}
