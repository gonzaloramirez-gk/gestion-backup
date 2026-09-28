/**
 * Typed query helpers over the shared client — the only data-access surface
 * repositories use. Keeps every repo uniform and async-safe.
 *
 * Cada `mutate` exitoso incrementa una versión de escritura in-process
 * (`getWriteVersion`): la caché de lecturas (read-cache.ts) la incluye en su
 * clave, así una escritura del MISMO proceso invalida al instante las
 * lecturas cacheadas — sin esperar el TTL. Las escrituras de OTRO proceso
 * (worker de sync) las cubre la versión de datos de `getDataVersion`.
 */
import type { Client, InValue } from "@libsql/client"

import { getDb } from "./connection"

const globalForWriteVersion = globalThis as typeof globalThis & {
  __trackerWriteVersion?: number
}

/** Contador monótono de escrituras del proceso (0 si nunca se escribió). */
export function getWriteVersion(): number {
  return globalForWriteVersion.__trackerWriteVersion ?? 0
}

/** Marca que hubo una escritura en este proceso (invalida la caché de lecturas). */
export function bumpWriteVersion(): void {
  globalForWriteVersion.__trackerWriteVersion = getWriteVersion() + 1
}

export async function query<T>(sql: string, args: InValue[] = []): Promise<T[]> {
  const { rows } = await (await getDb()).execute({ sql, args })
  return rows as unknown as T[]
}

export async function queryOne<T>(sql: string, args: InValue[] = []): Promise<T | undefined> {
  const { rows } = await (await getDb()).execute({ sql, args })
  return rows[0] as unknown as T | undefined
}

/** Runs a write statement; returns the number of affected rows. */
export async function mutate(sql: string, args: InValue[] = []): Promise<number> {
  const result = await (await getDb()).execute({ sql, args })
  bumpWriteVersion()
  return Number(result.rowsAffected)
}

/** Runs an operational-only write that does not invalidate data read caches. */
export async function mutateOperational(sql: string, args: InValue[] = []): Promise<number> {
  const result = await (await getDb()).execute({ sql, args })
  return Number(result.rowsAffected)
}

export type { Client }
