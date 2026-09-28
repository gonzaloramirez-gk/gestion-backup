/**
 * "Ahora en mi célula trabajando" — strip en vivo del home del supervisor
 * (server-first, estático: sin estado global, sin animación — respeta
 * reduced-motion por construcción).
 *
 * Unifica plataforma + planilla: una fila por miembro ACTIVO (con actividad
 * hoy en CUALQUIER fuente y en una iniciativa ahora) con nombre, pill de
 * iniciativa actual (emerald = plataforma, naranja pastel sutil = planilla) + chip
 * explícito de fuente (`plataforma` / `planilla`, sin ambigüedad), horario
 * de inicio y jornada con tooltip como en seguimiento. Sin indicadores de
 * estado en las cards (solo avatar con foto o iniciales). Los inactivos no
 * se renderizan. Grid responsive 1 col móvil / 2 col
 * desktop, una card por miembro con avatar (foto o iniciales) y CTA "Ver en
 * seguimiento" (deep-link al detalle: la raíz queda como vista rápida). El
 * header muestra solo el título.
 */
import Link from "next/link";

import {
  AppleCard,
  AppleCardHeader,
  AppleCardTitle,
} from "@/components/feature/card";
import { PersonAvatar } from "@/components/feature/person-avatar";
import type {
  LiveCellMember,
  LiveCellStatus,
} from "@/lib/services/seguimiento";
import { SHEETS_INITIATIVE_PREFIX } from "@/lib/domain/seguimiento";
import {
  formatArgTime,
  formatDuration,
  truncateLabel,
} from "@/components/feature/seguimiento/format";

/**
 * Deep-link de la card al detalle en /seguimiento (la raíz queda como vista
 * rápida): mismo día (?desde=?hasta= hoy visto) + ?celula= + ?schema= que la
 * ruta ya resuelve — schema_id para plataforma, task id (sin el prefijo
 * `sheets:`) para planilla, que cae en la entrada Sheets pura o mergeada.
 */
function seguimientoHref(
  status: LiveCellStatus,
  member: LiveCellMember,
): string | null {
  const initiative = member.currentInitiative;
  if (!initiative) return null;
  const schema =
    initiative.source === "sheets" &&
    initiative.schemaId.startsWith(SHEETS_INITIATIVE_PREFIX)
      ? initiative.schemaId.slice(SHEETS_INITIATIVE_PREFIX.length)
      : initiative.schemaId;
  const params = new URLSearchParams({
    desde: status.artDate,
    hasta: status.artDate,
    schema,
    celula: status.celula,
  });
  return `/seguimiento?${params.toString()}`;
}

