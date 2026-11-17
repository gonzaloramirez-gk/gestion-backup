/**
 * SQL namespace boundary tripwire (migration: libsql/Turso -> Supabase/Postgres).
 *
 * WHY THIS FILE EXISTS
 * Tracker tables live in the `tracker` Postgres schema, and there are two
 * completely different ways this codebase reaches them:
 *
 *   1. Drizzle repos (lib/db/repos/*-drizzle.ts) reference the table objects
 *      imported from lib/db/drizzle-schema.ts. Drizzle always emits them
 *      fully qualified, so those queries can never be ambiguous: "tracker"."tasks".
 *   2. Raw SQL — the `sql` templates and the 66 `supabase:` dialect variants in
 *      lib/db/query-switch.ts, plus the ad-hoc statements in lib/services,
 *      lib/actions and lib/domain. These write BARE table names (`FROM tasks`),
 *      which Postgres resolves through `search_path`.
 *
 * Nothing keeps those two halves honest. lib/db/drizzle.ts pins `search_path`
 * to `tracker` in the connection startup packet, so today they agree. But the
 * agreement is a PROPERTY OF THE CONNECTION STRING, not of the code, and it
 * fails silently: if the search_path were ever wrong, unset, or lost, every
 * one of those ~65 raw SQL sites would resolve to `public`, read EMPTY tables
 * (or fail with "relation does not exist"), and write into objects this project
 * does not own. No error, no test failure, no type error — just an app that
 * believes it saved a task and did not.
 *
 * The existing tripwire (tests/db-driver-boundaries.test.ts) cannot see this.
 * It inspects IMPORT specifiers, and every one of these modules imports
 * correctly. The failure is in the SQL TEXT, and nothing was reading it.
 *
 * THE RULES ENFORCED
 * R1. Every table referenced by raw SQL in lib/ must exist in the Drizzle
 *     schema's TABLE_NAMES. A raw SQL query naming a table the Postgres schema
 *     does not declare is either a typo or a table that exists only on SQLite:
 *     under DB_DRIVER=supabase it becomes `relation does not exist` at runtime,
 *     with the same silence as above.
 * R2. Raw SQL must NOT hardcode any schema qualifier. A qualified
 *     `public.tasks` is always wrong here (wrong namespace) and a hardcoded
 *     `tracker.tasks` is wrong in a subtler way: it silently opts that one
 *     statement out of the connection's search_path, so it keeps working after
 *     a namespace change while its 64 unqualified siblings break. Raw SQL stays
 *     unqualified on purpose, and this asserts that.
 * R3. The connection layer's search_path target and the schema the tables are
 *     declared in must be the same string. These are two separate declarations
 *     (a table declaration and a connection parameter); if they drift, every
 *     raw SQL site in the codebase silently targets the wrong schema.
 *
 * HOW THE SCAN WORKS (no hand-maintained file or table list)
 * 1. Every `.ts`/`.tsx` under lib/ is read from disk on each run, so a new
 *    module is covered the moment it is added.
 * 2. Comments are blanked first (preserving newlines, so reported line numbers
 *    stay correct). Without this, English prose in a doc comment containing the
 *    word "from" followed by a word reads as a table reference — which is how
 *    a naive version of this test produced 140 hits, 75 of them nonsense.
 * 3. String literals are extracted from what remains: single-quoted,
 *    double-quoted, and template literals. That is where the SQL lives, in
 *    both the plain `SqlInput` strings and the `{ libsql, supabase }` pairs.
 * 4. A literal counts as a SQL STATEMENT only if it has statement structure
 *    (`SELECT ... FROM`, `INSERT INTO`, `DELETE FROM`, `UPDATE <t> SET`, or a
 *    leading `WITH`). Bare fragments and ordinary strings are not scanned, so
 *    a config value that happens to contain the word "from" is not a false
 *    positive.
 * 5. Table references are read from the four positions that actually introduce
 *    a relation: FROM, JOIN, INTO, UPDATE. `UPDATE SET` is excluded because
 *    SET is the assignment keyword, not a table.
 */
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative, resolve, dirname } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

