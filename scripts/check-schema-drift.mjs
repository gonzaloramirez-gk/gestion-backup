/**
 * Schema drift guard.
 *
 * WHY IT EXISTS
 * `drizzle-schema.ts` is the source of truth for the Postgres DDL, and
 * `drizzle/*.sql` is what actually runs. Nothing at runtime compares them: a
 * column edited in the schema without a generated migration typechecks and
 * fails in production with "column does not exist". This guard catches that
 * before merge.
 *
 * HOW
 * It copies the real migration folder into a throwaway directory inside the
 * repo (drizzle-kit resolves `out` relative to cwd), runs `drizzle-kit generate`
 * against that copy, and checks whether a NEW .sql file appeared. The real
 * `drizzle/` folder is never touched, and the temp copy is always removed.
 *
 * USAGE
 *   npm run db:drift
 * Exit codes: 0 = in sync, 1 = drift, 2 = the generator itself failed.
 */
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { join, relative } from "node:path"

const ROOT = process.cwd()
const REAL = join(ROOT, "drizzle")
// Run the package bin with the current Node binary instead of `npx`: on Windows
// `execFileSync` of a `.cmd` shim fails with EINVAL, and this path is identical
// on every platform.
const DRIZZLE_KIT = join(ROOT, "node_modules", "drizzle-kit", "bin.cjs")

const sqlFiles = (dir) => new Set(readdirSync(dir).filter((name) => name.endsWith(".sql")))

let tempRoot
try {
  // Must be inside the repo and RELATIVE: drizzle-kit joins `out` with cwd, so
  // an absolute path becomes `C:\repo\C:\Users\...` and fails with ENOENT.
  tempRoot = mkdtempSync(join(ROOT, ".drizzle-drift-"))
  const copy = join(tempRoot, "drizzle")
  cpSync(REAL, copy, { recursive: true })
  const before = sqlFiles(copy)

  execFileSync(process.execPath, [DRIZZLE_KIT, "generate"], {
    cwd: ROOT,
    env: { ...process.env, DRIZZLE_OUT: relative(ROOT, copy) },
    stdio: "pipe",
  })

  const created = [...sqlFiles(copy)].filter((name) => !before.has(name))

  if (created.length === 0) {
    console.log("DRIFT CHECK: PASS — el schema y drizzle/ están en sincronía.")
    process.exitCode = 0
  } else {
    console.error(
      "DRIFT CHECK: FAIL — lib/db/drizzle-schema.ts tiene cambios sin migración.\n" +
        `Se generarían: ${created.join(", ")}\n` +
        "Corré `npx drizzle-kit generate` y commiteá el .sql resultante.",
    )
    process.exitCode = 1
  }
} catch (error) {
  const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr) : ""
  console.error(
    "DRIFT CHECK: BLOCKED — no se pudo correr drizzle-kit generate:",
    error instanceof Error ? error.message : error,
    stderr.slice(0, 800),
  )
  process.exitCode = 2
} finally {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
}
