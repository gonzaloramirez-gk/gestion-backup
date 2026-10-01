/**
 * DB driver boundary tripwire (migration: libsql/Turso -> Supabase/Postgres).
 *
 * WHY THIS FILE EXISTS
 * The cutover is only half-done, and the failure mode of the second half is
 * SILENT. With `DB_DRIVER=supabase` the app is supposed to read and write ONLY
 * Postgres. But nothing in the type system, in `tsc`, or in `npm test` stops a
 * module from importing a raw libsql repo directly: a `import { x } from
 * "@/lib/db/repos/tasks"` compiles fine, passes every existing test (the suite
 * runs on libsql — `tests/helpers/db.ts` forces a temp SQLite file and
 * `DB_DRIVER` is never set), and then quietly reads/writes Turso while the
 * operator believes they are on Supabase. That is split-brain: two databases,
 * one app, no error message. It was already happening for a dozen call sites
 * when this file was written.
 *
 * So the invariant has to be enforced by something that runs in the normal
 * suite, on every change, with no database access at all. That is this test.
 *
 * THE RULE
 * No module may reach the libsql engine except through the switch layer.
 * Concretely, for every `.ts`/`.tsx` file under `lib/`, `app/` and
 * `components/`, a RUNTIME import is a violation when it targets:
 *   - `lib/db/query` or `lib/db/connection` (the engine itself), or
 *   - `lib/db/repos/X` where X is neither `X-switch` nor `X-drizzle`
 *     (i.e. the raw libsql repo for domain X).
 *
 * HOW THE SCAN WORKS (no hand-maintained file list)
 * 1. Every `.ts`/`.tsx` under `lib/`, `app/`, `components/` is read from disk
 *    on each run, so a new file is covered the moment it is added.
 * 2. Import specifiers are extracted from static `import`/`export ... from`
 *    statements, bare side-effect imports, and dynamic `import("...")` calls —
 *    the last one matters because every switch facade dispatches through
 *    `await import("./X-drizzle")`, and a hand-rolled `require`-style scanner
 *    would miss exactly the code shape this migration is built on.
 * 3. Each specifier is resolved to a repo-relative path: `@/x` maps through the
 *    tsconfig `paths` alias (`@/* -> ./*`), `./x` / `../x` resolve against the
 *    importing file's directory. Both are normalized to forward slashes.
 * 4. Module ROLES are derived, not listed:
 *      - switch layer = `lib/db/query-switch.ts` + `lib/db/repos/*-switch.ts`
 *        (bridging to libsql is their entire job),
 *      - Postgres layer = `lib/db/repos/*-drizzle.ts`,
 *      - engine = `lib/db/query.ts`, `lib/db/connection.ts`, and any
 *        `lib/db/repos/X.ts` that is neither a switch nor a Drizzle module AND
 *        transitively reaches the engine over runtime imports. That
 *        reachability test is what keeps DB-free modules such as
 *        `lib/db/repos/normalize-row.ts` (a pure timestamptz normalizer) from
 *        being mistaken for engine code, with no name hardcoded.
 * 5. `import type` — and `import { type A, type B }`, including inline `type`
 *    modifiers mixed with values — is NOT a violation. Types are erased at
 *    compile time, so they create no runtime edge to the engine. The switch and
 *    Drizzle facades re-export their sibling's domain types this way by design.
 *
 * THE ALLOWLIST IS A TO-DO LIST, NOT A LOOPHOLE
 * KNOWN_EXCEPTIONS below is the honest inventory of what still reaches libsql
 * outside the switch layer. Every entry carries a one-line justification naming
 * WHY it is still here, and each one is asserted to still be real: if a call
 * site is fixed, its entry goes STALE and the test fails until the entry is
 * removed. A stale-tolerant list is how boundary tests die. The test prints the
 * count and the per-category breakdown on every run so the list cannot quietly
 * grow.
 *
 * When you fix a call site, delete its allowlist entry in the same commit.
 */
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

/** Repo root, derived from this file's own location (never cwd-dependent). */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/** Source roots under scan. Anything a browser/server module can import lives here. */
const SCAN_ROOTS = ["lib", "app", "components"] as const

