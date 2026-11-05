/**
 * Drizzle client over Supabase Postgres — SERVER-ONLY.
 *
 * Never import this module from client components: the connection string
 * authenticates the server to the database and must never reach the browser.
 *
 * libsql (lib/db/connection.ts + lib/db/repos/*) stays the live path.
 *
 * THE ONE THING THAT MUST NOT BREAK: `search_path`
 * Every table in lib/db/drizzle-schema.ts lives in the `tracker` schema, and
 * Drizzle always emits them fully qualified ("tracker"."tasks"). But ~63 raw
 * SQL sites in lib/services, lib/actions, lib/domain and lib/db/repos write
 * bare table names (`FROM tasks`), and Postgres resolves those through
 * `search_path`. If that resolved to `public`, the app would read empty tables
 * while the Drizzle repos read real ones — split-brain with no error.
 *
 * So `search_path` is pinned in the CONNECTION STARTUP PACKET via the
 * postgres.js `connection` option (verified against the installed
 * `node_modules/postgres/types/index.d.ts`: `connection: Partial<ConnectionParameters>`,
 * merged into the StartupMessage in `src/connection.js`). It is deliberately
 * NOT a session `SET search_path`: the transaction-mode pooler (Supavisor
 * port 6543) reassigns the backend connection between transactions, so a
 * session `SET` is lost the moment the connection returns to the pool. A
 * startup parameter is applied by the server on every fresh backend connection,
 * so it holds no matter how aggressively the pool recycles sockets.
 *
 * THE PIPELINING HAZARD, AND THE CHOICE MADE ABOUT IT
 * Supabase's docs warn that postgres.js pipelines queries by default, and that
 * this combination can hang queries or return mismatched rows against the
 * transaction-mode pooler. The hazard is real: a pipeline assumes the queries
 * it batches run back-to-back on ONE backend connection, which transaction
 * mode does not guarantee.
 *
 * This is a LONG-LIVED Next.js server process, not a per-invocation serverless
 * function, so the fix is NOT to disable pipelining and pay the round-trip cost
 * forever — it is to not use transaction mode for the app at all. If
 * SUPABASE_DB_URL points at port 6543, `getDrizzleDb` throws at startup with an
 * explanation instead of connecting and intermittently returning wrong rows.
 * A silent, intermittent wrong answer is the worst possible failure mode for
 * a tracker; a loud refusal at boot is cheap. Session mode (5432) and direct
 * connections are both fully supported and need no pipeline workaround.
 *
 * The choice is visible from the env: which mode is in use depends solely on
 * the port in SUPABASE_DB_URL, and the port is asserted, not assumed.
 */
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./drizzle-schema";
import {
  TRACKER_SCHEMA_SQL,
  classifyConnection,
  getDirectConnectionMode,
  getDirectDatabaseUrl,
  getMaxPoolConnections,
  getPostgresSslMode,
  getRuntimeConnectionMode,
  getRuntimeDatabaseUrl,
  getStatementTimeoutMs,
  isServerlessRuntime,
} from "./env";

export type DrizzleDb = PostgresJsDatabase<typeof schema>;

const globalForDrizzle = globalThis as typeof globalThis & {
  __trackerDrizzleDb?: DrizzleDb;
  __trackerDrizzleClient?: ReturnType<typeof postgres>;
  __trackerDrizzleDirectClient?: ReturnType<typeof postgres>;
};

/**
 * Options shared by every connection this module opens.
 *
 * - `prepare: false` is REQUIRED through the pooler: the transaction-mode
 *   pooler does not support prepared statements, and Supabase documents
 *   `prepare: false` as the setting for it. Harmless on a direct connection,
 *   so it is not conditional — one shape, no branching.
 * - `ssl: "require"`: managed Postgres always terminates TLS, and the direct
 *   host does not offer a plaintext mode worth relying on.
 * - `max`: explicit rather than postgres.js's default of 10, because every
 *   Next.js instance multiplies out against the database's connection budget.
 *   Supabase's constraint is that direct + Supavisor backend + PgBouncer
 *   backend connections must together stay below Postgres `max_connections`;
 *   a surprise default of 10 per process is how that budget silently blows.
 * - `connection: { search_path }` — see the module header. Startup packet, not
 *   a session SET, so it survives the transaction-mode pooler recycling a
 *   connection between transactions.
 * - `application_name` is what `pg_stat_activity` shows, so an overloaded
 *   connection budget is diagnosable by name instead of anonymous. It is a
 *   named postgres.js option (not part of the `connection` bag, which is
 *   reserved for raw GUCs — an unrecognized key there risks being rejected).
 */