export function CelulaLive({ status }: { status: LiveCellStatus }) {
  // Solo activos: intervalos hoy (cualquier fuente) Y con iniciativa actual.
  // Los inactivos (sin actividad hoy) no se renderizan.
  const activos = status.members.filter(
    (member) => member.intervalsToday > 0 && member.currentInitiative !== null,
  );

  return (
    <AppleCard>
      <AppleCardHeader>
        <div>
          <AppleCardTitle>Usuarios activos por iniciativa</AppleCardTitle>
        </div>
      </AppleCardHeader>
      {status.members.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Sin miembros en esta célula.
        </p>
      ) : activos.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nadie trabajando ahora</p>
      ) : (
        <ul className="grid grid-cols-1 gap-3 tabular-nums md:grid-cols-2">
          {activos.map((member) => {
            const coverage = member.timeline?.coverage;
            const span =
              coverage != null
                ? new Date(coverage.endIso).getTime() -
                  new Date(coverage.startIso).getTime()
                : 0;
            const currentName =
              member.currentInitiative?.name ??
              member.currentInitiative?.schemaId ??
              "Sin iniciativa";
            const isSheet = member.currentInitiative?.source === "sheets";
            const href = seguimientoHref(status, member);
            return (
              <li
                key={member.memberId}
                className="flex flex-col rounded-2xl border border-foreground/10 bg-card p-3"
              >
                <div className="flex items-center gap-3">
                  <PersonAvatar
                    name={member.displayName}
                    picture={member.picture ?? null}
                    className="size-8 shrink-0 text-xs"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">
                      {member.displayName}
                    </p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      {member.currentInitiative ? (
                        <span
                          className={
                            isSheet
                              ? "inline-flex items-center rounded-full border border-orange-100 bg-orange-50 px-2 py-0.5 text-[11px] font-medium tabular-nums text-orange-700 dark:border-orange-900/40 dark:bg-orange-950/40 dark:text-orange-300"
                              : "inline-flex items-center rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium tabular-nums text-emerald-700 dark:text-emerald-300"
                          }
                        >
                          {truncateLabel(
                            member.currentInitiative.name ??
                              member.currentInitiative.schemaId,
                            24,
                          )}
                        </span>
                      ) : null}
                      <span
                        className={
                          isSheet
                            ? "inline-flex items-center rounded-full border border-orange-100 bg-orange-50 px-2 py-0.5 text-[10px] font-medium tracking-wide text-orange-700 uppercase dark:border-orange-900/40 dark:bg-orange-950/40 dark:text-orange-300"
                            : "inline-flex items-center rounded-full border border-emerald-500/20 px-2 py-0.5 text-[10px] font-medium tracking-wide text-emerald-700 uppercase dark:text-emerald-300"
                        }
                      >
                        {isSheet ? "planilla" : "plataforma"}
                      </span>
                      {coverage != null &&
                      Number.isFinite(new Date(coverage.startIso).getTime()) &&
                      span > 0 ? (
                        <span
                          title={`${formatArgTime(coverage.startIso)} → ${formatArgTime(coverage.endIso)} · ${currentName}`}
                          className="cursor-default text-[11px] tabular-nums text-muted-foreground"
                        >
                          Inicio {formatArgTime(coverage.startIso)} ·{" "}
                          {formatDuration(span / 1000)}
                        </span>
                      ) : null}
                    </p>
                  </div>
                </div>
                {href ? (
                  <div className="mt-auto pt-2">
                    <Link
                      href={href}
                      className="inline-flex items-center rounded-md border border-foreground/10 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2"
                    >
                      Ver en seguimiento
                    </Link>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </AppleCard>
  );
}

/**
 * Skeleton del strip en vivo (fallback de Suspense en el home): misma forma
 * que las cards (avatar + nombre + pill sutil + inicio + CTA) en muted
 * pulsante, en el mismo grid 1 col / 2 col, sin movimiento bajo
 * reduced-motion. Solo el título en el header, sin sublínea ni dots.
 */
export function CelulaLiveSkeleton() {
  return (
    <AppleCard>
      <AppleCardHeader>
        <div>
          <AppleCardTitle>Ahora en mi célula trabajando</AppleCardTitle>
        </div>
      </AppleCardHeader>
      <ul
        aria-hidden
        className="grid grid-cols-1 gap-3 tabular-nums motion-reduce:animate-none animate-pulse md:grid-cols-2"
      >
        {[0, 1, 2, 3].map((row) => (
          <li
            key={row}
            className="flex flex-col rounded-2xl border border-foreground/10 bg-card p-3"
          >
            <div className="flex items-center gap-3">
              <div className="size-8 shrink-0 rounded-full bg-muted" />
              <div className="min-w-0 flex-1">
                <div className="h-4 w-32 rounded bg-muted" />
                <div className="mt-1.5 flex items-center gap-2">
                  <div className="h-5 w-24 rounded-full bg-orange-100/70 dark:bg-orange-900/30" />
                  <div className="h-5 w-16 rounded-full bg-orange-100/70 dark:bg-orange-900/30" />
                  <div className="h-3 w-28 rounded bg-muted" />
                </div>
              </div>
            </div>
            <div className="mt-auto pt-2">
              <div className="h-6 w-32 rounded-md bg-muted" />
            </div>
          </li>
        ))}
      </ul>
    </AppleCard>
  );
}