/** Repo-relative, forward-slash form of an absolute path inside the repo. */
function repoRelative(abs: string): string {
  return relative(REPO_ROOT, abs).split(/\\/g).join("/")
}

/** Recursively collect `.ts`/`.tsx` files, skipping dotted and vendor dirs. */
function collectSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue
    const abs = join(dir, entry)
    if (statSync(abs).isDirectory()) collectSources(abs, out)
    else if (/\.tsx?$/.test(entry)) out.push(abs)
  }
  return out
}

/** One resolved import edge, already classified. */
type Edge = {
  /** Repo-relative importer WITHOUT extension, e.g. `lib/services/gap-excess`. */
  from: string
  /** Repo-relative importer WITH extension, for human-readable output. */
  fromFile: string
  /** Repo-relative target WITHOUT extension, e.g. `lib/db/repos/tasks`. */
  to: string
  /** 1-based line of the import statement. */
  line: number
}

/** Extract the `from "spec"` clause of a static import/export statement. */
const STATIC_RE = /^[ \t]*(?:import|export)\b([\s\S]*?)\bfrom[ \t]*["']([^"']+)["']/gm
/** Bare side-effect import: `import "./x"`. */
const BARE_RE = /^[ \t]*import[ \t]*["']([^"']+)["']/gm
/** Dynamic import: `import("./x")`. Always a runtime edge. */
const DYNAMIC_RE = /\bimport[ \t]*\([ \t]*["']([^"']+)["'][ \t]*\)/g

/**
 * True when every binding in a static import/export clause is type-only.
 *
 * Handles `import type {...}`, `export type {...}`, and INLINE modifiers such
 * as `import { type A, type B as C }` — which is how the facades and Drizzle
 * repos re-export domain types. A clause that mixes `type` and value bindings
 * (`{ type A, b }`) is a runtime edge and returns false.
 */
