/**
 * Central resolver for the Supabase/Postgres connection environment.
 *
 * WHY THIS FILE EXISTS
 * The Postgres layer reads four env variables across two consumers (the
 * runtime pool in ./drizzle and the migration tooling in drizzle.config.ts).
 * Resolving them ad hoc in each place is how the "works in dev, broken in
 * prod" class of bug starts: a missing variable surfaces as a Postgres
 * authentication error, or worse, as a silent fallback to a default the
 * operator did not intend. Every lookup here is explicit about WHICH variable
 * is missing and what to do about it, and no value is ever logged.
 *
 * DEPENDENCY-FREE ON PURPOSE: `drizzle.config.ts` is executed by the
 * drizzle-kit CLI, which runs outside the Next.js module graph. This file
 * imports nothing, so both consumers can depend on it without pulling the
 * driver, the schema, or anything else into the config loader.
 *
 * LAZY BY DESIGN: nothing is read at module import. `next build` imports the
 * app graph (including this file) on a machine with no credentials, and client
 * component bundles must never evaluate a value — only ever a NAME. So every
 * export is a function that reads `process.env` at call time.
 *
 * THE TWO URLS, AND WHY THEY ARE NOT INTERCHANGEABLE
 * - SUPABASE_DB_URL          — runtime connection. May point at the pooler.
 * - SUPABASE_DB_URL_DIRECT   — migrations / drizzle-kit / pg_dump.
 *
 * Supabase documents direct connections (bypassing the pooler) as the right
 * choice for migrations, because migrations need session state (advisory locks,
 * `SET`, multiple statements) that a pooler does not guarantee. Keeping two
 * variables makes that a configuration fact rather than a runtime surprise.
 */

/** Pooler port: transaction mode. No session state, no prepared statements. */
const POOLER_TRANSACTION_PORT = 6543;
/** Pooler port: session mode. Supports `SET`, prepared statements, LISTEN. */
const POOLER_SESSION_PORT = 5432;

/**
 * The Postgres schema every tracker table lives in. Kept here (and in
 * ./drizzle-schema, which is the authority) as a plain constant so the
 * connection layer can pin `search_path` without importing the schema module —
 * importing it would make the connection layer depend on 70 table declarations
 * it does not otherwise need. tests/sql-namespace-boundaries.test.ts asserts
 * the two agree.
 */
export const TRACKER_SCHEMA = "Gestion_supervisores";

/**
 * The schema name quoted for SQL and for `search_path`.
 *
 * Postgres folds UNQUOTED identifiers to lowercase. A mixed-case schema like
 * `Gestion_supervisores` therefore MUST be quoted everywhere: in DDL, in the
 * `search_path` startup parameter and in every qualified reference. Deriving
 * the quoted form here means no call site has to remember.
 */
export const TRACKER_SCHEMA_SQL = `"${TRACKER_SCHEMA.replace(/"/g, '""')}"`;

/** Reads a required variable, or throws naming exactly what is missing. */
function required(name: string, purpose: string): string {
  const value = process.env[name];
  if (!value || value.trim() === "") {
    // Only the NAME is ever included in the message; values are secrets.
    throw new Error(
      `Missing environment variable ${name} (required for: ${purpose}). ` +
        `Add it to .env.local (git-ignored) or the deployment environment. ` +
        `See .env.example for the exact value format.`,
    );
  }
  return value.trim();
}

/** Reads an optional variable, returning undefined when unset or empty. */
function optional(name: string): string | undefined {
  const value = process.env[name];
  if (!value || value.trim() === "") return undefined;
  return value.trim();
}

/**
 * Normalizes a Supavisor hostname.
 *
 * Supabase's pooler hostnames may be emitted as `supabase_db_<ref>.pooler...`;
 * the `supabase_db_` prefix is a local-development artifact that must be
 * stripped or DNS resolution fails with an unhelpful error. Only the host part
 * is rewritten — the query string (which can carry a `user=` override) is left
 * byte-for-byte intact.
 */
export function normalizeSupavisorUrl(url: string): string {
  return url.replace(/(^[a-z][a-z0-9+.-]*:\/\/[^/@]*@)?(supabase_db_)/gi, "$1");
}

/** What a connection URL resolves to, which decides the driver's behavior. */
export type ConnectionMode = "transaction-pooler" | "session-pooler" | "direct";

/**
 * Classifies a Postgres URL so the caller can pick driver options that are
 * actually correct for it, instead of assuming.
 *
 * Port is the discriminator because that is what Supabase documents: 6543 is
 * the transaction pooler, 5432 is session mode when a pooler hostname is used
 * and the direct connection otherwise.
 */
