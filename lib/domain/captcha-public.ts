/**
 * Payload del dashboard público de captcha — transform puro, sin base.
 *
 * Una fila por persona (email), agregada sobre TODO el histórico del proyecto:
 * `taken` = tareas que le tocaron, `completed` = resueltas, `banned` = teléfono
 * o perfil baneado, `timedOut` = expiradas. El dashboard solo publica el top
 * global por completed + banned y los cuatro totales.
 *
 * Nada acá lee la DB: el servicio (`lib/services/captcha-public.ts`) trae las
 * filas ya agrupadas y esta capa decide orden, corte y nombres. Así el
 * contrato público se testea sin Turso.
 */

import { isISODate, SEGUIMIENTO_RANGE_MAX_DAYS } from "@/lib/domain/date";

/** Cuántas entradas publica el ranking. */
export const CAPTCHA_PUBLIC_TOP = 10;

export type CaptchaPublicAggRow = {
  email: string;
  taken: number;
  completed: number;
  banned: number;
  timedOut: number;
};

export type CaptchaPublicTotals = {
  taken: number;
  completed: number;
  banned: number;
  timedOut: number;
};

export type CaptchaPublicRankingEntry = {
  name: string;
  completed: number;
  banned: number;
  total: number;
};

export type CaptchaPublicPayload = {
  generatedAt: string;
  range: { desde: string; hasta: string };
  totals: CaptchaPublicTotals;
  ranking: CaptchaPublicRankingEntry[];
};

export type CaptchaPublicRangeResult =
  | { ok: true; desde: string; hasta: string }
  | { ok: false; error: string };

/**
 * Resuelve `?desde=&hasta=` con el default en HOY (ART): sin parámetros —o con
 * parámetros vacíos— el dashboard muestra el día de hoy, y el rango sólo
 * aparece si el usuario elige fechas. Un solo parámetro suelto resuelve ese día
 * (no un rango abierto), igual que el `?fecha=` del tablero interno.
 *
 * A diferencia de `resolveDateRange` (que clampea en silencio para las páginas),
 * acá se rechaza con motivo: fecha mal formada, rango invertido o rango más
 * largo que `SEGUIMIENTO_RANGE_MAX_DAYS` (31 días, el mismo tope que usa
 * seguimiento). Un consumidor que pide 90 días y recibe 31 sin aviso muestra
 * datos equivocados creyendo que son los pedidos.
 */
export function resolveCaptchaPublicRange(
  params: { desde?: string | null; hasta?: string | null },
  today: string,
): CaptchaPublicRangeResult {
  const rawDesde = (params.desde ?? "").trim();
  const rawHasta = (params.hasta ?? "").trim();

  if (rawDesde && !isISODate(rawDesde)) {
    return { ok: false, error: "Parámetro `desde` inválido: se espera YYYY-MM-DD." };
  }
  if (rawHasta && !isISODate(rawHasta)) {
    return { ok: false, error: "Parámetro `hasta` inválido: se espera YYYY-MM-DD." };
  }

  const desde = rawDesde || rawHasta || today;
  const hasta = rawHasta || rawDesde || today;
  if (desde > hasta) {
    return { ok: false, error: "Rango inválido: `desde` es posterior a `hasta`." };
  }

  const days = Math.round((Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > SEGUIMIENTO_RANGE_MAX_DAYS) {
    return {
      ok: false,
      error: `Rango demasiado largo: máximo ${SEGUIMIENTO_RANGE_MAX_DAYS} días (pedidos ${days}).`,
    };
  }

  return { ok: true, desde, hasta };
}

/**
 * `sofia.mercuri@grupokelsoft.com` → `Sofia Mercuri`.
 *
 * El dashboard se comparte fuera del tracker, así que muestra un nombre
 * legible y nunca la dirección corporativa completa. Si la parte local no deja
 * nada usable, devuelve el email tal cual (sin inventar identidad).
 */
export function captchaPublicDisplayName(email: string): string {
  const raw = (email ?? "").trim();
  const local = raw.split("@")[0]?.trim() ?? "";
  const parts = local.split(/[._-]+/).filter((part) => part.length > 0);
  if (parts.length === 0) return raw;
  return parts.map((part) => part.charAt(0).toLocaleUpperCase("es") + part.slice(1)).join(" ");
}

/**
 * Totales globales + top `CAPTCHA_PUBLIC_TOP` por completed + banned.
 *
 * Los totales suman TODAS las filas (incluidas las que no entran al ranking),
 * así el KPI no depende del corte. El ranking descarta las filas con
 * `completed + banned === 0`: quien solo acumuló timeouts no es una entrada de
 * productividad. Orden y desempate replican `rankCaptchaCompletedPlusBanned`.
 */
export function buildCaptchaPublicPayload(
  rows: readonly CaptchaPublicAggRow[],
  range: { desde: string; hasta: string },
  generatedAt: string,
): CaptchaPublicPayload {
  const totals = rows.reduce<CaptchaPublicTotals>(
    (acc, row) => ({
      taken: acc.taken + row.taken,
      completed: acc.completed + row.completed,
      banned: acc.banned + row.banned,
      timedOut: acc.timedOut + row.timedOut,
    }),
    { taken: 0, completed: 0, banned: 0, timedOut: 0 },
  );

  const ranking = rows
    .map((row) => ({
      name: captchaPublicDisplayName(row.email),
      completed: row.completed,
      banned: row.banned,
      total: row.completed + row.banned,
    }))
    .filter((entry) => entry.total > 0)
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, "es"))
    .slice(0, CAPTCHA_PUBLIC_TOP);

  return { generatedAt, range, totals, ranking };
}