function isTypeOnlyClause(clause: string): boolean {
  const trimmed = clause.trim()
  if (trimmed === "") return false
  // `import type X from` / `export type {..} from`
  if (/^type[\s{*]/.test(trimmed)) return true
  const braces = trimmed.match(/\{([\s\S]*)\}/)
  if (!braces) return false
  // Remove every inline `type` modifier (with optional `as` alias); if nothing
  // but whitespace and separators is left, every binding was type-only.
  const withoutTypeModifiers = braces[1].replace(/\btype\s+[$\w]+\s*(?:as\s+[$\w]+\s*)?/g, "")
  return withoutTypeModifiers.replace(/[\s,]/g, "") === ""
}

/** Resolve an import specifier to a repo-relative, extension-less path. */
function resolveSpecifier(spec: string, importerDir: string): string | null {
  let base: string
  if (spec.startsWith("@/")) base = join(REPO_ROOT, spec.slice(2))
  else if (spec.startsWith("./") || spec.startsWith("../")) base = resolve(importerDir, spec)
  else return null // bare package specifier: node_modules, never our engine
  const rel = repoRelative(base).replace(/\.tsx?$/, "")
  return rel.startsWith("..") ? null : rel
}

const ENGINE_QUERY = "lib/db/query"
const ENGINE_CONNECTION = "lib/db/connection"
const REPOS_PREFIX = "lib/db/repos/"

/** True for the switch layer: the ONLY sanctioned bridge to libsql. */
function isSwitchLayer(mod: string): boolean {
  return (
    mod === "lib/db/query-switch" ||
    mod === "lib/db/driver" ||
    new RegExp(`^${REPOS_PREFIX}[^/]+-switch$`).test(mod)
  )
}

/** True for a raw `lib/db/repos/X` module (not a switch, not a Drizzle repo). */
function isRepoModule(mod: string): boolean {
  if (!mod.startsWith(REPOS_PREFIX)) return false
  const name = mod.slice(REPOS_PREFIX.length)
  return !name.endsWith("-switch") && !name.endsWith("-drizzle")
}

/** Read every source file and resolve its runtime import edges. */
function readRuntimeEdges(): Edge[] {
  const edges: Edge[] = []
  for (const root of SCAN_ROOTS) {
    for (const abs of collectSources(join(REPO_ROOT, root))) {
      const fromFile = repoRelative(abs)
      const from = fromFile.replace(/\.tsx?$/, "")
      const source = readFileSync(abs, "utf8")
      const importerDir = dirname(abs)
      const add = (spec: string, typeOnly: boolean, index: number) => {
        if (typeOnly) return
        const to = resolveSpecifier(spec, importerDir)
        if (to === null) return
        edges.push({ from, fromFile, to, line: source.slice(0, index).split("\n").length })
      }
      for (const match of source.matchAll(STATIC_RE)) {
        add(match[2]!, isTypeOnlyClause(match[1]!), match.index)
      }
      for (const match of source.matchAll(BARE_RE)) add(match[1]!, false, match.index)
      for (const match of source.matchAll(DYNAMIC_RE)) add(match[1]!, false, match.index)
    }
  }
  return edges
}

const EDGES = readRuntimeEdges()

/** Outgoing runtime edges per module, for reachability. */
const ADJACENCY = new Map<string, string[]>()
for (const edge of EDGES) {
  ADJACENCY.set(edge.from, [...(ADJACENCY.get(edge.from) ?? []), edge.to])
}

/**
 * True when `module` reaches the libsql engine over runtime imports.
 * Used to decide whether a raw `repos/X` module IS engine code, without
 * hardcoding any module name.
 */
function reachesEngine(mod: string, seen = new Set<string>()): boolean {
  if (seen.has(mod)) return false
  seen.add(mod)
  if (mod === ENGINE_QUERY || mod === ENGINE_CONNECTION) return true
  return (ADJACENCY.get(mod) ?? []).some((next) => reachesEngine(next, seen))
}

/** Every module that IS libsql engine code. */
const ENGINE_MODULES = (() => {
  const engines = new Set<string>([ENGINE_QUERY, ENGINE_CONNECTION])
  for (const mod of ADJACENCY.keys()) {
    if (isRepoModule(mod) && reachesEngine(mod)) engines.add(mod)
  }
  return engines
})()

/**
 * The boundary crossings that exist today, each with the reason it is still
 * here. Keys are `<importer> -> <target>`, both repo-relative and
 * extension-less. Deleting an entry here is how you assert you fixed a call
 * site; leaving one behind after fixing it fails the "no stale entries" test.
 */
const KNOWN_EXCEPTIONS: Record<string, string> = {
  // --- app/ surfaces still calling raw libsql repos whose facade already
  // --- routes on the driver. Split-brain today: these read Turso under
  // --- DB_DRIVER=supabase.
  "app/pm/matcheadores/page.tsx -> lib/db/repos/members":
    "bypass: members-switch.ts already dispatches — import it instead.",
  "app/pm/matcheadores/page.tsx -> lib/db/repos/timeoff":
    "bypass: timeoff-switch.ts already dispatches — import it instead.",
  "app/pm/matcheadores/[personId]/page.tsx -> lib/db/repos/login-logs":
    "bypass: login-logs-switch.ts already dispatches — import it instead.",
  "app/pm/matcheadores/[personId]/page.tsx -> lib/db/repos/members":
    "bypass: members-switch.ts already dispatches — import it instead.",
  "app/pm/matcheadores/[personId]/page.tsx -> lib/db/repos/people":
    "bypass: people-switch.ts already dispatches — import it instead.",
  "app/pm/matcheadores/[personId]/page.tsx -> lib/db/repos/timeoff":
    "bypass: timeoff-switch.ts already dispatches — import it instead.",
  "app/pm/matcheadores/[personId]/page.tsx -> lib/db/repos/users":
    "bypass: users-switch.ts already dispatches — import it instead.",

  // --- lib/actions/ ---
  "lib/actions/seguimiento-prefs.ts -> lib/db/repos/users":
    "bypass: users-switch.ts already dispatches (getUserById) — import it instead.",
  "lib/actions/seguimiento-prefs.ts -> lib/db/repos/seguimiento-prefs":
    "no-facade: seguimiento-prefs.ts has no *-switch.ts; Slice 3b must add the facade.",

  // --- app/ surfaces with no facade to migrate to yet ---
  "app/pm/seguimiento/page.tsx -> lib/db/repos/seguimiento-prefs":
    "no-facade: seguimiento-prefs.ts has no *-switch.ts; Slice 3b must add the facade.",
  "app/seguimiento/page.tsx -> lib/db/repos/seguimiento-prefs":
    "no-facade: seguimiento-prefs.ts has no *-switch.ts; Slice 3b must add the facade.",

  // --- lib/services/ calling raw libsql repos whose facade already routes ---
  "lib/services/baches-metrics.ts -> lib/db/repos/gap-justifications":
    "shared-symbol: imports only isSupabaseTaskId (a pure id helper); move it to a DB-free module.",
  "lib/services/gap-window-net.ts -> lib/db/repos/gap-justifications":
    "shared-symbol: imports only isSupabaseTaskId (a pure id helper), same as baches-metrics; move it to a DB-free module.",
  "lib/services/baches-metrics.ts -> lib/db/repos/initiative-metrics":
    "no-facade: initiative-metrics.ts has no *-switch.ts; Slice 3b must port the reader.",
  "lib/services/baches-metrics.ts -> lib/db/repos/members":
    "bypass: members-switch.ts already dispatches (listMembersGlobalWithPerson) — import it instead.",
  "lib/services/gap-excess.ts -> lib/db/repos/initiatives":
    "bypass: initiatives-switch.ts already dispatches — import it instead.",
  "lib/services/gap-excess.ts -> lib/db/repos/rpc-links":
    "bypass: rpc-links-switch.ts already dispatches (preloadRpcMatches) — import it instead.",
  "lib/services/gap-excess.ts -> lib/db/repos/task-sheets":
    "bypass: task-sheets-switch.ts already dispatches — import it instead.",
  "lib/services/initiative-metrics.ts -> lib/db/repos/initiative-metrics":
    "no-facade: initiative-metrics.ts has no *-switch.ts; Slice 3b must port the reader.",
  "lib/services/initiative-metrics.ts -> lib/db/repos/initiatives":
    "bypass: initiatives-switch.ts already dispatches — import it instead.",
  "lib/services/initiative-metrics.ts -> lib/db/repos/task-sheets":
    "bypass: task-sheets-switch.ts already dispatches (listDoneStatsByTask) — import it instead.",
  "lib/services/seguimiento.ts -> lib/db/repos/rpc-links":
    "bypass: rpc-links-switch.ts already dispatches — import it instead.",
  "lib/services/sheet-range-report.ts -> lib/db/repos/gap-justifications":
    "bypass: gap-justifications-switch.ts already dispatches — import it instead.",
  "lib/services/sheet-range-report.ts -> lib/db/repos/holidays":
    "bypass: holidays-switch.ts already dispatches — import it instead.",
  "lib/services/task-sheets.ts -> lib/db/repos/gap-excess-buckets":
    "no-facade: gap-excess-buckets.ts has no *-switch.ts; Slice 3b must add the facade.",
  "lib/services/ingest-intake.ts -> lib/db/repos/ingest-jobs":
    "no-facade: ingest-jobs.ts has no *-switch.ts; Slice 3b must port the ingest queue.",

  // --- lib/db/ infrastructure that IS the libsql read path ---
  "lib/db/read-cache.ts -> lib/db/query":
    "libsql-infra: getWriteVersion() is the in-process write counter, not a DB read.",
  "lib/db/read-cache.ts -> lib/db/repos/tasks":
    "libsql-infra: getDataVersion() builds the Turso cache key; Slice 3b must key it per driver.",

  // --- Postgres layer re-exporting a DB-free symbol from its libsql sibling.
  // --- No DB call, but the libsql module enters the runtime graph; Slice 3b
  // --- should move the shared symbol into a module that imports no engine.
  "lib/db/repos/daily-guardia-drizzle.ts -> lib/db/repos/daily-guardia":
    "shared-symbol: re-exports hashFunFact (pure), not a DB call.",
  "lib/db/repos/gap-justifications-drizzle.ts -> lib/db/repos/gap-justifications":
    "shared-symbol: imports isSupabaseTaskId (pure id helper), not a DB call.",
  "lib/db/repos/initiative-delivery-projection-drizzle.ts -> lib/db/repos/rpc-links":
    "shared-symbol: imports normalizeRpcUsername/rpcEmailOf (pure), not a DB call.",
  "lib/db/repos/initiatives-drizzle.ts -> lib/db/repos/initiatives":
    "shared-symbol: re-exports compareDeliveriesBySubmittedAt (pure), not a DB call.",
  "lib/db/repos/notification-prefs-drizzle.ts -> lib/db/repos/notification-prefs":
    "shared-symbol: imports isTypeEnabled (pure), not a DB call.",
  "lib/db/repos/rpc-links-drizzle.ts -> lib/db/repos/rpc-links":
    "shared-symbol: imports normalizeRpcUsername (pure), not a DB call.",
  "lib/db/repos/supervisor-vacations-drizzle.ts -> lib/db/repos/vacations":
    "shared-symbol: imports the VacationConflictError classes (no DB call).",
  "lib/db/repos/vacation-config-drizzle.ts -> lib/db/repos/vacation-config":
    "shared-symbol: imports VACATION_CONFIG_DEFAULTS (a const), not a DB call.",
  "lib/db/repos/vacations-drizzle.ts -> lib/db/repos/vacations":
    "shared-symbol: imports the VacationConflictError classes (no DB call).",
  "lib/db/repos/weekend-board-drizzle.ts -> lib/db/repos/weekend-board":
    "shared-symbol: imports DEFAULT_BOARD_ID (a const), not a DB call.",
}

/** First word of a justification: the bucket, used for the run summary. */
function categoryOf(justification: string): string {
  const match = justification.match(/^([a-z-]+):/)
  return match?.[1] ?? "unclassified"
}

/** A boundary crossing that is not in the allowlist — the actual failure. */
type Violation = Edge & { key: string }

/** Every runtime import that reaches libsql outside the switch layer. */
const CROSSINGS: Violation[] = EDGES.filter(
  (edge) =>
    // The switch layer bridges to libsql by design; the engine is the engine.
    !isSwitchLayer(edge.from) &&
    !ENGINE_MODULES.has(edge.from) &&
    (ENGINE_MODULES.has(edge.to) ||
      edge.to === ENGINE_QUERY ||
      edge.to === ENGINE_CONNECTION),
).map((edge) => ({ ...edge, key: `${edge.fromFile} -> ${edge.to}` }))

/** Deduplicate: one violation per (importer, target) pair, first line wins. */
const UNIQUE_CROSSINGS = (() => {
  const seen = new Map<string, Violation>()
  for (const crossing of CROSSINGS) {
    if (!seen.has(crossing.key)) seen.set(crossing.key, crossing)
  }
  return [...seen.values()].sort((a, b) => a.key.localeCompare(b.key))
})()

const VIOLATIONS = UNIQUE_CROSSINGS.filter((crossing) => !(crossing.key in KNOWN_EXCEPTIONS))
const STALE_ENTRIES = Object.keys(KNOWN_EXCEPTIONS)
  .filter((key) => !UNIQUE_CROSSINGS.some((crossing) => crossing.key === key))
  .sort()

function formatViolations(violations: Violation[]): string {
  return violations.map((v) => `  ${v.key}  (line ${v.line})`).join("\n")
}

// ---------------------------------------------------------------------------
// Facade entry points that still fall through to libsql
// ---------------------------------------------------------------------------

/**
 * An `export async function` inside `lib/db/repos/*-switch.ts` that never calls
 * `useSupabase()`. It advertises the switched API but always runs libsql, so a
 * caller doing the RIGHT thing (importing the facade) still hits Turso under
 * DB_DRIVER=supabase. This is the quieter half of split-brain: the import graph
 * is clean, so the import-boundary rule above cannot see it.
 */
const SWITCH_FN_RE = /export async function (\w+)\([^)]*\)[^{]*\{([\s\S]*?)\n\}/g

function findUnwiredFacades(): { key: string; line: number }[] {
  const found: { key: string; line: number }[] = []
  for (const abs of collectSources(join(REPO_ROOT, "lib", "db", "repos"))) {
    if (!abs.endsWith("-switch.ts")) continue
    const source = readFileSync(abs, "utf8")
    SWITCH_FN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = SWITCH_FN_RE.exec(source)) !== null) {
      if (/useSupabase\(\)/.test(match[2]!)) continue
      found.push({
        key: `${repoRelative(abs)} :: ${match[1]}`,
        line: source.slice(0, match.index).split("\n").length,
      })
    }
  }
  return found.sort((a, b) => a.key.localeCompare(b.key))
}

