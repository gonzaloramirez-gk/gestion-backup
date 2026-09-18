/**
 * Drizzle verification for the holidays parallel repo
 * (lib/db/repos/holidays-drizzle.ts) against TEST Supabase.
 *
 * Roundtrip with far-future probe rows, then cleanup:
 * - holidays: upsert -> range read -> re-upsert (overwrite) -> delete.
 * - holidays_cache_meta: set -> read -> update -> delete.
 * - holiday_removals: add -> list -> re-add (ignore keeps original) -> clear.
 *
 * Reads .env.local on its own; only env var NAMES appear in output.
 * Exit codes: 0 = PASS, 1 = FAIL, 2 = BLOCKED (connectivity/schema).
 */
import { readFileSync } from "node:fs";

const TEST_DATE = "2099-12-24";
const TEST_META_KEY = "drizzle_probe_2099";
const TEST_REMOVAL_DATE = "2099-12-25";

function loadLocalEnv(): void {
  let raw: string;
  try {
    raw = readFileSync(".env.local", "utf8");
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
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

let failed = false;

function report(step: string, ok: boolean, detail = ""): void {
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} — ${step}${detail ? `: ${detail}` : ""}`);
}

/**
 * Safety guard: this script only ever deletes its own far-future probe rows.
 * Aborts (exit 2) BEFORE any delete when a probe identifier stops looking like
 * a probe (far-future date / "probe" key).
 */
function assertProbeConstants(): void {
  const problems: string[] = [];
  if (!/^2099-/.test(TEST_DATE)) problems.push(`TEST_DATE=${TEST_DATE}`);
  if (!/^2099-/.test(TEST_REMOVAL_DATE)) problems.push(`TEST_REMOVAL_DATE=${TEST_REMOVAL_DATE}`);
  if (!/probe/i.test(TEST_META_KEY)) problems.push(`TEST_META_KEY=${TEST_META_KEY}`);
  if (problems.length > 0) {
    console.error(`BLOCKED — safety guard: non-probe identifier(s): ${problems.join(", ")}. No delete executed.`);
    process.exit(2);
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  if (!process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error("BLOCKED — missing SUPABASE_DB_URL or DATABASE_URL in .env.local");
    process.exit(2);
  }
  const repo = await import("../lib/db/repos/holidays-drizzle");
  const { closeDrizzle } = await import("../lib/db/drizzle");
  assertProbeConstants();
  try {
    // Safety guard: refuse to delete if a NON-probe row already sits on the
    // probe date (would mean the probe constant was pointed at real data).
    const preexisting = await repo.getHolidaysByRangeDrizzle(TEST_DATE, TEST_DATE);
    const foreign = preexisting.filter((h) => !/probe/i.test(h.name));
    if (foreign.length > 0) {
      console.error(`BLOCKED — safety guard: ${foreign.length} non-probe holiday row(s) at ${TEST_DATE}. No delete executed.`);
      process.exit(2);
    }
    // Cleanup guards: never collide with real rows (far-future probes).
    await repo.removeHolidayDrizzle(TEST_DATE).catch(() => undefined);
    await repo.clearHolidayRemovalDrizzle(TEST_REMOVAL_DATE).catch(() => undefined);

    // 1. Holidays insert + range read.
    await repo.upsertHolidaysDrizzle([
      { date: TEST_DATE, name: "Drizzle probe", type: "feriado", source: "manual" },
    ]);
    const inRange = await repo.getHolidaysByRangeDrizzle("2099-12-01", "2099-12-31");
    report(
      "holidays insert+range read",
      inRange.some((h) => h.date === TEST_DATE && h.name === "Drizzle probe"),
    );

    // 2. Re-upsert overwrites (ON CONFLICT DO UPDATE semantic).
    await repo.upsertHolidaysDrizzle([
      { date: TEST_DATE, name: "Drizzle probe updated", type: "feriado", source: "api" },
    ]);
    const all = await repo.getAllHolidaysDrizzle();
    const updated = all.find((h) => h.date === TEST_DATE);
    report(
      "holidays re-upsert overwrites",
      updated?.name === "Drizzle probe updated" && updated?.source === "api",
    );
    const manuals = await repo.listManualHolidayDatesDrizzle();
    report("holidays manual list excludes overwritten row", !manuals.includes(TEST_DATE));

    // 3. Cache meta set + read + update.
    await repo.setHolidayMetaDrizzle(TEST_META_KEY, "2099-12-24");
    report("meta insert+read", (await repo.getHolidayMetaDrizzle(TEST_META_KEY)) === "2099-12-24");
    await repo.setHolidayMetaDrizzle(TEST_META_KEY, "2099-12-31");
    report("meta update", (await repo.getHolidayMetaDrizzle(TEST_META_KEY)) === "2099-12-31");

    // 4. Removals add + list + re-add keeps original (INSERT OR IGNORE).
    await repo.addHolidayRemovalDrizzle(TEST_REMOVAL_DATE);
    const firstList = await repo.listHolidayRemovalsDrizzle();
    report("removals add+list", firstList.includes(TEST_REMOVAL_DATE));
    await repo.addHolidayRemovalDrizzle(TEST_REMOVAL_DATE);
    const secondList = await repo.listHolidayRemovalsDrizzle();
    report(
      "removals re-add is idempotent",
      secondList.filter((d) => d === TEST_REMOVAL_DATE).length === 1,
    );

    // 5. Cleanup + confirm gone.
    await repo.removeHolidayDrizzle(TEST_DATE);
    const gone = await repo.getHolidaysByRangeDrizzle("2099-12-01", "2099-12-31");
    report("holidays delete", !gone.some((h) => h.date === TEST_DATE));
    await repo.clearHolidayRemovalDrizzle(TEST_REMOVAL_DATE);
    const removalsGone = await repo.listHolidayRemovalsDrizzle();
    report("removals clear", !removalsGone.includes(TEST_REMOVAL_DATE));
    // Meta has no delete in the repo (same as libsql) — the script removes
    // its own probe key directly so no test residue stays behind.
    const { getDrizzleDb } = await import("../lib/db/drizzle");
    const { holidaysCacheMeta } = await import("../lib/db/drizzle-schema");
    const { eq } = await import("drizzle-orm");
    await getDrizzleDb().delete(holidaysCacheMeta).where(eq(holidaysCacheMeta.key, TEST_META_KEY));
    report("meta probe key cleaned", (await repo.getHolidayMetaDrizzle(TEST_META_KEY)) === undefined);
  } catch (error) {
    console.error(
      "VERIFY-DRIZZLE-HOLIDAYS RESULT: FAIL —",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  } finally {
    await closeDrizzle();
  }

  if (failed) {
    console.error("VERIFY-DRIZZLE-HOLIDAYS RESULT: FAIL");
    process.exit(1);
  }
  console.log("VERIFY-DRIZZLE-HOLIDAYS RESULT: PASS");
}

main();