function clientOptions(purpose: "runtime" | "migrations", mode: ReturnType<typeof classifyConnection>) {
  // postgres.js takes `false` to mean "no TLS"; its string values describe a
  // REQUIRED TLS mode. Mapping here keeps the env vocabulary ("require" |
  // "prefer" | "disable") out of the driver's.
  const sslMode = getPostgresSslMode();
  const statementTimeoutMs = getStatementTimeoutMs();
  return {
    // Prepared statements are only unsafe under the transaction-mode pooler,
    // and both callers refuse that mode before reaching here. Leaving them on
    // avoids a parse/plan per query on the modes actually supported.
    prepare: mode !== "transaction-pooler",
    // Hosted Supabase always speaks TLS; a local rehearsal cluster may not have
    // a certificate, which is what SUPABASE_DB_SSL=disable is for.
    ssl: sslMode === "disable" ? (false as const) : sslMode,
    max: getMaxPoolConnections(),
    application_name: purpose === "runtime" ? "tracker-app" : "tracker-migrations",
    // Seconds. A dead backend is detected in ~10s instead of hanging a request.
    connect_timeout: 10,
    // Seconds. Sockets the pool is not using are closed. Serverless closes them
    // fast (5s) so a scaled-to-zero instance stops holding a pooler client; a
    // long-lived server can afford to keep them warm.
    idle_timeout: isServerlessRuntime() ? 5 : 30,
    // Seconds. Recycles connections so a long-lived process never keeps a
    // half-broken socket, a stale DNS result or a stale plan cache forever.
    // Serverless instances are ephemeral anyway, so a shorter ceiling is enough.
    max_lifetime: isServerlessRuntime() ? 5 * 60 : 30 * 60,
    // Startup-packet parameters (postgres.js `connection` option). The value is
    // the same for pooled and direct connections, so the two paths cannot
    // disagree about which schema the raw SQL resolves against.
    connection: {
      search_path: TRACKER_SCHEMA_SQL,
      // The driver must not inherit the SERVER's timezone. Supabase runs UTC,
      // but a self-hosted or local Postgres can run ART (-03), and postgres.js
      // then echoes `timestamptz` as `...-03`: the ISO normalizer would miss it
      // and `date` round-trips could shift a day. Pinning it in the startup
      // packet makes every connection agree, exactly like `search_path`.
      timezone: "UTC",
  // The server default is 0, which prints float8 with only 15 significant
  // digits. Epoch-second columns (captcha_tasks.created_at/claimed_at/
  // completed_at) need 16-17, so reading them back at 0 rounds the value and
  // every content comparison fails on ~1e-6 s of noise. 3 is the maximum and
  // preserves the shortest exact round-trip.
  extra_float_digits: "3",
      // Milliseconds (GUC). Kills a transaction abandoned mid-flight so it
      // cannot hold row locks and a pool slot until the socket dies.
      idle_in_transaction_session_timeout: 60_000,
      // Opt-in: the copy/parity scripts run full-table scans that legitimately
      // take minutes, so there is no safe blanket default.
      ...(statementTimeoutMs === null ? {} : { statement_timeout: statementTimeoutMs }),
    },
  } as const;
}

