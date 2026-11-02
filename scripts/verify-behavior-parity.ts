/**
 * Differential behavior harness: the SAME read-only computations through BOTH
 * drivers, compared value by value.
 *
 * WHY THIS EXISTS
 * The suite runs on libsql only (`tests/helpers/db.ts` forces a temp SQLite
 * file), so nothing in `npm test` can tell whether the Postgres path returns the
 * same NUMBERS for baches, timelines, net/exclusive time and the PM windows.
 * Those are the calculations this project lives on. This script closes that gap:
 * it runs each surface twice — once with DB_DRIVER=libsql and once with
 * DB_DRIVER=supabase — over databases that hold the same data, and diffs the
 * output.
 *
 * HOW IT RUNS (two processes on purpose)
 * The driver is process-global (the switch layer caches clients in globalThis),
 * so flipping it inside one process would test the cache, not the driver. The
 * parent discovers the probe parameters once (from the libsql source of truth),
 * then spawns two children that emit their result as JSON, and compares them.
 *
 * WHAT IT COMPARES (read-only, explicit dates, no "now()")
 *   - loadBachesOverview       baches of the range, per célula
 *   - getCelulaRangeReport     seguimiento report of the range
 *   - getMemberDayTimeline     one member, one day, sessions and gaps
 *   - getUserTimes             net/effective time of one member in the range
 *   - getExclusiveDailyTimes   exclusive (no double counting) time of the range
 *   - getBacheWindowsCore      PM bache windows of one task+member (with justifications)
 *
 * USAGE
 *   npx tsx scripts/verify-behavior-parity.ts --from=2026-10-20 --to=2026-10-24
 *   ... --tolerance=0.001        numeric tolerance in seconds (default 0.001)
 *   ... --max-diffs=25           how many differences to print
 *   ... --self-check             run libsql twice (proves the harness is deterministic)
 *
 * REQUIREMENTS
 *   libsql side: TURSO_DATABASE_URL/AUTH_TOKEN or the local data/tracker.db.
 *   postgres side: SUPABASE_DB_URL (+ SUPABASE_DB_SSL=disable for a local
 *   cluster without TLS). Both must hold the SAME data: run
 *   scripts/migrate-data-to-supabase.ts first.
 *
 * Exit codes: 0 = identical, 1 = differences, 2 = blocked.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createClient } from "@libsql/client";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const SELF = resolve(process.argv[1]!);

function arg(name: string, fallback?: string): string | undefined {
  const withValue = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (withValue) return withValue.slice(name.length + 3);
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const next = process.argv[index + 1];
  return next !== undefined && !next.startsWith("--") ? next : "";
}

/** Fields generated at RUN time (not stored), so they can never match. */
const VOLATILE_KEYS = new Set(["calculadoEn", "calculadoen", "generadoEn", "generadoen"]);

/** Stable JSON: maps/sets/undefined normalized, object keys sorted. */
function stable(value: unknown): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Map) {
    const entries: Record<string, Json> = {};
    for (const [k, v] of value.entries()) entries[String(k)] = stable(v);
    return Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
  }
  if (value instanceof Set) {
    return [...value].map(stable).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, Json> = {};
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] === undefined) continue;
      // Run-time stamps would differ between two runs of the SAME driver.
      out[key] = VOLATILE_KEYS.has(key) ? "<volatile>" : stable(obj[key]);
    }
    return out;
  }
  return String(value);
}

type Params = {
  desde: string;
  hasta: string;
  celula: string;
  memberId: string;
  personId: string | null;
  supervisorUserId: string;
  taskId: string;
  artDate: string;
  schemaId: string | null;
};