/**
 * Facade entry points with no Postgres implementation yet, each naming the
 * Drizzle function Slice 3b has to add (and where). Same discipline as
 * KNOWN_EXCEPTIONS: an entry goes stale — and fails the test — the moment the
 * facade grows its `useSupabase()` branch.
 */
const UNWIRED_FACADES: Record<string, string> = {
  "lib/db/repos/initiatives-switch.ts :: listActiveInitiatives":
    "needs listActiveInitiativesDrizzle in initiatives-drizzle.ts (archived_at IS NULL, name ordering).",
  "lib/db/repos/initiatives-switch.ts :: getInitiativeToleranceSeconds":
    "read already exists as module-private getInitiativeToleranceSecondsDrizzle (initiative-delivery-projection-drizzle.ts); export it.",
  "lib/db/repos/initiatives-switch.ts :: listInitiativeToleranceSeconds":
    "needs listInitiativeToleranceSecondsDrizzle in initiatives-drizzle.ts (bulk schema_id -> tolerance map).",
  "lib/db/repos/initiatives-switch.ts :: listDeliveryDailyByRange":
    "needs listDeliveryDailyByRangeDrizzle in initiatives-drizzle.ts (reads initiative_delivery_daily).",
  "lib/db/repos/initiatives-switch.ts :: updateInitiativeConfig":
    "needs updateInitiativeConfigDrizzle in initiatives-drizzle.ts (085 write: tolerance + archived_at).",
  "lib/db/repos/tasks-switch.ts :: getSyncStatus":
    "needs getSyncStatusDrizzle in tasks-drizzle.ts; taskSyncs[] has no Drizzle source yet.",
  "lib/db/repos/task-sheets-switch.ts :: listSheetRowSpansByTaskIds":
    "needs listSheetRowSpansByTaskIdsDrizzle in task-sheets-drizzle.ts (task_id x date IN (...) spans).",
  "lib/db/repos/task-sheets-switch.ts :: touchTaskSheetDerivedComputedAt":
    "needs touchTaskSheetDerivedComputedAtDrizzle in task-sheets-drizzle.ts (WRITE; port the sheet_content_version CAS).",
  "lib/db/repos/timeoff-switch.ts :: listSanctionsCovering":
    "needs listSanctionsCoveringDrizzle in timeoff-drizzle.ts.",
  "lib/db/repos/timeoff-switch.ts :: listSanctionsUpTo":
    "needs listSanctionsUpToDrizzle in timeoff-drizzle.ts.",
}

