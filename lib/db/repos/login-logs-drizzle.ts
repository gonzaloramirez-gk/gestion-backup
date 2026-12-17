/**
 * Login logs repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/login-logs.ts: person login attempts,
 * unmatched alerts, ART-day access-log grouping and paginated history. Date
 * windows are computed in JS exactly like the original (no DB timezone
 * dependence). The libsql functions stay the live path — nothing here is
 * called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, count, desc, eq, gte, lt, ne, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { profiles } from "../auth-custom-schema";
import { loginLogs, people } from "../drizzle-schema";
import { captureEmployeeArrivalDrizzle } from "./employee-late-warnings-drizzle";
import { normalizeRowTimestamps } from "./normalize-row";
import type { AccessLogEntry, AccessLogGroup, LogPage, LoginLog, LoginLogInput } from "./login-logs";
import { IP_RISK_LEVELS, type IpIntel, type IpRisk } from "@/lib/domain/ip-intel";

function toNullableBool(value: number | null): boolean | null {
  return value === null ? null : value === 1;
}

/** Texto libre de la DB → `IpRisk`, o null si no es un nivel conocido. */
function toRisk(value: string | null): IpRisk | null {
  return value !== null && (IP_RISK_LEVELS as readonly string[]).includes(value) ? (value as IpRisk) : null;
}

function parseSignals(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
  } catch {
    // Un JSON corrupto no debe romper la lectura del log (misma regla libsql).
    return [];
  }
}

function toLoginLog(row: typeof loginLogs.$inferSelect): LoginLog {
  return normalizeRowTimestamps({
    id: row.id,
    personId: row.personId,
    email: row.email,
    loggedInAt: row.loggedInAt,
    ip: row.ip,
    location: row.location,
    userAgent: row.userAgent,
    matched: row.matched === 1,
    ipCountry: row.ipCountry,
    ipAsn: row.ipAsn,
    ipOrg: row.ipOrg,
    ipwhoCountry: row.ipwhoCountry,
    ipwhoAsn: row.ipwhoAsn,
    ipwhoOrg: row.ipwhoOrg,
    ipwhoLocation: row.ipwhoLocation,
    ipIsVpn: toNullableBool(row.ipIsVpn),
    ipIsProxy: toNullableBool(row.ipIsProxy),
    ipVerdict: row.ipVerdict,
    ipScore: row.ipScore,
    ipConfidence: row.ipConfidence,
    ipSignals: parseSignals(row.ipSignals),
    ipRequestId: row.ipRequestId,
    ipRisk: toRisk(row.ipRisk),
  });
}

export async function insertLogDrizzle(input: LoginLogInput): Promise<LoginLog> {
  const db = getDrizzleDb();
  const id = randomUUID();
  const values = {
    id,
    personId: input.personId,
    email: input.email,
    loggedInAt: input.loggedInAt,
    ip: input.ip,
    userAgent: input.userAgent,
    matched: input.matched ? 1 : 0,
  };
  // Parity with libsql: the login insert and the arrival capture share ONE
  // transaction. If the capture throws, the transaction rolls back and takes
  // the login with it; the fallback insert below then preserves the login on
  // its own (uncaptured), exactly like the libsql catch/`captured` flag.
  const personId = input.personId;
  let captured = false;
  if (input.captureArrival && personId) {
    try {
      await db.transaction(async (tx) => {
        await tx.insert(loginLogs).values(values);
        await captureEmployeeArrivalDrizzle(tx, { personId, logId: id, at: input.loggedInAt });
      });
      captured = true;
    } catch (error) {
      console.error("[employee-warning] Arrival capture failed; preserving login:", error);
    }
  }
  // Plain path (no capture) AND the post-rollback fallback: insert idempotently,
  // matching libsql's `ON CONFLICT(id) DO NOTHING`.
  if (!captured) {
    await db.insert(loginLogs).values(values).onConflictDoNothing({ target: loginLogs.id });
  }
  const rows = await db.select().from(loginLogs).where(eq(loginLogs.id, id));
  if (!rows[0]) throw new Error(`Login log ${id} could not be read after insert.`);
  return toLoginLog(rows[0]);
}

/** Best-effort geolocation enrichment (async, after the response). */
export async function updateLocationDrizzle(id: string, location: string): Promise<void> {
  const db = getDrizzleDb();
  await db.update(loginLogs).set({ location }).where(eq(loginLogs.id, id));
}

/**
 * Persiste la inteligencia de IP del login (migración 108). Espeja el UPDATE
 * de libsql campo por campo: lo que vino null se escribe null, y las señales
 * se guardan como el mismo JSON de texto.
 */
export async function updateIpIntelDrizzle(id: string, intel: IpIntel): Promise<void> {
  const db = getDrizzleDb();
  await db
    .update(loginLogs)
    .set({
      ipCountry: intel.ipinfo?.country ?? null,
      ipAsn: intel.ipinfo?.asn ?? null,
      ipOrg: intel.ipinfo?.org ?? null,
      ipwhoCountry: intel.ipwhois?.country ?? null,
      ipwhoAsn: intel.ipwhois?.asn ?? null,
      ipwhoOrg: intel.ipwhois?.org ?? null,
      ipwhoLocation: intel.ipwhois?.location ?? null,
      ipIsVpn: intel.iplogs ? (intel.iplogs.isVpn ? 1 : 0) : null,
      ipIsProxy: intel.iplogs ? (intel.iplogs.isProxy ? 1 : 0) : null,
      ipVerdict: intel.iplogs?.verdict ?? null,
      ipScore: intel.iplogs?.score ?? null,
      ipConfidence: intel.iplogs?.confidence ?? null,
      ipSignals: intel.iplogs ? JSON.stringify(intel.iplogs.signals) : null,
      ipRequestId: intel.iplogs?.requestId ?? null,
      ipRisk: intel.risk,
    })
    .where(eq(loginLogs.id, id));
}