import { TABLE_NAMES, tracker } from "@/lib/db/drizzle-schema"
import { TRACKER_SCHEMA } from "@/lib/db/env"

/** Repo root, derived from this file's own location (never cwd-dependent). */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/** Repo-relative, forward-slash form of an absolute path inside the repo. */
function repoRelative(abs: string): string {
  return relative(REPO_ROOT, abs).split(/\\/g).join("/")
}

/** Recursively collect `.ts`/`.tsx` under `lib/`, skipping dotted dirs. */
function collectSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue
    const abs = join(dir, entry)
    if (statSync(abs).isDirectory()) collectSources(abs, out)
    else if (/\.tsx?$/.test(entry)) out.push(abs)
  }
  return out
}

/** Blanks comments without shifting line numbers, so hits report true lines. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "")
}

/** Every single-quoted, double-quoted and template literal in a source file. */
const LITERALS = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g

/**
 * True when a literal has SQL STATEMENT structure.
 *
 * A looser "contains SELECT/INSERT/UPDATE" test is not enough: it accepts
 * ordinary strings that merely mention those words, and it accepts
 * `ON CONFLICT ... DO UPDATE SET ...` on its own, which has no table at all.
 * Requiring the verb/relation pairing below is what keeps the scan precise
 * enough to assert on the result.
 */
function isSqlStatement(body: string): boolean {
  return (
    /\bSELECT\b[\s\S]*\bFROM\b/i.test(body) ||
    /\bINSERT\s+INTO\b/i.test(body) ||
    /\bDELETE\s+FROM\b/i.test(body) ||
    /\bUPDATE\s+[a-z_][a-z0-9_.]*\s+SET\b/i.test(body) ||
    /^\s*WITH\b/i.test(body)
  )
}

/**
 * A relation reference, with the schema qualifier captured separately.
 *
 * FROM/JOIN/INTO/UPDATE are the four positions that introduce a relation.
 * `IF NOT EXISTS` / `ONLY` are tolerated so DDL in a template does not shift
 * the capture. The qualifier group is the load-bearing part: it is what R2
 * inspects, and it must be captured BEFORE the table name or the schema would
 * be swallowed as the table.
 */
const TABLE_REF =
  /\b(FROM|JOIN|INTO|UPDATE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:ONLY\s+)?(?:([a-z_][a-z0-9_]*)\.)?([a-z_][a-z0-9_]*)/gi

type Reference = {
  /** Repo-relative file the statement was found in. */
  file: string
  /** 1-based line number of the statement. */
  line: number
  /** Lowercased table name, or `null` when only a qualifier was present. */
  table: string
  /** Lowercased hardcoded schema qualifier, or undefined when unqualified. */
  qualifier?: string
}

const KNOWN_TABLES = new Set<string>(TABLE_NAMES)

/**
 * Tablas que existen SOLO en la base libsql (Turso) y no en el schema Postgres.
 *
 * `initiative_deliveries` se retiró del schema del tracker: el crudo se lee de
 * la RPC de la plataforma. Los archivos listados son la implementación libsql
 * (el camino vivo en Turso), que sigue usando la tabla; bajo `DB_DRIVER=supabase`
 * no se ejecutan. La regla sigue siendo estricta: si la tabla aparece en
 * CUALQUIER otro archivo, R1 falla.
 */
const LIBSQL_ONLY_TABLES = new Map<string, readonly string[]>([
  [
    "initiative_deliveries",
    [
      "lib/db/repos/initiatives.ts",
      "lib/db/repos/tasks.ts",
      "lib/db/repos/rpc-links.ts",
      "lib/db/backfill-delivery-daily.ts",
      "lib/db/backfill-initiative-metrics.ts",
    ],
  ],
  [
    "initiative_daily_gap_stats",
    [
      "lib/db/repos/initiatives.ts",
      "lib/db/backfill-initiative-metrics.ts",
    ],
  ],
  [
    "initiative_delivery_daily_meta",
    [
      "lib/db/backfill-delivery-daily.ts",
      "lib/db/backfill-initiative-metrics.ts",
      "lib/db/backfill-sheet-user-time.ts",
    ],
  ],
  ["initiative_delivery_projection_dirty", ["lib/db/repos/initiatives.ts"]],
])