async function discoverParams(desde: string, hasta: string): Promise<Params> {
  const url = process.env.TURSO_DATABASE_URL
    ? process.env.TURSO_DATABASE_URL
    : `file:${join(process.cwd(), "data", "tracker.db")}`;
  const client = createClient({
    url,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });

  const one = async (sql: string, args: (string | number)[] = []) => {
    const rs = await client.execute({ sql, args });
    const row = rs.rows[0] as Record<string, unknown> | undefined;
    return row ?? null;
  };

  try {
    const celulaRow = await one(
      `SELECT u.celula AS celula
         FROM members m JOIN users u ON u.id = m.user_id
        WHERE m.status = 'active' AND u.celula IS NOT NULL AND TRIM(u.celula) <> ''
        GROUP BY u.celula ORDER BY COUNT(*) DESC, u.celula ASC LIMIT 1`,
    );
    const celula = String(celulaRow?.celula ?? "");

    const memberRow = await one(
      `SELECT m.id AS id
         FROM members m JOIN users u ON u.id = m.user_id
        WHERE u.celula = ? AND m.status = 'active'
        ORDER BY m.name ASC, m.id ASC LIMIT 1`,
      [celula],
    );
    const memberId = String(memberRow?.id ?? "");

    const supervisorRow = await one(
      `SELECT id FROM users WHERE role = 'supervisor' ORDER BY id ASC LIMIT 1`,
    );
    const supervisorUserId = String(supervisorRow?.id ?? "");

    // A task with real sheet rows in the range: the richest bache probe.
    const taskRow = await one(
      `SELECT task_id FROM task_sheet_rows
        WHERE date >= ? AND date <= ?
        GROUP BY task_id ORDER BY COUNT(*) DESC, task_id ASC LIMIT 1`,
      [desde, hasta],
    );
    const taskId = String(taskRow?.task_id ?? "");

    // The person behind that member (person-scoped domains need it).
    const personRow = memberId
      ? await one(`SELECT person_id FROM members WHERE id = ? LIMIT 1`, [memberId])
      : null;

    // A platform schema with deliveries in the range (timeline needs one).
    const schemaRow = await one(
      `SELECT schema_id FROM initiative_deliveries
        WHERE art_date >= ? AND art_date <= ?
        GROUP BY schema_id ORDER BY COUNT(*) DESC, schema_id ASC LIMIT 1`,
      [desde, hasta],
    );

    // A day with data, used for the single-day timeline.
    const dayRow = await one(
      `SELECT art_date FROM initiative_deliveries
        WHERE art_date >= ? AND art_date <= ?
        GROUP BY art_date ORDER BY art_date DESC LIMIT 1`,
      [desde, hasta],
    );

    return {
      desde,
      hasta,
      celula,
      memberId,
      personId: (personRow?.person_id as string | null) ?? null,
      supervisorUserId,
      taskId,
      artDate: String(dayRow?.art_date ?? hasta),
      schemaId: (schemaRow?.schema_id as string | null) ?? null,
    };
  } finally {
    client.close();
  }
}

async function emit(outPath: string, params: Params): Promise<void> {
  // Imported lazily so the parent never loads the switch layer.
  const { loadBachesOverview } = await import("../lib/services/baches-overview");
  const { getCelulaRangeReport, getMemberDayTimeline } = await import("../lib/services/seguimiento");
  const { getUserTimes } = await import("../lib/services/initiative-times");
  const { getExclusiveDailyTimes } = await import("../lib/services/exclusive-times");
  const { getBacheWindowsCore } = await import("../lib/actions/pm-dashboard-core");

  const payload: Record<string, unknown> = { params };

  const capture = async (key: string, run: () => Promise<unknown>) => {
    try {
      payload[key] = { ok: true, value: await run() };
    } catch (error) {
      payload[key] = { ok: false, error: (error as Error).message };
    }
  };

  await capture("bachesOverview", () =>
    loadBachesOverview(params.desde, params.hasta, params.celula ? [params.celula] : null),
  );
  await capture("celulaReport", () =>
    getCelulaRangeReport(params.celula, params.desde, params.hasta, params.schemaId),
  );
  await capture("timeline", () =>
    getMemberDayTimeline(params.supervisorUserId, params.artDate, params.schemaId, params.memberId),
  );
  await capture("userTimes", () =>
    getUserTimes({
      memberId: params.memberId,
      range: { desde: params.desde, hasta: params.hasta },
    }),
  );
  await capture("exclusiveTimes", () =>
    getExclusiveDailyTimes({ range: { desde: params.desde, hasta: params.hasta } }),
  );
  await capture("bacheWindows", () =>
    getBacheWindowsCore(params.taskId, params.memberId, params.desde, params.hasta, {
      userId: params.supervisorUserId,
      role: "pm",
    }, params.personId),
  );

  writeFileSync(outPath, JSON.stringify(stable(payload), null, 2), "utf8");
}

