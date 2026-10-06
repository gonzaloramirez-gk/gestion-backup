/**
 * Caché de lecturas in-process con TTL, para las consultas de solo-lectura más
 * caras (auditoría de reads 2026-09-25: ~240M filas/día en Turso).
 *
 * Por qué una Map con `globalThis` y no `unstable_cache`: en Next 16 esa API
 * quedó reemplazada por `use cache` (ver
 * node_modules/next/dist/docs/01-app/03-api-reference/04-functions/unstable_cache.md),
 * exige contexto de request y su `revalidate` es estático en segundos
 * (stale-while-revalidate). Nada de eso puede expresar el opt-out runtime
 * (`READ_CACHE_TTL_MS=0`) ni la invalidación por versión de datos que sí
 * necesitamos acá. `globalThis` es el mismo patrón del cliente de BD
 * (connection.ts) y sobrevive el HMR de `next dev`.
 *
 * Seguridad (criterios duros del pedido):
 * - La clave incluye TODOS los argumentos (serializados), la identidad de la
 *   BD, la versión de escritura in-process y la versión de datos de Turso, así
 *   que una lectura jamás se sirve para otra entrada.
 * - Nunca se cachean escrituras ni datos por usuario/sesión.
 * - TTL 0 (o cualquier fallo de la clave/versión) → se ejecuta el loader tal
 *   cual: comportamiento idéntico a no tener caché.
 * - Un error del loader NO se cachea.
 * - Dentro de withReadOnlyRequest la validación comparte su watermark sólo
 *   durante ese render; fuera del scope cada acceso vuelve a consultar la BD.
 *
 * Env:
 * - `READ_CACHE_TTL_MS`: TTL en ms (default 60000; `0` deshabilita).
 */
import { getWriteVersion } from "./query"
import { getDataVersion } from "./repos/tasks"

const DEFAULT_TTL_MS = 60_000
/** Tope de entradas antes de podar las vencidas (evita crecimiento no acotado). */
const MAX_ENTRIES = 256

type CacheEntry = { value: unknown; expiresAt: number }
type CacheStore = { entries: Map<string, CacheEntry> }

const globalForReadCache = globalThis as typeof globalThis & {
  __trackerReadCache?: CacheStore
}

function store(): CacheStore {
  if (!globalForReadCache.__trackerReadCache) {
    globalForReadCache.__trackerReadCache = { entries: new Map() }
  }
  return globalForReadCache.__trackerReadCache
}

/** TTL efectivo en ms (default 60000; 0 = caché deshabilitada). */
export function readCacheTtlMs(): number {
  const raw = process.env.READ_CACHE_TTL_MS
  if (raw === undefined || raw === "") return DEFAULT_TTL_MS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_TTL_MS
}

/**
 * Identidad de la BD en uso: en tests cada `testDb()` abre un archivo nuevo
 * (TURSO_DATABASE_URL cambia), así que la clave deja atrás las entradas del
 * archivo anterior sin depender de un reset manual.
 */
function dbIdentity(): string {
  return process.env.TURSO_DATABASE_URL ?? "file"
}

/** Serialización estable de argumentos (arrays de strings/booleanos/números). */
function serializeArgs(args: unknown[]): string {
  return JSON.stringify(args)
}

/**
 * Devuelve el resultado cacheado de `loader` para (`name`, `args`) si sigue
 * vigente; si no, lo ejecuta y lo guarda. Cualquier fallo al construir la
 * clave cae al loader (sin caché).
 */
export async function withReadCache<T>(
  name: string,
  args: unknown[],
  loader: () => Promise<T>,
): Promise<T> {
  const ttl = readCacheTtlMs()
  if (ttl <= 0) return loader()
  let key: string
  try {
    const dataVersion = await getDataVersion()
    key = `${name}|${dbIdentity()}|${getWriteVersion()}|${dataVersion}|${serializeArgs(args)}`
  } catch {
    return loader()
  }
  const cache = store()
  const now = Date.now()
  const hit = cache.entries.get(key)
  if (hit && hit.expiresAt > now) return hit.value as T
  if (cache.entries.size >= MAX_ENTRIES) {
    for (const [entryKey, entry] of cache.entries) {
      if (entry.expiresAt <= now) cache.entries.delete(entryKey)
    }
    // Si aun así se pasó el tope (muchas versiones vivas), descarta las más
    // viejas por orden de inserción para no crecer sin límite.
    while (cache.entries.size >= MAX_ENTRIES) {
      const oldest = cache.entries.keys().next().value
      if (oldest === undefined) break
      cache.entries.delete(oldest)
    }
  }
  const value = await loader()
  cache.entries.set(key, { value, expiresAt: Date.now() + ttl })
  return value
}

/** Limpia la caché (tests + invalidación explícita). */
export function clearReadCache(): void {
  store().entries.clear()
}