/** The pooled client every Drizzle repo and every raw SQL statement uses. */
function runtimeClient(): ReturnType<typeof postgres> {
  const url = getRuntimeDatabaseUrl();
  const mode = classifyConnection(url);

  // See the module header: transaction mode is refused rather than papered
  // over, because postgres.js pipelining + transaction mode can return
  // mismatched rows for a long-lived process.
  if (mode === "transaction-pooler") {
    throw new Error(
      `SUPABASE_DB_URL points at the Supabase transaction-mode pooler (port 6543), which is not ` +
        `supported by this connection layer. postgres.js pipelines queries by default, and ` +
        `Supabase documents that this combination can hang queries or return mismatched rows; a ` +
        `long-lived server would therefore be intermittently wrong rather than reliably broken. ` +
        `Use the session-mode pooler (port 5432) via SUPABASE_DB_URL, or the direct connection ` +
        `for the app as well. See .env.example.`,
    );
  }

  return postgres(url, clientOptions("runtime", mode));
}

/**
 * Shared Drizzle database for the current process (one postgres-js client,
 * guarded through globalThis like the libsql singleton).
 *
 * The URL and options are resolved on first use, never at import: `next build`
 * evaluates this module on a machine with no credentials, and a client
 * component bundling it must not evaluate a secret. Only env var NAMES appear
 * in this file's code and in its error messages.
 */
export function getDrizzleDb(): DrizzleDb {
  if (!globalForDrizzle.__trackerDrizzleDb) {
    globalForDrizzle.__trackerDrizzleClient = runtimeClient();
    globalForDrizzle.__trackerDrizzleDb = drizzle(globalForDrizzle.__trackerDrizzleClient, {
      schema,
    });
  }
  return globalForDrizzle.__trackerDrizzleDb;
}

/**
 * A Drizzle database over the DIRECT connection, for migrations, `pg_dump`-style
 * inspection and verification scripts.
 *
 * Separate from the pooled client on purpose: migrations need session state
 * (advisory locks, multi-statement DDL) that no pooler guarantees, and Supabase
 * documents direct connections as best for migrations. Asserted here rather
 * than trusted, because a migration run against the transaction pooler is the
 * failure mode that hangs with no output.
 */
export function getDrizzleDirectDb(): DrizzleDb {
  if (!globalForDrizzle.__trackerDrizzleDirectClient) {
    const url = getDirectDatabaseUrl();
    const mode = classifyConnection(url);
    if (mode === "transaction-pooler") {
      throw new Error(
        `SUPABASE_DB_URL_DIRECT points at the transaction-mode pooler (port 6543). Migrations ` +
          `require a direct connection: the pooler does not preserve session state between ` +
          `transactions, so advisory locks and multi-statement DDL are unreliable through it. ` +
          `Set SUPABASE_DB_URL_DIRECT to the direct (port 5432, non-pooler) host from the ` +
          `Supabase dashboard's "Direct connection" row. See .env.example.`,
      );
    }
    globalForDrizzle.__trackerDrizzleDirectClient = postgres(url, clientOptions("migrations", mode));
    globalForDrizzle.__trackerDrizzleDb ??= drizzle(globalForDrizzle.__trackerDrizzleDirectClient, {
      schema,
    });
  }
  return globalForDrizzle.__trackerDrizzleDb!;
}

/**
 * Connection modes in use, for startup diagnostics and verification scripts.
 * Names only — never the URLs themselves.
 */
export function describeDrizzleConnection(): {
  runtime: ReturnType<typeof getRuntimeConnectionMode>;
  direct: ReturnType<typeof getDirectConnectionMode>;
  maxConnections: number;
} {
  return {
    runtime: getRuntimeConnectionMode(),
    direct: getDirectConnectionMode(),
    maxConnections: getMaxPoolConnections(),
  };
}

/** Closes the underlying clients (used by one-off scripts, not the app). */
export async function closeDrizzle(): Promise<void> {
  const client = globalForDrizzle.__trackerDrizzleClient;
  const direct = globalForDrizzle.__trackerDrizzleDirectClient;
  globalForDrizzle.__trackerDrizzleDb = undefined;
  globalForDrizzle.__trackerDrizzleClient = undefined;
  globalForDrizzle.__trackerDrizzleDirectClient = undefined;
  if (client) await client.end();
  // The direct client can be the same object when the fallback URL was used;
  // ending an already-ended postgres.js client is a no-op, but skip it anyway
  // so a shared client is not closed twice.
  if (direct && direct !== client) await direct.end();
}
