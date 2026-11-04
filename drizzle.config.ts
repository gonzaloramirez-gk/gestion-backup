import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "drizzle-kit";

import { TRACKER_SCHEMA } from "./lib/db/env";

// Minimal .env.local loader (no extra deps): drizzle-kit does not read
// .env.local by itself, and only env var NAMES are referenced here.
function loadLocalEnv(): void {
  const file = join(process.cwd(), ".env.local");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const i = trimmed.indexOf("=");
    if (i === -1) continue;
    const key = trimmed.slice(0, i).trim();
    if (process.env[key] !== undefined) continue;
    process.env[key] = trimmed
      .slice(i + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
}

loadLocalEnv();

// Migrations and drizzle-kit talk to Postgres DIRECTLY, never through the
// pooler: Supabase documents direct connections as the right choice for
// migrations because the pooler does not preserve session state between
// transactions (advisory locks, multi-statement DDL, session `SET`). This is
// the URL used to create the schema, so an indirect or pooled connection here
// is the difference between a migration that completes and one that hangs with
// no output.
const command = process.argv[2] ?? "";
// `generate` and `check` never open a connection: they diff the schema files
// against the migration folder. Requiring a real URL there would make CI (and a
// local drift check) impossible without production secrets, so an explicit
// offline placeholder is used instead. Every command that DOES connect
// (`migrate`, `push`, `pull`, `studio`) still refuses to run without one.
const offline = command === "generate" || command === "check";
const url =
  process.env.SUPABASE_DB_URL_DIRECT ||
  process.env.SUPABASE_DB_URL ||
  process.env.DATABASE_URL ||
  (offline ? "postgres://offline@localhost:5432/offline" : "");
if (!url) {
  throw new Error(
    "Missing SUPABASE_DB_URL_DIRECT (preferred: direct connection for migrations) or " +
      "SUPABASE_DB_URL / DATABASE_URL. Expected in .env.local or the shell; see .env.example.",
  );
}

export default defineConfig({
  schema: "./lib/db/drizzle-schema.ts",
  // Overridable so the drift guard can generate into a temp copy instead of
  // mutating the real migration folder.
  out: process.env.DRIZZLE_OUT ?? "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url },
  // WHY schemaFilter EXISTS EVEN THOUGH `generate` IGNORES IT
  // Per the drizzle-kit docs, `schemaFilter` / `tablesFilter` are applied by
  // `push` and `pull` ONLY. `generate` diffs the schema files against the
  // migration folder and never consults a live database, so the filter cannot
  // affect what `generate` emits — which is exactly why it is safe to add.
  //
  // What it buys: the migration history in ./drizzle is derived from
  // drizzle-schema.ts and contains nothing but `tracker` objects, but `push`
  // and `pull` DO inspect the real database, and this project does not own the
  // whole database. Without the filter, `drizzle-kit push` would consider the
  // platform's own `public.*` tables in scope and could drop or rewrite objects
  // that belong to the host platform. With `schemaFilter: ["tracker"]`, only
  // the tracker schema is in scope for those commands.
  schemaFilter: [TRACKER_SCHEMA],
  // The migrations bookkeeping table (`drizzle.__drizzle_migrations`, or the
  // name below) is created in the `drizzle` schema by DEFAULT, per the docs,
  // and NOT in `public`. Stated explicitly here so the location is a decision
  // rather than a default that shifts between drizzle-kit versions — and so it
  // sits next to the tracker schema instead of silently landing in a
  // third namespace.
  migrations: {
    table: "drizzle_migrations",
    schema: TRACKER_SCHEMA,
  },
});
