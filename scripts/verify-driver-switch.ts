/**
 * Driver-switch verification: proves lib/db/driver.ts routes to Drizzle
 * when DB_DRIVER=supabase, using the holidays facade as the worked example.
 *
 * - getDbDriver() defaults to libsql (env unset or anything else).
 * - With DB_DRIVER=supabase the facade (lib/db/repos/holidays-switch.ts)
 *   round-trips a far-future probe row through Supabase, then cleans it.
 *
 * Reads .env.local on its own; only env var NAMES appear in output.
 * Exit codes: 0 = PASS, 1 = FAIL, 2 = BLOCKED.
 */
import { readFileSync } from "node:fs";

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

const PROBE_DATE = "2099-11-01";

function report(step: string, ok: boolean, detail = ""): void {
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} — ${step}${detail ? `: ${detail}` : ""}`);
}

/**
 * Safety guard: the facade roundtrip only ever deletes its own far-future
 * probe row. Aborts (exit 2) BEFORE any delete when the probe date stops
 * looking like a probe (far-future 2099 date).
 */
function assertProbeDate(): void {
  if (!/^2099-/.test(PROBE_DATE)) {
    console.error(`BLOCKED — safety guard: non-probe date "${PROBE_DATE}". No delete executed.`);
    process.exit(2);
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  if (!process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error("BLOCKED — missing SUPABASE_DB_URL or DATABASE_URL in .env.local");
    process.exit(2);
  }
  const { getDbDriver, isSupabaseDriver } = await import("../lib/db/driver");

  delete process.env.DB_DRIVER;
  report("unset defaults to libsql", getDbDriver() === "libsql" && isSupabaseDriver() === false);
  process.env.DB_DRIVER = "";
  report("empty string defaults to libsql", getDbDriver() === "libsql");
  process.env.DB_DRIVER = "libsql";
  report("explicit libsql", getDbDriver() === "libsql" && isSupabaseDriver() === false);
  process.env.DB_DRIVER = "supabase";
  report("supabase selected", getDbDriver() === "supabase" && isSupabaseDriver() === true);
  // Normalization: casing and padding never change the resolved driver.
  process.env.DB_DRIVER = " SUPABASE ";
  report("padded uppercased supabase normalizes", getDbDriver() === "supabase");
  process.env.DB_DRIVER = "Supabase";
  report("mixed-case supabase normalizes", getDbDriver() === "supabase");
  // Unknown values must throw (fail-safe): a typo can never silently hit libsql.
  const throwsOn = (value: string): boolean => {
    process.env.DB_DRIVER = value;
    try {
      getDbDriver();
      return false;
    } catch {
      return true;
    }
  };
  report("unknown \"weird\" throws", throwsOn("weird"));
  report("unknown \"postgres\" throws", throwsOn("postgres"));
  report("unknown \"1\" throws", throwsOn("1"));

  process.env.DB_DRIVER = "supabase";
  const switched = await import("../lib/db/repos/holidays-switch");
  const { closeDrizzle } = await import("../lib/db/drizzle");
  assertProbeDate();
  try {
    // Safety guard: refuse to delete if a NON-probe row already sits on the
    // probe date (would mean the probe constant was pointed at real data).
    const preexisting = await switched.getHolidaysByRange(PROBE_DATE, PROBE_DATE);
    if (preexisting.some((h) => !/probe/i.test(h.name))) {
      console.error(`BLOCKED — safety guard: non-probe holiday row at ${PROBE_DATE}. No delete executed.`);
      process.exit(2);
    }
    await switched.removeHoliday(PROBE_DATE).catch(() => undefined);
    await switched.upsertHolidays([{ date: PROBE_DATE, name: "Switch probe", type: "feriado", source: "manual" }]);
    const inRange = await switched.getHolidaysByRange(PROBE_DATE, "2099-11-30");
    report(
      "facade reads through supabase",
      inRange.some((h) => h.date === PROBE_DATE && h.name === "Switch probe"),
    );
    await switched.removeHoliday(PROBE_DATE);
    const gone = await switched.getHolidaysByRange(PROBE_DATE, "2099-11-30");
    report("facade cleanup", !gone.some((h) => h.date === PROBE_DATE));
  } catch (error) {
    console.error("VERIFY-DRIVER-SWITCH RESULT: FAIL —", error instanceof Error ? error.message : error);
    process.exit(1);
  } finally {
    delete process.env.DB_DRIVER;
    await closeDrizzle();
  }

  console.log(`VERIFY-DRIVER-SWITCH RESULT: ${failed ? "FAIL" : "PASS"}`);
  process.exit(failed ? 1 : 0);
}

main();
