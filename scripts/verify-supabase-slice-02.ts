/**
 * Spike verification for slice 02 (`holidays_cache_meta` + `holiday_removals`).
 *
 * Roundtrip per table with far-future probe rows, then cleanup:
 * - holidays_cache_meta: set probe key -> read it back -> update it -> delete it.
 * - holiday_removals: add probe date -> read it back -> re-add (ignore semantic)
 *   -> clear it -> confirm it is gone. Reports pass/fail per step.
 *
 * Reads .env.local on its own (same parsing as verify-supabase-slice.ts)
 * and only names the env vars — values are never printed.
 * Exit codes: 0 = PASS, 1 = FAIL, 2 = BLOCKED (table missing in Supabase).
 */
import { readFileSync } from "node:fs";

const TEST_META_KEY = "spike_probe_2099";
const TEST_REMOVAL_DATE = "2099-01-02";
const TEST_REMOVED_AT = "2099-01-02";

/**
 * Safety guard: this probe only deletes its own far-future / probe-named rows.
 * Aborts (exit 2) BEFORE any delete if an identifier stops looking like a probe.
 */
function assertProbeConstants(): void {
  const problems: string[] = [];
  if (!/probe/i.test(TEST_META_KEY)) problems.push(`TEST_META_KEY=${TEST_META_KEY}`);
  if (!/^2099-/.test(TEST_REMOVAL_DATE)) problems.push(`TEST_REMOVAL_DATE=${TEST_REMOVAL_DATE}`);
  if (problems.length > 0) {
    console.error(`BLOCKED — safety guard: non-probe identifier(s): ${problems.join(", ")}. No delete executed.`);
    process.exit(2);
  }
}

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

function blocked(table: string): never {
  console.error(
    `BLOCKED — table ${table} does not exist in Supabase. ` +
      "Paste scripts/supabase-slice-02.sql into the Supabase SQL Editor and run it, then re-run this script.",
  );
  process.exit(2);
}

function isMissingTable(message: string, table: string): boolean {
  return new RegExp(`404|relation.*${table}|${table}.*not.*exist`, "i").test(message);
}

async function main(): Promise<void> {
  loadLocalEnv();
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error("BLOCKED — missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local");
    process.exit(2);
  }
  const {
    getHolidayMetaSb,
    setHolidayMetaSb,
    deleteHolidayMetaSb,
    addHolidayRemovalSb,
    getHolidayRemovalSb,
    clearHolidayRemovalSb,
  } = await import("../lib/db/supabase");

  // 0. Table probes: a missing table surfaces here as a PostgREST 404.
  try {
    await getHolidayMetaSb(TEST_META_KEY);
    report("table holidays_cache_meta reachable", true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isMissingTable(message, "holidays_cache_meta")) blocked("holidays_cache_meta");
    throw error;
  }
  try {
    await getHolidayRemovalSb(TEST_REMOVAL_DATE);
    report("table holiday_removals reachable", true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isMissingTable(message, "holiday_removals")) blocked("holiday_removals");
    throw error;
  }

  assertProbeConstants();

  // Cleanup guards: never collide with real rows (far-future probe values).
  await deleteHolidayMetaSb(TEST_META_KEY).catch(() => false);
  await clearHolidayRemovalSb(TEST_REMOVAL_DATE).catch(() => false);

  // 1. KV insert + read.
  const inserted = await setHolidayMetaSb(TEST_META_KEY, "2099-01-02");
  report("meta insert probe row", inserted.value === "2099-01-02");
  const read = await getHolidayMetaSb(TEST_META_KEY);
  report("meta read probe row", read === "2099-01-02");

  // 2. KV update (same key, new value — mirrors ON CONFLICT DO UPDATE).
  await setHolidayMetaSb(TEST_META_KEY, "2099-06-30");
  const updated = await getHolidayMetaSb(TEST_META_KEY);
  report("meta update probe row", updated === "2099-06-30");

  // 3. Removals insert + read.
  await addHolidayRemovalSb(TEST_REMOVAL_DATE, TEST_REMOVED_AT);
  const removal = await getHolidayRemovalSb(TEST_REMOVAL_DATE);
  report(
    "removals insert+read probe row",
    removal?.date === TEST_REMOVAL_DATE && removal?.removed_at === TEST_REMOVED_AT,
  );

  // 4. Removals re-add keeps the original removed_at (INSERT OR IGNORE semantic).
  await addHolidayRemovalSb(TEST_REMOVAL_DATE, "2099-12-31");
  const kept = await getHolidayRemovalSb(TEST_REMOVAL_DATE);
  report("removals re-add keeps original removed_at", kept?.removed_at === TEST_REMOVED_AT);

  // 5. Cleanup + confirm gone.
  const metaDeleted = await deleteHolidayMetaSb(TEST_META_KEY);
  const metaGone = await getHolidayMetaSb(TEST_META_KEY);
  report("meta delete probe row", metaDeleted && metaGone === undefined);
  const removalCleared = await clearHolidayRemovalSb(TEST_REMOVAL_DATE);
  const removalGone = await getHolidayRemovalSb(TEST_REMOVAL_DATE);
  const removalsOk = removalCleared && removalGone === undefined;
  report("removals delete probe row", removalsOk);
  if (!removalsOk || !(metaDeleted && metaGone === undefined)) {
    console.error(
      "FAIL — probe rows were not removed; manual cleanup: meta key = " +
        TEST_META_KEY +
        ", removal date = " +
        TEST_REMOVAL_DATE,
    );
    process.exit(1);
  }

  if (failed) {
    console.error("SLICE-02 RESULT: FAIL");
    process.exit(1);
  }
  console.log("SLICE-02 RESULT: PASS");
}

main().catch((error) => {
  console.error("SLICE-02 RESULT: FAIL —", error instanceof Error ? error.message : error);
  process.exit(1);
});
