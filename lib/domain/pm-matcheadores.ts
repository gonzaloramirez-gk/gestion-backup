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
  /** people.picture (Google photo) — null when never linked via OAuth. */
  picture: string | null;
};

export type RosterInput = {
  personId: string | null;
  name: string;
  displayName: string | null;
  celula: string | null;
  id: string;
  /** people.picture — opcional para no romper llamadas existentes. */
  picture?: string | null;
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
      // Primera foto válida gana: la persona puede tener filas con y sin OAuth.
      if (!existing.picture && row.picture) existing.picture = row.picture;
      continue;
    }
    byPerson.set(row.personId, {
      personId: row.personId,
      label,
      celula: row.celula,
      memberIds: [row.id],
      picture: row.picture ?? null,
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

/**
 * Agrupa personas con tardíos por célula para la pestaña Tardíos. El orden
 * de grupos es el mismo del roster de Todos (comparación es-locale plana
 * sobre la célula, igual que `buildRoster`, sin colación numérica: para
 * células 1–7 el resultado coincide con el numérico) y las personas quedan
 * alfabéticas (es locale) dentro de cada grupo. La única diferencia con el
 * roster es la cola: acá la célula nula cae siempre al final bajo
 * "Sin célula" (misma etiqueta que `groupRosterByCelula`) en vez de
 * intercalarse por nombre, para que el grupo quede predecible al buscar.
 */
export function groupTardiosByCelula<T extends { celula: string | null; label: string }>(
  persons: readonly T[],
): Array<{ celula: string; rows: T[] }> {
  const ordered = [...persons].sort((a, b) => {
    if (a.celula == null && b.celula == null) return a.label.localeCompare(b.label, "es");
    if (a.celula == null) return 1;
    if (b.celula == null) return -1;
    return a.celula.localeCompare(b.celula, "es") || a.label.localeCompare(b.label, "es");
  });
  const groups = new Map<string, T[]>();
  for (const person of ordered) {
    const key = person.celula ?? "Sin célula";
    const list = groups.get(key);
    if (list) list.push(person);
    else groups.set(key, [person]);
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

/** Campos que ordenan un registro de seguimiento en una cronología. */
export type ChronologicalRecord = {
  recordDate: string
  createdAt: string
  createdSequence: number
  id: string
}

/**
 * Newest-first chronological order of a person's tracking records.
 *
 * Replica el orden del service (`sortDesc` en lib/services/tracking.ts):
 * recordDate → createdAt → createdSequence → id. El desempate final por id
 * importa porque dos supervisores pueden cargar el mismo día: sin él el
 * orden de las páginas de historial cambia entre renders.
 */
export function sortNewestFirst<T extends { record: ChronologicalRecord }>(
  entries: readonly T[],
): T[] {
  return [...entries].sort((a, b) => {
    if (a.record.recordDate !== b.record.recordDate) {
      return b.record.recordDate.localeCompare(a.record.recordDate)
    }
    if (a.record.createdAt !== b.record.createdAt) {
      return b.record.createdAt.localeCompare(a.record.createdAt)
    }
    if (a.record.createdSequence !== b.record.createdSequence) {
      return b.record.createdSequence - a.record.createdSequence
    }
    return b.record.id.localeCompare(a.record.id)
  })
}

export type ListPage<T> = {
  items: T[]
  page: number
  totalPages: number
  total: number
}

/**
 * Una página de una lista en memoria, con el mismo recorte que el bloque
 * "Accesos": un número fuera de rango cae en la última página con elementos en
 * lugar de mostrar un vacío. El total se mantiene para el rótulo del bloque.
 */
export function paginateList<T>(items: readonly T[], requestedPage: number, pageSize: number): ListPage<T> {
  const total = items.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(Math.max(1, requestedPage), totalPages)
  const start = (page - 1) * pageSize
  return { items: items.slice(start, start + pageSize), page, totalPages, total }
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

/**
 * Mes mínimo navegable de la pestaña Tardíos de /pm/matcheadores. Los
 * login_logs previos son escasos o heredados del arranque del tracking
 * (2025): el piso evita paseos sin datos y bounds absurdos hacia atrás.
 */
export const MATCHEADORES_TARDIOS_MIN_MONTH = "2025-01";

const MESES_ES = [
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
] as const;

/** "2026-09" → "Septiembre 2026" (rótulo de grupo y selector de mes). */
export function monthLabelEs(month: string): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match) return month;
  return `${MESES_ES[Number(match[2]) - 1]} ${match[1]}`;
}

/** ¿Mes calendario válido en forma "YYYY-MM"? */
export function isMonthParam(value: string | undefined): value is string {
  return typeof value === "string" && /^(\d{4})-(0[1-9]|1[0-2])$/.test(value);
}

/** Primer y último día calendario del mes "YYYY-MM". */
export function monthBounds(month: string): { firstDay: string; lastDay: string } {
  const [y, m] = month.split("-").map(Number);
  const firstDay = `${y}-${String(m).padStart(2, "0")}-01`;
  const lastDay = `${y}-${String(m).padStart(2, "0")}-${new Date(y, m, 0).getDate()}`;
  return { firstDay, lastDay };
}

/**
 * Bounds UTC de queryFirstLogins para un mes: la jornada ART corta a las
 * 08:00 ([D 11:00Z, D+1 11:00Z)), la misma convención que getPmDashboard.
 */
export function monthLoginBounds(month: string): [string, string] {
  const { firstDay, lastDay } = monthBounds(month);
  const [y, m, d] = lastDay.split("-").map(Number);
  const last = new Date(y, m - 1, d);
  last.setDate(last.getDate() + 1);
  const after = `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, "0")}-${String(last.getDate()).padStart(2, "0")}`;
  return [`${firstDay}T11:00:00.000Z`, `${after}T11:00:00.000Z`];
}

/**
 * Mes pedido (?mes=) saneado para la pestaña Tardíos: inválido o ausente →
 * mes actual; cota superior = mes actual (sin futuro); cota inferior =
 * MATCHEADORES_TARDIOS_MIN_MONTH. `today` inyectable para tests.
 */
export function resolveTardiosMonth(param: string | undefined, today: string): string {
  const current = today.slice(0, 7);
  if (!isMonthParam(param)) return current;
  if (param > current) return current;
  if (param < MATCHEADORES_TARDIOS_MIN_MONTH) return MATCHEADORES_TARDIOS_MIN_MONTH;
  return param;
}

/** Mes anterior/siguiente ("2026-09", -1 → "2026-08"; cruza años). */
export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const date = new Date(y, m - 1 + delta, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

/** Días inclusive de un rango [start, end] ("3 días", "1 día"). */
export function spanLabel(startDate: string, endDate: string): string {
  const [sy, sm, sd] = startDate.split("-").map(Number);
  const [ey, em, ed] = endDate.split("-").map(Number);
  const days = Math.max(
    1,
    Math.round((new Date(ey, em - 1, ed).getTime() - new Date(sy, sm - 1, sd).getTime()) / 86_400_000) + 1,
  );
  return `${days} ${days === 1 ? "día" : "días"}`;
}

export type MonthGroup<T> = {
  /** Mes del grupo en forma "YYYY-MM". */
  month: string;
  /** Rótulo localizado ("Septiembre 2026"). */
  label: string;
  items: T[];
};

/**
 * Registros con startDate ordenados startDate desc y agrupados por mes de
 * inicio (meses también desc). La pestaña Sanciones la usa tal cual: un
 * renglón por sanción bajo el encabezado de su mes.
 */
export function groupByStartMonth<T extends { startDate: string }>(items: readonly T[]): Array<MonthGroup<T>> {
  const ordered = [...items].sort((a, b) => b.startDate.localeCompare(a.startDate));
  const groups = new Map<string, T[]>();
  for (const item of ordered) {
    const month = item.startDate.slice(0, 7);
    const list = groups.get(month);
    if (list) list.push(item);
    else groups.set(month, [item]);
  }
  return [...groups.entries()].map(([month, monthItems]) => ({
    month,
    label: monthLabelEs(month),
    items: monthItems,
  }));
}

/** Fila de primer ingreso tal como la devuelve queryFirstLogins. */
export type FirstLoginInput = {
  personId: string;
  personName: string | null;
  artDay: string;
  firstLogin: string;
  picture: string | null;
};

export type PersonLateDay = {
  artDay: string;
  firstLoginAt: string;
  late: boolean;
  minutesLate: number;
};

export type PersonLateSummary = {
  personId: string;
  personName: string | null;
  picture: string | null;
  /** Jornadas del mes con primer ingreso tardío. */
  lateDays: number;
  /** Primer ingreso por jornada (solo días con ingreso). */
  byDay: PersonLateDay[];
};

/**
 * Tardíos por persona desde las filas de queryFirstLogins (una por
 * persona-jornada). Regla de inclusión: solo personas con ≥1 día tardío
 * (límite estrictamente mayor a lateCutoffMinutes, la misma regla 09:30 del
 * detector, el dashboard y el perfil); orden alfabético es-locale por nombre
 * (la pestaña Tardíos lista personas, no un ranking). Días duplicados
 * colapsan al primer ingreso más temprano.
 */
export function summarizeLateByPerson(
  rows: readonly FirstLoginInput[],
  lateCutoffMinutes: number,
): PersonLateSummary[] {
  const byPerson = new Map<string, PersonLateSummary>();
  for (const row of rows) {
    let summary = byPerson.get(row.personId);
    if (!summary) {
      summary = { personId: row.personId, personName: row.personName, picture: row.picture, lateDays: 0, byDay: [] };
      byPerson.set(row.personId, summary);
    }
    if (!summary.personName && row.personName) summary.personName = row.personName;
    if (!summary.picture && row.picture) summary.picture = row.picture;
    const existing = summary.byDay.find((d) => d.artDay === row.artDay);
    if (existing) {
      if (row.firstLogin < existing.firstLoginAt) {
        const minutes = utcMinutesOfDay(row.firstLogin);
        const late = minutes > lateCutoffMinutes;
        if (existing.late && !late) summary.lateDays -= 1;
        if (!existing.late && late) summary.lateDays += 1;
        existing.firstLoginAt = row.firstLogin;
        existing.late = late;
        existing.minutesLate = late ? minutes - lateCutoffMinutes : 0;
      }
      continue;
    }
    const minutes = utcMinutesOfDay(row.firstLogin);
    const late = minutes > lateCutoffMinutes;
    if (late) summary.lateDays += 1;
    summary.byDay.push({
      artDay: row.artDay,
      firstLoginAt: row.firstLogin,
      late,
      minutesLate: late ? minutes - lateCutoffMinutes : 0,
    });
  }
  return [...byPerson.values()]
    .filter((summary) => summary.lateDays > 0)
    .sort((a, b) => (a.personName ?? "").localeCompare(b.personName ?? "", "es"));
}