/**
 * Objects that deliberately live OUTSIDE the `tracker` schema.
 *
 * `public.get_task_times_from_schema` is the HOST PLATFORM's RPC, owned by the
 * other team and marked SECURITY DEFINER. The tracker reads it exactly where it
 * lives; `search_path` is pinned to `tracker` alone, so an unqualified call
 * would not resolve at all. This is the only cross-schema call allowed:
 * anything else in `public` still fails R1 (unknown relation) and R2 (hardcoded
 * qualifier).
 *
 * Key: object name, lowercase. Value: the schema it legitimately lives in.
 */
const PLATFORM_OBJECTS = new Map<string, string>([
  ["get_task_times_from_schema", "public"],
  // `auth_custom.ausencias` es la tabla que consume la plataforma externa y
  // el tracker es su ÚNICO escritor (migración 121, lib/db/repos/ausencias.ts).
  // No es una tabla del tracker: no se declara en drizzle-schema a propósito,
  // para que un `drizzle-kit push/migrate` nunca intente crearla o alterarla.
  ["ausencias", "auth_custom"],
  ["profiles", "auth_custom"],
])

function scanFile(abs: string): Reference[] {
  const source = stripComments(readFileSync(abs, "utf8"))
  const file = repoRelative(abs)
  const refs: Reference[] = []
  for (const match of source.matchAll(LITERALS)) {
    const body = match[1] ?? match[2] ?? match[3] ?? ""
    if (!isSqlStatement(body)) continue
    // Line of the literal's first character, for an actionable failure message.
    const line = source.slice(0, match.index).split("\n").length
    for (const ref of body.matchAll(TABLE_REF)) {
      const keyword = ref[1].toUpperCase()
      const qualifier = ref[2]?.toLowerCase()
      const table = ref[3].toLowerCase()
      // `ON CONFLICT (...) DO UPDATE SET x = ...` — SET is the assignment
      // keyword that follows UPDATE, not a relation.
      // `FOR UPDATE [OF ...] [NOWAIT | SKIP LOCKED]` — a row-lock clause, not
      // an UPDATE statement: the word after it is OF/SKIP/NOWAIT, never a table.
      const before = body.slice(0, ref.index ?? 0)
      if (keyword === "UPDATE" && (table === "set" || /\bFOR\s*$/i.test(before))) continue
      // `FROM jsonb_to_recordset(...)` / `FROM unnest(...)` son funciones de
      // tabla, no relaciones: no viven en el schema y no deben validarse.
      const after = body.slice((ref.index ?? 0) + ref[0].length)
      if (/^\s*\(/.test(after)) continue
      refs.push(qualifier ? { file, line, table, qualifier } : { file, line, table })
    }
  }
  return refs
}

const files = collectSources(join(REPO_ROOT, "lib"))
const allRefs = files.flatMap(scanFile)

/** Unique tables referenced by raw SQL, regardless of how often. */
const referenced = [...new Set(allRefs.map((r) => r.table))].sort()

/** Unique hardcoded schema qualifiers found in raw SQL, minus allowed platform calls. */
const qualifiers = [
  ...new Set(
    allRefs
      .filter((r) => !(r.qualifier && PLATFORM_OBJECTS.get(r.table) === r.qualifier))
      .map((r) => r.qualifier)
      .filter((q): q is string => Boolean(q)),
  ),
].sort()

/** { qualifier -> example call site }, for the failure message. */
const qualifierExamples = new Map<string, Reference>()
for (const ref of allRefs) {
  if (ref.qualifier && !qualifierExamples.has(ref.qualifier)) {
    qualifierExamples.set(ref.qualifier, ref)
  }
}

describe("raw SQL namespace boundaries", () => {
  it("scans a non-trivial raw SQL surface, so the rules below are not vacuous", () => {
    // Guards against the scan silently matching nothing after a refactor:
    // an empty scan passes R1 and R2 trivially and protects nothing. The floor
    // is well below the real count (65) and above a single query.
    assert.ok(
      referenced.length >= 40,
      `expected raw SQL to reference many tables, found ${referenced.length}. ` +
        `The extractor in this test has probably stopped matching; a scan that ` +
        `finds nothing would make every assertion below pass without checking.`,
    )
    assert.ok(
      allRefs.length >= referenced.length,
      "every distinct table must have at least one call site",
    )
  })

  it("references only tables the Drizzle schema declares", () => {
    const unknown = referenced.filter((table) => {
      if (KNOWN_TABLES.has(table) || PLATFORM_OBJECTS.has(table)) return false
      const allowedFiles = LIBSQL_ONLY_TABLES.get(table)
      if (!allowedFiles) return true
      const refs = allRefs.filter((ref) => ref.table === table)
      return !refs.every((ref) => allowedFiles.includes(ref.file))
    })
    assert.deepEqual(
      unknown,
      [],
      `raw SQL references tables that are NOT declared in lib/db/drizzle-schema.ts. ` +
        `Under DB_DRIVER=supabase each of these raises "relation does not exist" ` +
        `at runtime and nothing else in the suite would catch it. Either declare ` +
        `the table in the Postgres schema or fix the SQL name. Found: ${unknown.join(", ")}`,
    )
  })

  it("never hardcodes a schema qualifier in raw SQL", () => {
    const offenders = qualifiers.map((q) => {
      const example = qualifierExamples.get(q)!
      return `${example.file}:${example.line} (${q}.<table>)`
    })
    assert.deepEqual(
      qualifiers,
      [],
      `raw SQL must leave table names UNQUALIFIED so they resolve through the ` +
        `connection's search_path (pinned to "${TRACKER_SCHEMA}" in ` +
        `lib/db/drizzle.ts). A "public." qualifier points at the wrong namespace; ` +
        `a hardcoded "${TRACKER_SCHEMA}." qualifier silently opts that one statement ` +
        `out of search_path, so it survives a namespace change while every ` +
        `unqualified sibling breaks. Offending sites: ${offenders.join("; ")}`,
    )
  })

  it("agrees with the connection layer on the schema name", () => {
    // Two independent declarations: the tables are built from `tracker`, and the
    // connection pins `search_path` from env.ts. If they drift, every raw SQL
    // site in the codebase targets a schema that may not exist.
    assert.equal(
      tracker.schemaName,
      TRACKER_SCHEMA,
      `lib/db/drizzle-schema.ts declares tables in "${tracker.schemaName}" but ` +
        `lib/db/env.ts pins search_path to "${TRACKER_SCHEMA}". The Drizzle repos ` +
        `and the raw SQL would resolve to different schemas.`,
    )
  })

  it("declares every table in the tracker schema, not the default one", () => {
    // Belt-and-braces on the actual intent: no table may sit outside `tracker`.
    // Postgres resolves an unqualified name through search_path, so a table in
    // `public` would be invisible to the connection AND collide with the host
    // platform's own objects.
    const source = readFileSync(join(REPO_ROOT, "lib/db/drizzle-schema.ts"), "utf8")
    const bare = [...source.matchAll(/=\s*pgTable\(/g)]
    assert.deepEqual(
      bare.length,
      0,
      `found ${bare.length} pgTable(...) declaration(s) in lib/db/drizzle-schema.ts. ` +
        `Every table must be declared as ${TRACKER_SCHEMA}.table(...) so it lands in ` +
        `the ${TRACKER_SCHEMA} schema instead of the default public one.`,
    )
  })
})
