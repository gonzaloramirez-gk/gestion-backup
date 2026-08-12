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
 * leftover files are removed best-effort at process exit (and temp-dir
 * cleanup takes care of stragglers).
 */
import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after } from "node:test"
import type { Client } from "@libsql/client"

import { getDb } from "@/lib/db/connection"

const globalForTracker = globalThis as typeof globalThis & {
  __trackerDatabase?: Promise<Client>
}

let lastDbFile: string | null = null

/** Best-effort cleanup of the temp DB when the test process exits. */
process.on("exit", () => {
  if (!lastDbFile) return
  try {
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${lastDbFile}${suffix}`, { force: true })
    }
  } catch {
    // Temp dir cleanup handles stragglers; nothing to do here.
  }
})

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

// Close the last client before the process exits: the native libsql handle
// keeps the event loop busy (and can fail the file at teardown) otherwise.
after(async () => {
  await resetDb()
})
