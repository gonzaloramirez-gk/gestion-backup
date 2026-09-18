/**
 * Spike verification for slice 01 (`holidays` on Supabase).
 *
 * Roundtrip: insert a far-future probe row -> read it back -> update it ->
 * delete it -> confirm it is gone. Reports pass/fail per step.
 *
 * Reads .env.local on its own (same parsing as scripts/spike-supabase.ts)
 * and only names the env vars — values are never printed.
 * Exit codes: 0 = PASS, 1 = FAIL, 2 = BLOCKED (table missing in Supabase).
 */
import { readFileSync } from "node:fs";

const TEST_DATE = "2099-01-01";

/**
 * Safety guard: the probe only deletes its own far-future row. Aborts
 * (exit 2) BEFORE any delete if the probe date stops looking like a probe.
 */
function assertProbeDate(): void {
  if (!/^2099-/.test(TEST_DATE)) {
    console.error(`BLOCKED — safety guard: non-probe date "${TEST_DATE}". No delete executed.`);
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

function report(step: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} — ${step}${detail ? `: ${detail}` : ""}`);
}

async function main(): Promise<void> {
  loadLocalEnv();
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error("BLOCKED — missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local");
    process.exit(2);
  }
  const { getHolidayByDateSb, upsertHolidaySb, updateHolidaySb, deleteHolidaySb } =
    await import("../lib/db/supabase");

  assertProbeDate();

  // 0. Table probe: a missing table surfaces here as a PostgREST 404.
  try {
    // Safety guard: refuse to delete if a NON-probe row already sits on the
    // probe date (would mean the probe constant was pointed at real data).
    const existing = await getHolidayByDateSb(TEST_DATE);
    if (existing && !/probe/i.test(existing.name)) {
      console.error(`BLOCKED — safety guard: non-probe holiday row at ${TEST_DATE}. No delete executed.`);
      process.exit(2);
    }
    report("table holidays reachable", true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/404|relation.*holidays|holidays.*not.*exist/i.test(message)) {
      console.error(
        "BLOCKED — table holidays does not exist in Supabase. " +
          "Paste scripts/supabase-slice-01.sql into the Supabase SQL Editor and run it, then re-run this script.",
      );
      process.exit(2);
    }
    throw error;
  }

  // Cleanup guard: never collide with a real holiday row.
  await deleteHolidaySb(TEST_DATE).catch(() => false);

  // 1. Insert.
  const inserted = await upsertHolidaySb({
    date: TEST_DATE,
    name: "Spike probe",
    type: "feriado",
    source: "manual",
  });
  report("insert probe row", inserted.date === TEST_DATE && inserted.name === "Spike probe");

  // 2. Read.
  const read = await getHolidayByDateSb(TEST_DATE);
  report("read probe row", read?.name === "Spike probe" && read?.source === "manual");

  // 3. Update.
  const updated = await updateHolidaySb(TEST_DATE, { name: "Spike probe updated" });
  report("update probe row", updated?.name === "Spike probe updated");

  // 4. Delete + confirm gone.
  const deleted = await deleteHolidaySb(TEST_DATE);
  const gone = await getHolidayByDateSb(TEST_DATE);
  const ok = deleted && gone === undefined;
  report("delete probe row", ok);
  if (!ok) {
    console.error("FAIL — probe row was not removed; manual cleanup: date = " + TEST_DATE);
    process.exit(1);
  }

  console.log("SLICE-01 RESULT: PASS");
}

main().catch((error) => {
  console.error("SLICE-01 RESULT: FAIL —", error instanceof Error ? error.message : error);
  process.exit(1);
});