function deepDiff(a: Json, b: Json, path: string, out: string[], tolerance: number): void {
  if (out.length >= 300) return;
  if (a === b) return;
  if (typeof a === "number" && typeof b === "number") {
    const scale = Math.max(1, Math.abs(a), Math.abs(b));
    if (Math.abs(a - b) <= tolerance * scale) return;
    out.push(`${path}: ${a} != ${b}`);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path}.length: ${a.length} != ${b.length}`);
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n && out.length < 300; i++) deepDiff(a[i] ?? null, b[i] ?? null, `${path}[${i}]`, out, tolerance);
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) {
      if (out.length >= 300) return;
      deepDiff(
        (a as Record<string, Json>)[key] ?? null,
        (b as Record<string, Json>)[key] ?? null,
        `${path}.${key}`,
        out,
        tolerance,
      );
    }
    return;
  }
  out.push(`${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
}

function runChild(label: "libsql" | "supabase", paramsPath: string, outPath: string): number {
  const env = { ...process.env, DB_DRIVER: label };
  const r = spawnSync(
    process.execPath,
    ["--import", "tsx", SELF, "--emit", outPath, "--params", paramsPath],
    { stdio: "inherit", env },
  );
  return r.status ?? 1;
}

async function main(): Promise<void> {
  // Child mode.
  const emitPath = arg("emit");
  if (emitPath !== undefined && emitPath !== "") {
    const paramsPath = arg("params");
    if (!paramsPath) {
      console.error("BLOCKED - missing --params for --emit");
      process.exit(2);
    }
    const params = JSON.parse(readFileSync(paramsPath, "utf8")) as Params;
    await emit(emitPath, params);
    return;
  }

  const desde = arg("from", "2026-10-20")!;
  const hasta = arg("to", "2026-10-24")!;
  const tolerance = Number(arg("tolerance", "0.001"));
  const maxDiffs = Number(arg("max-diffs", "25"));
  const selfCheck = process.argv.includes("--self-check");

  if (!selfCheck && !process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error("BLOCKED - missing SUPABASE_DB_URL (the Postgres target to compare against).");
    process.exit(2);
  }

  console.log(`BEHAVIOR PARITY — range ${desde}..${hasta}${selfCheck ? " (SELF-CHECK: libsql twice)" : ""}`);
  const params = await discoverParams(desde, hasta);
  console.log(`PARAMS ${JSON.stringify(params)}`);

  const dir = mkdtempSync(join(tmpdir(), "tracker-parity-"));
  const paramsPath = join(dir, "params.json");
  const aPath = join(dir, "a.json");
  const bPath = join(dir, "b.json");
  writeFileSync(paramsPath, JSON.stringify(params), "utf8");

  const firstLabel = "libsql";
  const secondLabel = selfCheck ? "libsql" : "supabase";
  if (runChild(firstLabel, paramsPath, aPath) !== 0) {
    console.error(`BLOCKED - the ${firstLabel} run failed.`);
    process.exit(2);
  }
  if (runChild(secondLabel, paramsPath, bPath) !== 0) {
    console.error(`BLOCKED - the ${secondLabel} run failed.`);
    process.exit(2);
  }

  const a = JSON.parse(readFileSync(aPath, "utf8")) as Json;
  const b = JSON.parse(readFileSync(bPath, "utf8")) as Json;
  const diffs: string[] = [];
  deepDiff(a, b, "$", diffs, tolerance);

  if (diffs.length === 0) {
    console.log(`BEHAVIOR PARITY RESULT: PASS — ${firstLabel} and ${secondLabel} agree (tolerance ${tolerance}).`);
    process.exit(0);
  }

  console.log(`BEHAVIOR PARITY RESULT: FAIL — ${diffs.length} difference(s), first ${Math.min(maxDiffs, diffs.length)}:`);
  for (const line of diffs.slice(0, maxDiffs)) console.log(`  ${line}`);
  process.exit(1);
}

void main();