const UNWIRED_FOUND = findUnwiredFacades()
const UNWIRED_NEW = UNWIRED_FOUND.filter((entry) => !(entry.key in UNWIRED_FACADES))
const UNWIRED_STALE = Object.keys(UNWIRED_FACADES)
  .filter((key) => !UNWIRED_FOUND.some((entry) => entry.key === key))
  .sort()

describe("db driver boundaries: no module reaches libsql outside the switch layer", () => {
  it("scans every source file under lib/, app/ and components/", () => {
    const scanned = new Set(EDGES.map((edge) => edge.from))
    // A scanner that silently reads nothing must not pass as "clean".
    assert.ok(
      scanned.size > 300,
      `expected the scan to cover hundreds of modules, got ${scanned.size}`,
    )
    for (const probe of [
      "lib/services/gap-excess",
      "lib/db/repos/tasks",
      "app/seguimiento/page",
    ]) {
      assert.ok(scanned.has(probe), `scan missed a known module: ${probe}`)
    }
  })

  it("derives engine roles from the real import graph, not a name list", () => {
    // query.ts/connection.ts and the raw repos that reach them are engine.
    for (const engine of [ENGINE_QUERY, ENGINE_CONNECTION, "lib/db/repos/tasks", "lib/db/repos/people"]) {
      assert.ok(ENGINE_MODULES.has(engine), `expected engine module: ${engine}`)
    }
    // A DB-free module must NOT be classified as engine, even though it sits
    // in lib/db/repos/ — this is what keeps normalize-row.ts out of the rules.
    assert.ok(!ENGINE_MODULES.has("lib/db/repos/normalize-row"), "normalize-row is not engine code")
    // The Drizzle repos reach Postgres, never the libsql engine.
    for (const pgRepo of ["lib/db/repos/tasks-drizzle", "lib/db/repos/people-drizzle"]) {
      assert.ok(
        !ENGINE_MODULES.has(pgRepo),
        `${pgRepo} is the Postgres layer and must not be engine code`,
      )
    }
  })

  it("counts and prints the justified exception list (the migration to-do list)", () => {
    const byCategory = new Map<string, number>()
    for (const justification of Object.values(KNOWN_EXCEPTIONS)) {
      const category = categoryOf(justification)
      byCategory.set(category, (byCategory.get(category) ?? 0) + 1)
    }
    const summary = [...byCategory.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([category, count]) => `${category}=${count}`)
      .join(" ")
    console.log(
      `db-driver-boundaries: ${UNIQUE_CROSSINGS.length} known libsql crossings outside the switch layer (${summary})`,
    )
    for (const crossing of UNIQUE_CROSSINGS) {
      const justification = KNOWN_EXCEPTIONS[crossing.key]
      console.log(`  - ${crossing.key} — ${justification}`)
    }
    assert.ok(UNIQUE_CROSSINGS.length > 0, "expected the migration to still have known exceptions")
  })

  it("rejects any NEW unlisted direct libsql import", () => {
    assert.deepEqual(
      VIOLATIONS.map((v) => v.key),
      [],
      `these modules reach the libsql engine outside the switch layer. ` +
        `With DB_DRIVER=supabase they read/write Turso: split-brain. ` +
        `Import the *-switch facade (or @/lib/db/query-switch for raw SQL) instead, ` +
        `or add a justified KNOWN_EXCEPTIONS entry if the Drizzle port is still missing:\n` +
        formatViolations(VIOLATIONS),
    )
  })

  it("has no STALE allowlist entries (a fixed call site must drop its entry)", () => {
    assert.deepEqual(
      STALE_ENTRIES,
      [],
      `these KNOWN_EXCEPTIONS entries no longer match any import. The list is the ` +
        `migration's to-do list, so a fixed call site must lose its entry — ` +
        `otherwise the list becomes a place to hide new work:\n` +
        STALE_ENTRIES.map((key) => `  ${key} — ${KNOWN_EXCEPTIONS[key]}`).join("\n"),
    )
  })

  it("gives every exception a real justification", () => {
    for (const [key, justification] of Object.entries(KNOWN_EXCEPTIONS)) {
      assert.match(
        justification,
        /^(bypass|no-facade|shared-symbol|libsql-infra):\s\S.*\S$/,
        `exception "${key}" needs a "<category>: <one-line reason>" justification`,
      )
    }
  })
})

