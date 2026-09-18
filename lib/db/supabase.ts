/**
 * Supabase data client for slices 01-02 (`holidays` + cache meta + removals) — SERVER-ONLY.
 *
 * Never import this module from client components: it uses
 * SUPABASE_SERVICE_ROLE_KEY, which must never reach the browser.
 * Zero new dependencies — native fetch against PostgREST.
 *
 * libsql (lib/db/query.ts + lib/db/repos/*) stays the live path.
 * Everything here runs behind it and changes no current behavior.
 */

export type HolidaySource = "api" | "override" | "fallback" | "manual";

export type Holiday = {
  date: string;
  name: string;
  type: string;
  source: HolidaySource;
};

export type NewHoliday = Holiday;

function getConfig(): { baseUrl: string; serviceKey: string } {
  const baseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!baseUrl || !serviceKey) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
  }
  return { baseUrl: baseUrl.replace(/\/$/, ""), serviceKey };
}

async function sbRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { baseUrl, serviceKey } = getConfig();
  const response = await fetch(`${baseUrl}/rest/v1${path}`, {
    ...init,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Supabase request failed (${response.status}): ${body.slice(0, 300)}`);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

/** Holidays within an inclusive date range, ordered by date (mirrors getHolidaysByRange). */
export async function listHolidaysByRangeSb(from: string, to: string): Promise<Holiday[]> {
  return sbRequest<Holiday[]>(
    `/holidays?select=date,name,type,source&date=gte.${from}&date=lte.${to}&order=date.asc`,
  );
}

/** Single holiday by date (Postgres DATE serializes back as YYYY-MM-DD). */
export async function getHolidayByDateSb(date: string): Promise<Holiday | undefined> {
  const rows = await sbRequest<Holiday[]>(`/holidays?select=date,name,type,source&date=eq.${date}`);
  return rows[0];
}

/**
 * Insert or replace a holiday by date (mirrors upsertHolidays).
 * PostgREST merge-duplicates maps 1:1 to the repo's ON CONFLICT DO UPDATE.
 */
export async function upsertHolidaySb(holiday: NewHoliday): Promise<Holiday> {
  const rows = await sbRequest<Holiday[]>("/holidays", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify(holiday),
  });
  const row = rows[0];
  if (!row) throw new Error(`Holiday ${holiday.date} could not be read after upsert.`);
  return row;
}

/** Partial update of one holiday (name/type/source only — date is the key). */
export async function updateHolidaySb(
  date: string,
  patch: Partial<Pick<Holiday, "name" | "type" | "source">>,
): Promise<Holiday | undefined> {
  const rows = await sbRequest<Holiday[]>(`/holidays?date=eq.${date}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(patch),
  });
  return rows[0];
}

/** Delete one holiday. Used by the spike verify script for cleanup. */
export async function deleteHolidaySb(date: string): Promise<boolean> {
  const rows = await sbRequest<Holiday[]>(`/holidays?date=eq.${date}`, {
    method: "DELETE",
    headers: { Prefer: "return=representation" },
  });
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Slice 02 — holidays_cache_meta (opaque string KV, e.g. `last_fetch`).
// Mirrors getHolidayMeta / setHolidayMeta in lib/db/repos/holidays.ts.
// ---------------------------------------------------------------------------

export type HolidayCacheMeta = {
  key: string;
  value: string;
};

/** Read one cache-meta value by key (e.g. `last_fetch`), or undefined. */
export async function getHolidayMetaSb(key: string): Promise<string | undefined> {
  const rows = await sbRequest<HolidayCacheMeta[]>(
    `/holidays_cache_meta?select=value&key=eq.${encodeURIComponent(key)}`,
  );
  return rows[0]?.value;
}

/**
 * Insert or replace a cache-meta entry (mirrors the repo's
 * ON CONFLICT (key) DO UPDATE).
 */
export async function setHolidayMetaSb(key: string, value: string): Promise<HolidayCacheMeta> {
  const rows = await sbRequest<HolidayCacheMeta[]>("/holidays_cache_meta", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify({ key, value }),
  });
  const row = rows[0];
  if (!row) throw new Error(`Cache meta ${key} could not be read after upsert.`);
  return row;
}

/** Delete one cache-meta entry. Used by the spike verify script for cleanup. */
export async function deleteHolidayMetaSb(key: string): Promise<boolean> {
  const rows = await sbRequest<HolidayCacheMeta[]>(
    `/holidays_cache_meta?key=eq.${encodeURIComponent(key)}`,
    {
      method: "DELETE",
      headers: { Prefer: "return=representation" },
    },
  );
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Slice 02 — holiday_removals (PM-cancelled dates the daily sync must skip).
// Mirrors addHolidayRemoval / clearHolidayRemoval / listHolidayRemovals.
// ---------------------------------------------------------------------------

export type HolidayRemoval = {
  /** ISO date (YYYY-MM-DD). Postgres DATE serializes back in this shape. */
  date: string;
  /** ART ISO date the removal was recorded (YYYY-MM-DD). */
  removed_at: string;
};

/** All PM-cancelled dates, ordered ascending (mirrors listHolidayRemovals). */
export async function listHolidayRemovalsSb(): Promise<string[]> {
  const rows = await sbRequest<Pick<HolidayRemoval, "date">[]>(
    "/holiday_removals?select=date&order=date.asc",
  );
  return rows.map((row) => row.date);
}

/**
 * Record a date as cancelled (mirrors `INSERT OR IGNORE INTO holiday_removals`:
 * an existing row keeps its original `removed_at`).
 * PostgREST `ignore-duplicates` is the 1:1 map of INSERT OR IGNORE.
 */
export async function addHolidayRemovalSb(date: string, removedAt: string): Promise<void> {
  await sbRequest<HolidayRemoval[]>("/holiday_removals", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
    body: JSON.stringify({ date, removed_at: removedAt }),
  });
}

/** Read one removal by date (Postgres DATE serializes back as YYYY-MM-DD). */
export async function getHolidayRemovalSb(date: string): Promise<HolidayRemoval | undefined> {
  const rows = await sbRequest<HolidayRemoval[]>(`/holiday_removals?select=date,removed_at&date=eq.${date}`);
  return rows[0];
}

/** Lift a cancellation (mirrors clearHolidayRemoval). */
export async function clearHolidayRemovalSb(date: string): Promise<boolean> {
  const rows = await sbRequest<HolidayRemoval[]>(`/holiday_removals?date=eq.${date}`, {
    method: "DELETE",
    headers: { Prefer: "return=representation" },
  });
  return rows.length > 0;
}
