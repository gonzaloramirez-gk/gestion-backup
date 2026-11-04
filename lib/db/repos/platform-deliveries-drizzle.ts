/**
 * Lectura de entregas de la plataforma SIN copiarlas al schema del tracker.
 *
 * WHY THIS FILE EXISTS
 * `initiative_deliveries` (la copia cruda de ~700k filas) se está retirando.
 * Todo lo que necesita las entregas individuales las lee de acá: una función
 * SQL que envuelve la RPC de la plataforma día por día. Nada se persiste.
 *
 * CONTRATO
 * Devuelve exactamente la misma forma (`RawDeliveryRow`, snake_case) que antes
 * producía el SELECT sobre la tabla, con `submitted_at` en el mismo string y
 * ordenado por `submitted_at` ascendente. Por eso los folds de agregados
 * (`foldDeliveryDaily`, `foldDeliveryGapStats`, `buildProjectionChunks`) no
 * cambian ni una línea.
 *
 * El `event_id`, `task_id` y `duration_seconds` salen de
 * `normalizeDeliveredTaskRow`, la MISMA función que usa el sync: el hash no
 * puede divergir entre el camino de lectura y el de escritura.
 */
import { sql } from "drizzle-orm";

import { toArgDate } from "@/lib/domain/date";
import {
  normalizeDeliveredTaskRows,
  type TaskTimesFromSchemaRow,
} from "@/lib/domain/platform-delivery";

import { getDrizzleDb } from "../drizzle";
import { TRACKER_SCHEMA_SQL } from "../env";
import { normalizeRowTimestamps } from "./normalize-row";

/**
 * Fila cruda en la forma snake_case que esperan los folds y la proyección.
 * Réplica de `RawDeliveryRow` de `initiative-delivery-projection-drizzle.ts`;
 * vive acá para que la proyección importe este módulo y no al revés.
 */
export type RawDeliveryRow = {
  event_id: number;
  schema_id: string;
  task_id: string;
  rpc_user_id: string | null;
  rpc_username: string;
  rpc_full_name: string | null;
  task_type: string | null;
  submitted_at: string;
  art_date: string;
  duration_seconds: number;
  attempt_number: number;
  team_owner: string | null;
  bu: string | null;
  track: string | null;
  activity: string | null;
};

function toRawRow(row: {
  event_id: number;
  schema_id: string;
  task_id: string;
  user_id?: string | null;
  username: string;
  user_full_name?: string | null;
  task_type?: string | null;
  submitted_at: string;
  duration_seconds: string | number;
  attempt_number?: number | null;
  team_owner?: string | null;
  initiative_bu?: string | null;
  track?: string | null;
  activity?: string | null;
}): RawDeliveryRow {
  return normalizeRowTimestamps({
    event_id: row.event_id,
    schema_id: row.schema_id,
    task_id: row.task_id,
    rpc_user_id: row.user_id ?? null,
    rpc_username: row.username,
    rpc_full_name: row.user_full_name ?? null,
    task_type: row.task_type ?? null,
    submitted_at: row.submitted_at,
    art_date: toArgDate(row.submitted_at),
    duration_seconds: Number(row.duration_seconds),
    attempt_number: row.attempt_number ?? 1,
    team_owner: row.team_owner ?? null,
    bu: row.initiative_bu ?? null,
    track: row.track ?? null,
    activity: row.activity ?? null,
  });
}

/**
 * Entregas de UNA iniciativa para un conjunto de días ART.
 *
 * Pide el rango [min, max] en una sola llamada a la función (que a su vez llama
 * a la RPC por día) y después filtra a los días pedidos, que es exactamente lo
 * que hacía el `IN (...)` sobre la tabla. Si `dates` viene vacío, no consulta.
 */
export async function readPlatformDeliveries(
  schemaId: string,
  dates: readonly string[],
): Promise<RawDeliveryRow[]> {
  const wanted = [...new Set(dates.filter((date) => typeof date === "string" && date.length > 0))].sort();
  if (wanted.length === 0) return [];

  const from = wanted[0]!;
  const to = wanted[wanted.length - 1]!;
  const rows = (await getDrizzleDb().execute(sql`
    select * from ${sql.raw(`${TRACKER_SCHEMA_SQL}.platform_deliveries`)}(
      ${schemaId}::uuid,
      ${from}::date,
      ${to}::date
    )
  `)) as unknown as TaskTimesFromSchemaRow[];

  const normalized = normalizeDeliveredTaskRows(rows, schemaId);
  const daySet = new Set(wanted);
  return normalized
    .map(toRawRow)
    .filter((row) => daySet.has(row.art_date))
    .sort((a, b) => a.submitted_at.localeCompare(b.submitted_at));
}
