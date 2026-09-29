/**
 * PM Matcheadores — pure roster/profile helpers (client-safe, no DB).
 *
 * The global roster (`listMembersGlobalWithPerson`) arrives ordered by name
 * only, so the celula+name ordering happens here (same pattern as
 * `listUnifiedCalendar` in lib/services/timeoff.ts). A person maps to N
 * member rows across celulas; the roster collapses them into one row keyed
 * by the stable person id.
 */

export type RosterRow = {
  /** Stable person key (people.id) — profile link target. */
  personId: string;
  /** Preferred display name (people.display_name ?? members.name). */
  label: string;
  /** Owner celula of the first row, null when unknown. */
  celula: string | null;
  /** Every member row id backing this person (multi-celula fan-out). */
  memberIds: string[];
};

export type RosterInput = {
  personId: string | null;
  name: string;
  displayName: string | null;
  celula: string | null;
  id: string;
};

/**
 * Collapse global member rows into one row per person, ordered by
 * (celula, name) with the `es` locale. Rows without a person link are
 * skipped (homonym NULLs resolve manually, never in this directory).
 * Null celula sorts under the person's own name (fallback label).
 */
export function buildRoster(rows: RosterInput[]): RosterRow[] {
  const byPerson = new Map<string, RosterRow>();
  for (const row of rows) {
    if (!row.personId) continue;
    const label = row.displayName ?? row.name;
    const existing = byPerson.get(row.personId);
    if (existing) {
      existing.memberIds.push(row.id);
      continue;
    }
    byPerson.set(row.personId, {
      personId: row.personId,
      label,
      celula: row.celula,
      memberIds: [row.id],
    });
  }
  return [...byPerson.values()].sort(
    (a, b) =>
      (a.celula ?? a.label).localeCompare(b.celula ?? b.label, "es") ||
      a.label.localeCompare(b.label, "es"),
  );
}

/** Group an ordered roster by celula, preserving first-seen order. */
export function groupRosterByCelula(roster: RosterRow[]): Array<{ celula: string; rows: RosterRow[] }> {
  const groups = new Map<string, RosterRow[]>();
  for (const row of roster) {
    const key = row.celula ?? "Sin célula";
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.entries()].map(([celula, rows]) => ({ celula, rows }));
}

/** Merge member rows of one person into their backing member ids. */
export function memberIdsOfPerson(
  members: Array<{ id: string; personId: string | null }>,
  personId: string,
): string[] {
  return members.filter((m) => m.personId === personId).map((m) => m.id);
}

/** Minutes since 00:00 UTC of an ISO timestamp (-1 when unparseable). */
export function utcMinutesOfDay(iso: string): number {
  const time = iso.slice(11, 16);
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return -1;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** ART calendar day (YYYY-MM-DD) of a UTC ISO timestamp (UTC-3, no DST). */
export function artDayOf(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  return new Date(ms - 3 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * First login per ART day from a person's logs (ascending input assumed;
 * current log included — re-entries never count, same rule as the
 * late-login detector).
 */
export function firstLoginsPerDay(logs: Array<{ loggedInAt: string }>): Array<{ artDay: string; firstLoginAt: string }> {
  const firstByDay = new Map<string, string>();
  for (const log of logs) {
    const day = artDayOf(log.loggedInAt);
    if (!day || firstByDay.has(day)) continue;
    firstByDay.set(day, log.loggedInAt);
  }
  return [...firstByDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([artDay, firstLoginAt]) => ({ artDay, firstLoginAt }));
}