export function classifyConnection(url: string): ConnectionMode {
  let port: string | undefined;
  try {
    port = new URL(url).port || undefined;
  } catch {
    // Not parseable as a URL (unix socket / keyword form). Treat as direct:
    // the safest assumption, because it needs no pooler workarounds.
    return "direct";
  }
  const host = safeHost(url);
  const throughPooler = host.includes("pooler.supabase.com");
  if (port === String(POOLER_TRANSACTION_PORT)) return "transaction-pooler";
  if (throughPooler && port === String(POOLER_SESSION_PORT)) return "session-pooler";
  return "direct";
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Runtime connection URL (pooled or direct, operator's choice).
 *
 * Falls back to DATABASE_URL so a deployment that already exports the standard
 * libpq name works unchanged, but SUPABASE_DB_URL takes precedence so the
 * pooled/direct split is explicit.
 */
export function getRuntimeDatabaseUrl(): string {
  return normalizeSupavisorUrl(
    required(
      "SUPABASE_DB_URL",
      "runtime Postgres connection for the app (Drizzle repos and raw SQL)",
    ),
  );
}

/**
 * Direct connection URL for migrations and drizzle-kit.
 *
 * Falls back to the runtime URL so a single-URL setup still works, but that
 * fallback is deliberately NOT silent in the mode it produces: `getDrizzleDb`
 * re-checks the mode and refuses the transaction pooler for a process that
 * needs session state, so a missing direct URL fails with an explanation
 * rather than a hang.
 */
export function getDirectDatabaseUrl(): string {
  const direct = optional("SUPABASE_DB_URL_DIRECT");
  if (direct) return normalizeSupavisorUrl(direct);
  return getRuntimeDatabaseUrl();
}

/** Connection mode of the runtime URL. */
export function getRuntimeConnectionMode(): ConnectionMode {
  return classifyConnection(getRuntimeDatabaseUrl());
}

/** Connection mode of the migrations/direct URL. */
export function getDirectConnectionMode(): ConnectionMode {
  return classifyConnection(getDirectDatabaseUrl());
}

/**
 * True on hosts that fan out into many short-lived instances instead of one
 * long-lived Node process (Vercel Functions, AWS Lambda). The connection budget
 * math is completely different there: every warm instance owns its own pool, so
 * the per-process ceiling has to be small or the database pooler hits its
 * client limit under normal traffic.
 */
export function isServerlessRuntime(): boolean {
  return process.env.VERCEL === "1" || Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);
}

/**
 * Pool ceiling per process. Overridable because the right number depends on how
 * many app instances exist, and Supabase's own guidance is that
 * (direct + Supavisor backend + PgBouncer backend) connections must sum to
 * below the Postgres max_connections.
 *
 * Serverless (Vercel/Lambda): 1. Each instance serves one request at a time and
 * the connection is idle-closed quickly, so a bigger pool only multiplies the
 * client count against the pooler's limit (Supabase's session pooler allows 15
 * by default) without adding throughput.
 *
 * Long-lived server: 5. A burst of concurrent route handlers cannot multiply
 * out past the database's budget.
 */
export function getMaxPoolConnections(): number {
  const raw = optional("SUPABASE_DB_MAX_CONNECTIONS");
  if (!raw) return isServerlessRuntime() ? 1 : 5;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(
      `Invalid environment variable SUPABASE_DB_MAX_CONNECTIONS: expected a positive integer, ` +
        `got "${raw}". Every app instance opens up to this many Postgres connections, and the ` +
        `sum across instances must stay below the database's max_connections.`,
    );
  }
  return parsed;
}

/**
 * TLS mode for the Postgres client. `require` is the default and what Supabase
 * needs: every hosted Supabase endpoint speaks TLS, so a plaintext connection
 * would fail anyway. `disable` exists ONLY for a local server that has no
 * certificate (a disposable rehearsal cluster); it is never valid for a hosted
 * host, which is why it is a separate env var and not inferred from the URL.
 *
 * An unknown value throws, same rule as `DB_DRIVER`: a typo must not silently
 * downgrade the transport.
 */
export type PostgresSslMode = "require" | "disable" | "prefer";

export function getPostgresSslMode(): PostgresSslMode {
  const raw = optional("SUPABASE_DB_SSL");
  if (!raw) return "require";
  const value = raw.trim().toLowerCase();
  if (value === "require" || value === "disable" || value === "prefer") return value;
  throw new Error(
    `Invalid environment variable SUPABASE_DB_SSL: expected "require", "prefer" or "disable", ` +
      `got "${raw}". Hosted Supabase always requires TLS; "disable" is only for a local ` +
      `Postgres with no certificate.`,
  );
}

/**
 * Optional server-side statement timeout, in milliseconds.
 *
 * Unset means "no timeout", which is Postgres' own default: the data-copy and
 * parity scripts issue full-table scans that legitimately take minutes, and a
 * blanket default would abort them. The app deployment SHOULD set it (30_000 is
 * a reasonable value) so a runaway query cannot hold a pooled connection
 * forever. `0` disables it explicitly.
 */
export function getStatementTimeoutMs(): number | null {
  const raw = optional("SUPABASE_DB_STATEMENT_TIMEOUT_MS");
  if (!raw) return null;
  // `Number`, not `parseInt`: "30000abc" and "1.5" must be rejected, not
  // silently truncated into a valid-looking timeout.
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(
      `Invalid environment variable SUPABASE_DB_STATEMENT_TIMEOUT_MS: expected a non-negative ` +
        `integer (milliseconds), got "${raw}".`,
    );
  }
  return parsed === 0 ? null : parsed;
}