/** Recent logins that matched no person — the supervisor alert list. */
export async function listUnmatchedDrizzle(limit = 50): Promise<LoginLog[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(loginLogs)
    .where(eq(loginLogs.matched, 0))
    .orderBy(desc(loginLogs.loggedInAt))
    .limit(limit);
  return rows.map(toLoginLog);
}

/** Latest logins of a person, newest first, optionally excluding the current log. */
export async function listRecentByPersonDrizzle(
  personId: string,
  limit = 4,
  excludeId?: string,
): Promise<LoginLog[]> {
  const db = getDrizzleDb();
  const rows =
    excludeId === undefined
      ? await db
          .select()
          .from(loginLogs)
          .where(eq(loginLogs.personId, personId))
          .orderBy(desc(loginLogs.loggedInAt))
          .limit(limit)
      : await db
          .select()
          .from(loginLogs)
          .where(and(eq(loginLogs.personId, personId), ne(loginLogs.id, excludeId)))
          .orderBy(desc(loginLogs.loggedInAt))
          .limit(limit);
  return rows.map(toLoginLog);
}

/**
 * Did the person already log in TODAY before loggedInAt? Same ART-day window
 * as the original (ART day starts 11:00 UTC).
 */
export async function hasEarlierLoginTodayDrizzle(
  personId: string,
  loggedInAt: string,
  excludeId?: string,
): Promise<boolean> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ n: count() })
    .from(loginLogs)
    .where(
      and(
        eq(loginLogs.personId, personId),
        ne(loginLogs.id, excludeId ?? ""),
        gte(loginLogs.loggedInAt, `${loggedInAt.slice(0, 10)}T11:00:00.000Z`),
        lt(loginLogs.loggedInAt, `${addDaysUTC(loggedInAt.slice(0, 10), 1)}T11:00:00.000Z`),
      ),
    );
  return Number(rows[0]?.n ?? 0) > 0;
}

/**
 * Access logs for the supervisor UI, grouped by person per ART day. Same
 * window math as the original: [date 03:00 UTC, next day 03:00 UTC).
 */
export async function listAccessLogsDrizzle(
  options: { date?: string; limit?: number } = {},
): Promise<AccessLogGroup[]> {
  const { date, limit = 2000 } = options;
  const db = getDrizzleDb();
  const base = db
    .select({
      log: loginLogs,
      personName: sql<string | null>`coalesce(${profiles.fullName}, ${people.displayName})`,
      personPicture: sql<string | null>`coalesce(${profiles.avatarUrl}, ${people.picture})`,
    })
    .from(loginLogs)
    .leftJoin(people, eq(people.id, loginLogs.personId))
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .orderBy(asc(loginLogs.loggedInAt))
    .limit(limit);
  const rows = date
    ? await base.where(
        and(
          gte(loginLogs.loggedInAt, `${date}T03:00:00.000Z`),
          lt(loginLogs.loggedInAt, `${addDaysUTC(date, 1)}T03:00:00.000Z`),
        ),
      )
    : await base;

  const byKey = new Map<string, AccessLogEntry[]>();
  for (const row of rows) {
    const entry: AccessLogEntry = {
      ...toLoginLog(row.log),
      personName: row.personName,
      picture: row.personPicture,
    };
    const key = entry.personId ?? `email:${entry.email.toLowerCase()}`;
    const list = byKey.get(key);
    if (list) list.push(entry);
    else byKey.set(key, [entry]);
  }

  const groups: AccessLogGroup[] = [];
  for (const entries of byKey.values()) {
    const first = entries[0];
    groups.push({
      personId: first.personId,
      personName: first.personName,
      email: first.email,
      matched: first.matched,
      picture: first.picture,
      first,
      entries,
      total: entries.length,
    });
  }
  return groups.sort((a, b) => b.first.loggedInAt.localeCompare(a.first.loggedInAt));
}

/** "YYYY-MM-DD" + N days, naive arithmetic on the string (no TZ pitfalls). */
function addDaysUTC(dateISO: string, days: number): string {
  const [y, m, d] = dateISO.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Paginated history of one person: requested page + total. */
export async function listLogsByPersonDrizzle(
  personId: string,
  options: { offset: number; limit: number },
): Promise<LogPage> {
  const db = getDrizzleDb();
  const total = await db
    .select({ n: count() })
    .from(loginLogs)
    .where(eq(loginLogs.personId, personId));
  const rows = await db
    .select()
    .from(loginLogs)
    .where(eq(loginLogs.personId, personId))
    .orderBy(desc(loginLogs.loggedInAt))
    .limit(options.limit)
    .offset(options.offset);
  return { logs: rows.map(toLoginLog), total: Number(total[0]?.n ?? 0) };
}