describe("db driver boundaries: every facade entry point dispatches on the driver", () => {
  it("counts and prints the facade entry points with no Drizzle implementation", () => {
    console.log(
      `db-driver-boundaries: ${UNWIRED_FOUND.length} facade entry points still fall through to libsql`,
    )
    for (const entry of UNWIRED_FOUND) {
      console.log(`  - ${entry.key} — ${UNWIRED_FACADES[entry.key]}`)
    }
    assert.ok(UNWIRED_FOUND.length > 0, "expected the migration to still have unwired facades")
  })

  it("rejects any facade entry point that silently falls through to libsql", () => {
    assert.deepEqual(
      UNWIRED_NEW.map((entry) => entry.key),
      [],
      `these *-switch.ts entry points never call useSupabase(), so they run libsql ` +
        `even under DB_DRIVER=supabase: the import graph is clean but the read still ` +
        `hits Turso. Add the useSupabase() branch, or list the missing Drizzle ` +
        `function in UNWIRED_FACADES:\n` +
        UNWIRED_NEW.map((entry) => `  ${entry.key}  (line ${entry.line})`).join("\n"),
    )
  })

  it("has no STALE unwired-facade entries (wiring a facade must drop its entry)", () => {
    assert.deepEqual(
      UNWIRED_STALE,
      [],
      `these UNWIRED_FACADES entries are already wired. Delete them, otherwise the ` +
        `to-do list stops reflecting reality:\n` +
        UNWIRED_STALE.map((key) => `  ${key} — ${UNWIRED_FACADES[key]}`).join("\n"),
    )
  })
})
