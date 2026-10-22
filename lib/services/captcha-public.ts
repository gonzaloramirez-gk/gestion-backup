/**
 * Lectura pública de captcha — un solo SELECT agregado sobre `captcha_tasks`.
 *
 * El dashboard externo no toca Turso ni el tracker: pega contra
 * `GET /api/public/captcha`, que responde con secreto compartido. Todo el
 * agregado corre en SQL (GROUP BY por persona dentro del rango pedido) y baja
 * ya reducido, así que la respuesta no crece con el histórico.
 *
 * Sin escrituras, sin migraciones y sin tocar el dashboard interno `/captchas`.
 */
import { timingSafeEqual } from "node:crypto";

import { query } from "@/lib/db/query";
import {
  buildCaptchaPublicPayload,
  type CaptchaPublicAggRow,
  type CaptchaPublicPayload,
} from "@/lib/domain/captcha-public";

/** Nombre de la variable con el secreto compartido (nunca se loguea). */
export const CAPTCHA_PUBLIC_SECRET_ENV = "CAPTCHA_PUBLIC_SECRET";

export type CaptchaPublicAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 403 | 500; error: string };

/**
 * Comparación timing-safe de longitud constante.
 *
 * Duplica a propósito `ingestSecretsEqual` (sheets-ingest) en vez de importarlo:
 * el secreto de ingesta es una ruta crítica en producción y este endpoint nuevo
 * no debe arrastrar ese módulo ni habilitar un refactor de esa ruta.
 */
function secretsEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    // Comparación dummy del mismo costo: no filtra la longitud por timing.
    const dummy = Buffer.alloc(Math.max(a.length, b.length));
    timingSafeEqual(dummy, dummy);
    return false;
  }
  return timingSafeEqual(a, b);
}

/** Token del consumidor: `Authorization: Bearer <t>` o `x-api-token: <t>`. */
export function captchaPublicToken(request: Request): string | null {
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  return bearer || request.headers.get("x-api-token")?.trim() || null;
}

/**
 * Auth fail-closed: sin variable configurada nunca responde datos.
 * 500 = configuración rota (no es culpa del cliente), 401 = falta header,
 * 403 = secreto inválido.
 */
export function assertCaptchaPublicSecret(provided: string | null): CaptchaPublicAuthResult {
  const expected = process.env[CAPTCHA_PUBLIC_SECRET_ENV];
  if (!expected) return { ok: false, status: 500, error: "Endpoint no configurado." };
  if (!provided) return { ok: false, status: 401, error: "No autorizado." };
  if (!secretsEqual(provided, expected)) return { ok: false, status: 403, error: "Prohibido." };
  return { ok: true };
}

/**
 * Agregado global por persona.
 *
 * `completion_reason` se guarda en minúsculas al insertar (`toRow` en
 * captcha-tasks), pero igual se normaliza acá: la clasificación tiene que
 * coincidir exactamente con `classifyCaptchaReason` aunque la fila venga de un
 * import viejo. `taken` = toda fila con `completed_by` no vacío, igual que
 * `aggregateCaptchaUserDay`. El rango entra por `art_date`, que tiene índice
 * propio (`idx_captcha_tasks_art_date`): el default de un día lee ~3.6k filas.
 */
const AGGREGATE_SQL = `
  SELECT
    LOWER(TRIM(completed_by)) AS email,
    COUNT(*) AS taken,
    SUM(CASE WHEN LOWER(TRIM(completion_reason)) = 'solved' THEN 1 ELSE 0 END) AS completed,
    SUM(CASE WHEN LOWER(TRIM(completion_reason)) LIKE '%bann%' THEN 1 ELSE 0 END) AS banned,
    SUM(CASE
          WHEN LOWER(TRIM(completion_reason)) IN ('timed_out', 'timed-out', 'timeout') THEN 1
          ELSE 0
        END) AS timedOut
  FROM captcha_tasks
  WHERE art_date >= ? AND art_date <= ? AND TRIM(completed_by) <> ''
  GROUP BY LOWER(TRIM(completed_by))
`;

/** Filas ya agrupadas por email dentro del rango, con números normalizados. */
export async function readCaptchaPublicRows(desde: string, hasta: string): Promise<CaptchaPublicAggRow[]> {
  const rows = await query<Record<string, unknown>>(AGGREGATE_SQL, [desde, hasta]);
  return rows.map((row) => ({
    email: String(row.email ?? ""),
    taken: Number(row.taken ?? 0),
    completed: Number(row.completed ?? 0),
    banned: Number(row.banned ?? 0),
    timedOut: Number(row.timedOut ?? 0),
  }));
}

/** Payload completo del dashboard (rango + totales + top 10). */
export async function getCaptchaPublicPayload(
  desde: string,
  hasta: string,
  now: Date = new Date(),
): Promise<CaptchaPublicPayload> {
  const rows = await readCaptchaPublicRows(desde, hasta);
  return buildCaptchaPublicPayload(rows, { desde, hasta }, now.toISOString());
}
