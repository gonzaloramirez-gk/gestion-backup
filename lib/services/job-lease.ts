import { randomUUID } from "node:crypto"

import { sql } from "drizzle-orm"

import { getDrizzleDb } from "@/lib/db/drizzle"
import { TRACKER_SCHEMA_SQL } from "@/lib/db/env"

/**
 * Lease por job en `sync_state`.
 *
 * El worker long-lived evitaba solapamientos con estado en memoria. En Vercel
 * cada invocación es un proceso distinto, así que el lock tiene que vivir en la
 * base. La fila es efímera: se borra al terminar o vence por TTL si la función
 * muere a mitad de camino.
 *
 * TTL 6 minutos: el máximo de una función es 300 s, así que un lease vencido no
 * puede tapar la corrida siguiente (los crons son de 10+ minutos, salvo los de
 * 1 minuto, que son jobs cortos).
 */
const DEFAULT_TTL_MINUTES = 6

export type JobLease = {
  name: string
  holder: string
}

function leaseKey(name: string): string {
  return `lease:job:${name}`
}

export async function acquireJobLease(
  name: string,
  ttlMinutes: number = DEFAULT_TTL_MINUTES,
): Promise<JobLease | null> {
  const holder = randomUUID()
  const db = getDrizzleDb()
  const rows = (await db.execute(sql`
    insert into ${sql.raw(`${TRACKER_SCHEMA_SQL}.sync_state`)} as s
      (key, value, expires_at, updated_at)
    values
      (${leaseKey(name)}, ${JSON.stringify(holder)}::jsonb,
       now() + (${ttlMinutes} * interval '1 minute'), now())
    on conflict (key) do update
      set value = excluded.value,
          expires_at = excluded.expires_at,
          updated_at = now()
      where s.expires_at is not null and s.expires_at < now()
    returning key
  `)) as unknown as Array<{ key: string }>
  return rows.length > 0 ? { name, holder } : null
}

export async function releaseJobLease(lease: JobLease): Promise<void> {
  const db = getDrizzleDb()
  await db.execute(sql`
    delete from ${sql.raw(`${TRACKER_SCHEMA_SQL}.sync_state`)}
     where key = ${leaseKey(lease.name)}
       and value = ${JSON.stringify(lease.holder)}::jsonb
  `)
}
