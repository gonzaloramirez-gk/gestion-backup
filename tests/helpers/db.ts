/**
 * Test DB helper — temp-file libsql database per test.
 *
 * Every `testDb()` call creates a NEW temp file and re-runs the full boot
 * path: migrate() + people backfill + default users — exactly what the app
 * does on startup (migration 027 guarantees the people table exists before
 * the backfill runs).
 *
 * Why a FILE and not `file::memory:`: the libsql client opens a NEW
 * connection after every `transaction()` (migrate.ts wraps each migration
 * in one), and in SQLite each connection to `file::memory:` is a separate
 * empty database — migrations would run against different DBs. A temp file
 * behaves exactly like the app's local `data/tracker.db`.
 *
 * Why a NEW file per call instead of deleting one: on Windows the native
 * binding releases the file only after GC of stale transaction handles, so
 * mid-process deletion races with the OS lock. Fresh files sidestep that;
 * leftover files are removed by the OS temp-dir cleanup.
 *
 * Teardown (Windows gotcha): the libsql NATIVE binding intermittently crashes
 * (0xC0000005 access violation) when Node finalizes its open client handle at
 * process shutdown. `npm test` therefore runs with `--test-force-exit`, which
 * terminates the process right after the run (after the after-hook closes the
 * client) and SKIPS that finalization pass — no crash. A plain `await
 * close()` in the after-hook is enough; we never force a manual GC (that would
 * finalize the handle while alive and crash too). Leftover temp files are
 * reaped by the OS temp-dir cleanup.
 */
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after } from "node:test"
import type { Client } from "@libsql/client"

import { getDb } from "@/lib/db/connection"

// Los tests unitarios corren con la caché de lecturas DESHABILITADA por
// default: ejercitan el camino sin caché (comportamiento de siempre) y evitan
// que una lectura cacheada se sirva tras un reset de BD o una escritura cruda
// de setup. Un test dedicado a la caché la habilita explícitamente seteando
// READ_CACHE_TTL_MS antes de la llamada.
process.env.READ_CACHE_TTL_MS ??= "0"

const globalForTracker = globalThis as typeof globalThis & {
  __trackerDatabase?: Promise<Client>
}

let lastDbFile: string | null = null

/** Fresh temp-file client with migrations + default users applied. */
export async function testDb(): Promise<Client> {
  lastDbFile = join(tmpdir(), `tracker-test-${process.pid}-${randomUUID().slice(0, 8)}.db`)
  // clientConfig() reads TURSO_DATABASE_URL when init() runs.
  process.env.TURSO_DATABASE_URL = `file:///${lastDbFile.replace(/\\/g, "/")}`
  return getDb()
}

/** Closes the current client and drops the singleton (next testDb() is fresh). */
export async function resetDb(): Promise<void> {
  const pending = globalForTracker.__trackerDatabase
  if (pending) {
    const client = await pending
    client.close()
  }
  delete globalForTracker.__trackerDatabase
}

// Close the last client. We rely on `npm test`'s `--test-force-exit` to
// terminate the process immediately after the run: that skips Node's native
// finalization pass, which otherwise intermittently crashes the libsql
// Windows binding (0xC0000005) when it collects the open client handle. A
// plain await close() here is safe; the hard exit avoids the finalizer race.
after(async () => {
  try {
    await resetDb()
  } catch {
    // Best-effort teardown; a stale handle is released at process exit.
  }
})