import { toArgDate } from "@/lib/domain/date";
import { normalizePersonName } from "@/lib/domain/person";

export type CaptchaTaskRaw = {
  id: string;
  phone_id: string | null;
  host: string | null;
  provider: string | null;
  completion_reason: string;
  completed_by: string;
  created_at: number;
  claimed_at: number | null;
  completed_at: number | null;
};

export type CaptchaReason = "completed" | "timed_out" | "banned" | "other";

/** Raw `completion_reason` → canonical bucket (defensive: unknown → other). */
export function classifyCaptchaReason(reason: string): CaptchaReason {
  const normalized = (reason ?? "").trim().toLowerCase();
  if (normalized === "solved") return "completed";
  if (normalized === "timed_out" || normalized === "timed-out" || normalized === "timeout") return "timed_out";
  if (normalized.includes("bann")) return "banned";
  return "other";
}

/** Cadencia por defecto del tick de captcha en el worker: cada 2 minutos. */
export const CAPTCHA_SYNC_DEFAULT_MINUTES = 2;

/**
 * `CAPTCHA_SYNC_MINUTES` → intervalo en ms. Ausente o inválido (0, negativo,
 * texto) cae al default de 2 minutos; así todo el tracker tickea igual sin
 * depender de una env por deployment.
 */
export function captchaSyncIntervalMs(rawMinutes?: string | null): number {
  const minutes = Number(rawMinutes ?? CAPTCHA_SYNC_DEFAULT_MINUTES);
  const safe = Number.isFinite(minutes) && minutes > 0 ? minutes : CAPTCHA_SYNC_DEFAULT_MINUTES;
  return safe * 60_000;
}

/** Tope por defecto del backoff exponencial ante 429: 10 minutos. */
export const CAPTCHA_BACKOFF_DEFAULT_MAX_MINUTES = 10;

/** `CAPTCHA_BACKOFF_MAX_MINUTES` → tope en ms (ausente/inválido → 10 min). */
export function captchaBackoffMaxMs(rawMinutes?: string | null): number {
  const minutes = Number(rawMinutes ?? CAPTCHA_BACKOFF_DEFAULT_MAX_MINUTES);
  const safe =
    Number.isFinite(minutes) && minutes > 0 ? minutes : CAPTCHA_BACKOFF_DEFAULT_MAX_MINUTES;
  return safe * 60_000;
}

/**
 * Espera tras el 429 número `streak` (1 = primer 429). La secuencia arranca
 * en la cadencia base y duplica hasta el tope; al llegar al tope vuelve a la
 * base. Con base 2 min y tope 10 min: 2, 4, 8, 10, 2, 4, 8, 10…
 */
export function captchaBackoffMs(streak: number, baseIntervalMs: number, maxMs: number): number {
  if (!Number.isFinite(streak) || streak <= 0) return 0;
  const steps: number[] = [];
  for (let exponent = 0; ; exponent += 1) {
    const raw = baseIntervalMs * 2 ** exponent;
    steps.push(Math.min(raw, maxMs));
    if (raw >= maxMs) break;
  }
  const index = (Math.floor(streak) - 1) % steps.length;
  return steps[index]!;
}

/** Unix float seconds → ISO string (null when invalid). */export function captchaUnixToIso(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Unix float seconds → ART date YYYY-MM-DD (via completed wall clock). */
export function captchaUnixToArtDate(value: number | null | undefined): string | null {
  const iso = captchaUnixToIso(value);
  return iso ? toArgDate(iso) : null;
}

/** One task as the activity dialog consumes it (times in ISO + seconds). */
export type CaptchaUserTask = {
  id: string;
  phoneId: string | null;
  host: string | null;
  reason: string;
  claimedIso: string | null;
  completedIso: string | null;
  waitSeconds: number | null;
  resolveSeconds: number | null;
};

/** Minimal raw row shape needed to build the dialog tasks. */
export type CaptchaUserTaskRow = {
  id: string;
  phone_id: string | null;
  host: string | null;
  completion_reason: string;
  created_at: number | null;
  claimed_at: number | null;
  completed_at: number | null;
};

/** Raw captcha rows → activity tasks, ordered by claim time. */
export function toCaptchaUserTasks(rows: readonly CaptchaUserTaskRow[]): CaptchaUserTask[] {
  const tasks = rows.map((row) => {
    const wait =
      typeof row.created_at === "number" &&
      typeof row.claimed_at === "number" &&
      row.claimed_at >= row.created_at
        ? row.claimed_at - row.created_at
        : null;
    const resolve =
      typeof row.claimed_at === "number" &&
      typeof row.completed_at === "number" &&
      row.completed_at >= row.claimed_at
        ? row.completed_at - row.claimed_at
        : null;
    return {
      id: row.id,
      phoneId: row.phone_id,
      host: row.host,
      reason: row.completion_reason,
      claimedIso: captchaUnixToIso(row.claimed_at),
      completedIso: captchaUnixToIso(row.completed_at),
      waitSeconds: wait,
      resolveSeconds: resolve,
    };
  });
  return tasks.sort((a, b) => (a.claimedIso ?? "").localeCompare(b.claimedIso ?? ""));
}

export type CaptchaUserDayStats = {
  email: string;
  taken: number;
  completed: number;
  timedOut: number;
  banned: number;
  other: number;
  /** First seen in the day (min of claimed/completed ISO). */
  firstSeenIso: string | null;
  avgWaitSeconds: number | null;
  avgResolveSeconds: number | null;
};

/** Pure per-user aggregation for ONE ART date (callers filter by date first). */
export function aggregateCaptchaUserDay(tasks: CaptchaTaskRaw[]): CaptchaUserDayStats[] {
  const byUser = new Map<string, CaptchaTaskRaw[]>();
  for (const task of tasks) {
    const key = (task.completed_by ?? "").trim().toLowerCase();
    if (!key) continue;
    const group = byUser.get(key);
    if (group) group.push(task);
    else byUser.set(key, [task]);
  }
  const out: CaptchaUserDayStats[] = [];
  for (const [email, rows] of byUser) {
    let completed = 0;
    let timedOut = 0;
    let banned = 0;
    let other = 0;
    let firstSeenMs = Number.POSITIVE_INFINITY;
    let firstSeenIso: string | null = null;
    const waits: number[] = [];
    const resolves: number[] = [];
    for (const row of rows) {
      const bucket = classifyCaptchaReason(row.completion_reason);
      if (bucket === "completed") completed += 1;
      else if (bucket === "timed_out") timedOut += 1;
      else if (bucket === "banned") banned += 1;
      else other += 1;
      for (const candidate of [row.claimed_at, row.completed_at]) {
        if (typeof candidate !== "number" || !Number.isFinite(candidate)) continue;
        const ms = candidate * 1000;
        if (ms < firstSeenMs) {
          firstSeenMs = ms;
          firstSeenIso = new Date(ms).toISOString();
        }
      }
      if (
        typeof row.created_at === "number" &&
        typeof row.claimed_at === "number" &&
        Number.isFinite(row.created_at) &&
        Number.isFinite(row.claimed_at) &&
        row.claimed_at >= row.created_at
      ) {
        waits.push(row.claimed_at - row.created_at);
      }
      if (
        typeof row.claimed_at === "number" &&
        typeof row.completed_at === "number" &&
        Number.isFinite(row.claimed_at) &&
        Number.isFinite(row.completed_at) &&
        row.completed_at >= row.claimed_at
      ) {
        resolves.push(row.completed_at - row.claimed_at);
      }
    }
    const avg = (values: number[]): number | null =>
      values.length === 0 ? null : values.reduce((acc, v) => acc + v, 0) / values.length;
    out.push({
      email,
      taken: rows.length,
      completed,
      timedOut,
      banned,
      other,
      firstSeenIso,
      avgWaitSeconds: avg(waits),
      avgResolveSeconds: avg(resolves),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Roll-up diario (tabla `captcha_user_day_stats`)
//
// El crudo (`captcha_tasks`) se conserva 14 días. A partir de ahí la UI lee
// este agregado por (día, usuario), que tiene que reproducir EXACTAMENTE lo que
// hoy se calcula desde las tareas: conteos, motivos, primera/última hora y los
// dos histogramas de 30 minutos. Los promedios se derivan en caliente cuando la
// ventana todavía tiene crudo; el roll-up no los persiste.
// ---------------------------------------------------------------------------

/** Bloques densos de 30 min en ART (00:00 … 23:30). */
export const CAPTCHA_HALF_HOUR_BUCKETS = 48;

export function emptyHalfHourBuckets(): number[] {
  return new Array<number>(CAPTCHA_HALF_HOUR_BUCKETS).fill(0);
}

/** Índice de bloque de 30 min ART para un ISO, o null si no tiene hora válida. */
function halfHourIndexOf(iso: string | null): number | null {
  const minutes = captchaIsoToArtMinutes(iso);
  if (minutes === null) return null;
  const index = Math.floor(minutes / 30);
  return index >= 0 && index < CAPTCHA_HALF_HOUR_BUCKETS ? index : null;
}

function addHalfHour(iso: string | null, buckets: number[]): void {
  const index = halfHourIndexOf(iso);
  if (index === null) return;
  buckets[index] = (buckets[index] ?? 0) + 1;
}

/** Fila persistida del roll-up: una por (día ART, email). */
export type CaptchaUserDayRollup = {
  artDate: string;
  email: string;
  taken: number;
  completed: number;
  timedOut: number;
  banned: number;
  other: number;
  reasonCounts: Record<string, number>;
  firstClaimedAt: string | null;
  firstCompletedAt: string | null;
  lastCompletedAt: string | null;
  /** 48 bloques, solo `classifyCaptchaReason === "completed"` (chart de la página). */
  halfHourCompleted: number[];
  /** 48 bloques, cualquier `completed_at` (chart del diálogo). */
  halfHourAny: number[];
};

/** Lo mínimo que el fold necesita de una fila cruda de captcha. */
export type CaptchaRollupSourceRow = {
  completed_by: string | null;
  completion_reason: string | null;
  claimed_at: number | null;
  completed_at: number | null;
};

/**
 * Filas crudas de UN día ART → una fila de roll-up por email.
 *
 * Reusa `classifyCaptchaReason`, el mismo clasificador del dashboard, para que
 * completed/timed_out/banned/other no puedan divergir del cálculo en vivo.
 */
export function foldCaptchaUserDayRollup(
  rows: readonly CaptchaRollupSourceRow[],
  artDate: string,
): CaptchaUserDayRollup[] {
  const byEmail = new Map<string, CaptchaUserDayRollup>();
  for (const row of rows) {
    const email = (row.completed_by ?? "").trim().toLowerCase();
    if (!email) continue;
    let entry = byEmail.get(email);
    if (!entry) {
      entry = {
        artDate,
        email,
        taken: 0,
        completed: 0,
        timedOut: 0,
        banned: 0,
        other: 0,
        reasonCounts: {},
        firstClaimedAt: null,
        firstCompletedAt: null,
        lastCompletedAt: null,
        halfHourCompleted: emptyHalfHourBuckets(),
        halfHourAny: emptyHalfHourBuckets(),
      };
      byEmail.set(email, entry);
    }
    entry.taken += 1;
    const reason = (row.completion_reason ?? "unknown").trim().toLowerCase() || "unknown";
    entry.reasonCounts[reason] = (entry.reasonCounts[reason] ?? 0) + 1;
    const bucket = classifyCaptchaReason(reason);
    if (bucket === "completed") entry.completed += 1;
    else if (bucket === "timed_out") entry.timedOut += 1;
    else if (bucket === "banned") entry.banned += 1;
    else entry.other += 1;

    const claimedIso = captchaUnixToIso(row.claimed_at);
    if (claimedIso && (entry.firstClaimedAt === null || claimedIso < entry.firstClaimedAt)) {
      entry.firstClaimedAt = claimedIso;
    }
    const completedIso = captchaUnixToIso(row.completed_at);
    if (completedIso) {
      if (entry.firstCompletedAt === null || completedIso < entry.firstCompletedAt) {
        entry.firstCompletedAt = completedIso;
      }
      if (entry.lastCompletedAt === null || completedIso > entry.lastCompletedAt) {
        entry.lastCompletedAt = completedIso;
      }
      addHalfHour(completedIso, entry.halfHourAny);
      if (bucket === "completed") addHalfHour(completedIso, entry.halfHourCompleted);
    }
  }
  return [...byEmail.values()];
}

/** Roll-up de un rango: los mismos campos, sin el día. */
export type CaptchaRangeRollup = Omit<CaptchaUserDayRollup, "artDate">;

/** Suma los roll-ups diarios de un email en un solo resumen de rango. */
export function mergeCaptchaDayRollups(days: readonly CaptchaUserDayRollup[]): CaptchaRangeRollup[] {
  const byEmail = new Map<string, CaptchaRangeRollup>();
  for (const day of days) {
    let entry = byEmail.get(day.email);
    if (!entry) {
      entry = {
        email: day.email,
        taken: 0,
        completed: 0,
        timedOut: 0,
        banned: 0,
        other: 0,
        reasonCounts: {},
        firstClaimedAt: null,
        firstCompletedAt: null,
        lastCompletedAt: null,
        halfHourCompleted: emptyHalfHourBuckets(),
        halfHourAny: emptyHalfHourBuckets(),
      };
      byEmail.set(day.email, entry);
    }
    entry.taken += day.taken;
    entry.completed += day.completed;
    entry.timedOut += day.timedOut;
    entry.banned += day.banned;
    entry.other += day.other;
    for (const [reason, count] of Object.entries(day.reasonCounts)) {
      entry.reasonCounts[reason] = (entry.reasonCounts[reason] ?? 0) + count;
    }
    if (day.firstClaimedAt && (entry.firstClaimedAt === null || day.firstClaimedAt < entry.firstClaimedAt)) {
      entry.firstClaimedAt = day.firstClaimedAt;
    }
    if (
      day.firstCompletedAt &&
      (entry.firstCompletedAt === null || day.firstCompletedAt < entry.firstCompletedAt)
    ) {
      entry.firstCompletedAt = day.firstCompletedAt;
    }
    if (day.lastCompletedAt && (entry.lastCompletedAt === null || day.lastCompletedAt > entry.lastCompletedAt)) {
      entry.lastCompletedAt = day.lastCompletedAt;
    }
    for (let i = 0; i < CAPTCHA_HALF_HOUR_BUCKETS; i += 1) {
      entry.halfHourCompleted[i] = (entry.halfHourCompleted[i] ?? 0) + (day.halfHourCompleted[i] ?? 0);
      entry.halfHourAny[i] = (entry.halfHourAny[i] ?? 0) + (day.halfHourAny[i] ?? 0);
    }
  }
  return [...byEmail.values()];
}

/** Resumen de UN email en un rango: shape único para página, diálogo y célula. */
export type CaptchaRangeSummary = CaptchaUserDayStats & {
  reasonCounts: Record<string, number>;
  firstClaimedIso: string | null;
  firstCompletedIso: string | null;
  lastCompletedIso: string | null;
  halfHourCompleted: number[];
  halfHourAny: number[];
  /** false cuando parte del rango salió del roll-up: no hay promedios exactos. */
  hasAverages: boolean;
};

/**
 * Bloques densos → chart recortado a la ventana activa. Mismo criterio que
 * `halfHourCaptchaCompleted`: del primer al último bloque con movimiento.
 */
export function halfHourBucketsToChart(
  buckets: readonly number[],
): Array<{ label: string; completed: number }> {
  let first = -1;
  let last = -1;
  for (let i = 0; i < buckets.length; i += 1) {
    if ((buckets[i] ?? 0) <= 0) continue;
    if (first === -1) first = i;
    last = i;
  }
  if (first === -1) return [];
  const out: Array<{ label: string; completed: number }> = [];
  for (let i = first; i <= last; i += 1) {
    const minutes = i * 30;
    const label = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${minutes % 60 === 0 ? "00" : "30"}`;
    out.push({ label, completed: buckets[i] ?? 0 });
  }
  return out;
}

/** Bloques densos de 30 min → 24 horas (chart de la página). */
export function halfHourBucketsToHourly(
  buckets: readonly number[],
): Array<{ hour: number; label: string; completed: number }> {
  return Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${String(hour).padStart(2, "0")}:00`,
    completed: (buckets[hour * 2] ?? 0) + (buckets[hour * 2 + 1] ?? 0),
  }));
}

export type CaptchaRosterEntry = {
  email: string | null;
  personId: string | null;
  displayName: string | null;
  picture: string | null;
  celula: string | null;
};

export type CaptchaRankedRow = CaptchaUserDayStats & {
  displayName: string;
  picture: string | null;
  personId: string | null;
  celula: string | null;
};

/** Join user stats with the existing roster (email match, case-insensitive).
 * `manualLinks` (email → personId) prevalece sobre el automático, igual que
 * `rpc_person_links` en seguimiento: permite rescatar los "Sin célula". */
export function joinCaptchaWithRoster(
  stats: CaptchaUserDayStats[],
  roster: CaptchaRosterEntry[],
  manualLinks?: ReadonlyMap<string, string>,
): { ranked: CaptchaRankedRow[]; unmapped: CaptchaUserDayStats[] } {
  const byEmail = new Map<string, CaptchaRosterEntry>();
  const byPerson = new Map<string, CaptchaRosterEntry>();
  for (const entry of roster) {
    if (entry.personId && !byPerson.has(entry.personId)) byPerson.set(entry.personId, entry);
    if (!entry.email) continue;
    const key = entry.email.trim().toLowerCase();
    if (!key || byEmail.has(key)) continue;
    byEmail.set(key, entry);
  }
  const ranked: CaptchaRankedRow[] = [];
  const unmapped: CaptchaUserDayStats[] = [];
  for (const row of stats) {
    const manualPersonId = manualLinks?.get(row.email);
    const entry = (manualPersonId ? byPerson.get(manualPersonId) : undefined) ?? byEmail.get(row.email);
    if (!entry) {
      unmapped.push(row);
      continue;
    }
    ranked.push({
      ...row,
      displayName: entry.displayName ?? row.email,
      picture: entry.picture ?? null,
      personId: entry.personId,
      celula: entry.celula,
    });
  }
  return { ranked, unmapped };
}

/** Completed por hora ART (0-23) para el chart de franja del día. */
export function hourlyCaptchaCompleted(tasks: CaptchaTaskRaw[]): Array<{ hour: number; label: string; completed: number }> {
  const counts = new Array<number>(24).fill(0);
  for (const task of tasks) {
    if (classifyCaptchaReason(task.completion_reason) !== "completed") continue;
    if (typeof task.completed_at !== "number" || !Number.isFinite(task.completed_at)) continue;
    const hour = Number(
      new Intl.DateTimeFormat("es-AR", { hour: "2-digit", hour12: false, timeZone: "America/Argentina/Buenos_Aires" }).format(
        new Date(task.completed_at * 1000),
      ),
    );
    if (Number.isInteger(hour) && hour >= 0 && hour < 24) counts[hour]! += 1;
  }
  return counts.map((completed, hour) => ({ hour, label: `${String(hour).padStart(2, "0")}:00`, completed }));
}

/** Minutos ART desde medianoche para un ISO (null si inválido). */
export function captchaIsoToArtMinutes(iso: string | null): number | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("es-AR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "America/Argentina/Buenos_Aires",
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  const minute = Number(parts.find((p) => p.type === "minute")?.value);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  return hour * 60 + minute;
}

/**
 * Completed en bloques de 30 min recortados a la ventana activa (del primer
 * al último bloque con movimiento): el chart queda corto y legible en vez
 * de 24/48 barras vacías.
 */
export function halfHourCaptchaCompleted(completedIsos: Array<string | null>): Array<{ label: string; completed: number }> {
  const minutes: number[] = [];
  for (const iso of completedIsos) {
    const mins = captchaIsoToArtMinutes(iso);
    if (mins !== null) minutes.push(mins);
  }
  if (minutes.length === 0) return [];
  const first = Math.floor(Math.min(...minutes) / 30) * 30;
  const last = Math.floor(Math.max(...minutes) / 30) * 30;
  const buckets: Array<{ label: string; completed: number }> = [];
  for (let start = first; start <= last; start += 30) {
    const label = `${String(Math.floor(start / 60)).padStart(2, "0")}:${start % 60 === 0 ? "00" : "30"}`;
    buckets.push({ label, completed: 0 });
  }
  for (const mins of minutes) {
    const index = Math.floor((Math.floor(mins / 30) * 30 - first) / 30);
    if (index >= 0 && index < buckets.length) buckets[index]!.completed += 1;
  }
  return buckets;
}
/**
 * Cuentas de prueba que NUNCA entran al ranking que ve el empleado: no son
 * personas reales y distorsionan la célula. Mismo criterio (nombre + célula)
 * que el listado de ausentes del dashboard PM.
 */
export const CAPTCHA_EXCLUDED_RANKERS: ReadonlyArray<{ displayName: string; celula: string }> = [
  { displayName: "test", celula: "Celula 5" },
];

/** ¿La fila es una cuenta de prueba excluida del ranking? (sin distinguir mayúsculas). */
export function isExcludedCaptchaRanker(
  displayName: string | null | undefined,
  celula: string | null | undefined,
): boolean {
  const name = (displayName ?? "").trim().toLowerCase();
  const cell = (celula ?? "").trim().toLowerCase();
  if (!name || !cell) return false;
  return CAPTCHA_EXCLUDED_RANKERS.some(
    (entry) =>
      entry.displayName.trim().toLowerCase() === name && entry.celula.trim().toLowerCase() === cell,
  );
}

/**
 * Emails que pueden alimentar el ranking de las células dadas: los del roster
 * (people.google_email) + los vínculos manuales de esas mismas personas.
 * Es el límite de acceso de la vista personal: nunca devuelve emails de otra
 * célula ni de las cuentas de prueba.
 */
export function captchaCelulaEmails(
  roster: readonly CaptchaRosterEntry[],
  manualLinks: ReadonlyMap<string, string>,
  celulas: readonly string[],
): string[] {
  const targets = new Set(celulas.filter((celula) => celula.trim().length > 0));
  if (targets.size === 0) return [];
  const personEntry = new Map<string, CaptchaRosterEntry>();
  const emails = new Set<string>();
  for (const entry of roster) {
    if (entry.personId && !personEntry.has(entry.personId)) personEntry.set(entry.personId, entry);
    if (!entry.celula || !targets.has(entry.celula)) continue;
    if (isExcludedCaptchaRanker(entry.displayName, entry.celula)) continue;
    const email = entry.email?.trim().toLowerCase();
    if (email) emails.add(email);
  }
  for (const [email, personId] of manualLinks) {
    const key = email.trim().toLowerCase();
    if (!key) continue;
    const entry = personEntry.get(personId);
    // Sin member no hay match manual: `joinCaptchaWithRoster` cae al email
    // automático, así que el alcance tampoco debe descartarlo.
    if (!entry) continue;
    const allowed =
      !!entry.celula && targets.has(entry.celula) && !isExcludedCaptchaRanker(entry.displayName, entry.celula);
    // El vínculo manual prevalece sobre el match automático: si apunta a otra
    // célula, el email del roster deja de estar en alcance.
    if (allowed) emails.add(key);
    else emails.delete(key);
  }
  return [...emails].sort();
}

/** Completed ranking, optionally scoped to one celula (null = all). */
export function rankCaptchaCompleted(rows: CaptchaRankedRow[], celula: string | null): CaptchaRankedRow[] {
  const scoped = celula ? rows.filter((row) => row.celula === celula) : [...rows];
  return scoped.sort((a, b) => b.completed - a.completed || a.displayName.localeCompare(b.displayName, "es"));
}

/** Completed + banned ranking, optionally scoped to one celula (null = all). */
export function rankCaptchaCompletedPlusBanned(rows: CaptchaRankedRow[], celula: string | null): CaptchaRankedRow[] {
  const scoped = celula ? rows.filter((row) => row.celula === celula) : [...rows];
  return scoped.sort(
    (a, b) => b.completed + b.banned - (a.completed + a.banned) || a.displayName.localeCompare(b.displayName, "es"),
  );
}

/** Banned / timed-out ranking, optionally scoped to one celula (null = all). */
export function rankCaptchaFlagged(
  rows: CaptchaRankedRow[],
  kind: "banned" | "timed_out",
  celula: string | null,
): CaptchaRankedRow[] {
  const key = kind === "banned" ? "banned" : "timedOut";
  const scoped = (celula ? rows.filter((row) => row.celula === celula) : [...rows]).filter((row) => row[key] > 0);
  return scoped.sort((a, b) => b[key] - a[key] || a.displayName.localeCompare(b.displayName, "es"));
}

/** Roster members with no activity up to the tick (same celula scope rule).
 * `onLeavePersonIds` optionally excludes people on official non-short leave
 * (resolved by the caller via listOfficialOnDate + isShortLeaveType): short
 * leaves stay listed. Backwards-compatible: omitted = no leave filtering. */
export function captchaNotJoined(
  roster: CaptchaRosterEntry[],
  activeEmails: ReadonlySet<string>,
  celula: string | null,
  onLeavePersonIds?: ReadonlySet<string>,
): CaptchaRosterEntry[] {
  const normalizedActive = new Set<string>();
  for (const email of activeEmails) normalizedActive.add(email.trim().toLowerCase());
  return roster
    .filter((entry) => (celula ? entry.celula === celula : true))
    .filter((entry) => !entry.email || !normalizedActive.has(entry.email.trim().toLowerCase()))
    .filter((entry) => !entry.personId || !onLeavePersonIds?.has(entry.personId))
    .sort((a, b) => (a.displayName ?? "").localeCompare(b.displayName ?? "", "es"));
}

export type CaptchaSupervisorCandidate = { username: string; slackEmail?: string | null };

/**
 * Emails de supervisión SIN usuario en `users` (2026-11-23): `pm-plataforma`
 * resuelve captchas pero no está ligada a ninguna persona, así que se
 * hardcodea para que su trabajo caiga en el ranking de supervisores y no en el
 * de célula. Comparación por email normalizado, como el resto del split.
 */
export const CAPTCHA_EXTRA_SUPERVISOR_EMAILS: readonly string[] = ["pm-plataforma@grupokelsoft.com"];

/**
 * Sets de matching para sacar a los supervisores del ranking general: persona
 * canónica del username (supervisores con nombre) + emails corporativos
 * (username tipo email o `slack_email` del user — cubre usernames que no son
 * el email con el que trabajan captchas). Fuente: listGuardiasPreloadedUsers.
 */
export function captchaSupervisorSets(
  entries: readonly CaptchaSupervisorCandidate[],
): { personIds: Set<string>; emails: Set<string> } {
  const personIds = new Set<string>();
  const emails = new Set<string>();
  for (const entry of entries) {
    const canonical = normalizePersonName(entry.username);
    if (canonical) personIds.add(canonical);
    if (entry.username.includes("@")) emails.add(entry.username.trim().toLowerCase());
    const slackEmail = entry.slackEmail?.trim().toLowerCase();
    if (slackEmail) emails.add(slackEmail);
  }
  for (const email of CAPTCHA_EXTRA_SUPERVISOR_EMAILS) {
    const key = email.trim().toLowerCase();
    if (key) emails.add(key);
  }
  return { personIds, emails };
}

export type CaptchaSupervisorSplit = {
  workers: CaptchaRankedRow[];
  supervisors: CaptchaRankedRow[];
  unmappedRest: CaptchaUserDayStats[];
};

/**
 * Partición supervisores al fondo: todo lo matcheable con un supervisor
 * (por personId o por email) sale de los rankings de trabajadores y forma
 * el ranking de supervisores. Los no matcheables con nadie siguen en
 * "Sin célula" para vínculo manual.
 */
export function splitCaptchaSupervisors(
  ranked: CaptchaRankedRow[],
  unmapped: CaptchaUserDayStats[],
  supervisorPersonIds: ReadonlySet<string>,
  supervisorEmails: ReadonlySet<string>,
): CaptchaSupervisorSplit {
  const normalizedEmails = new Set<string>();
  for (const email of supervisorEmails) normalizedEmails.add(email.trim().toLowerCase());
  const workers: CaptchaRankedRow[] = [];
  const supervisors: CaptchaRankedRow[] = [];
  for (const row of ranked) {
    const isSupervisor =
      (row.personId !== null && supervisorPersonIds.has(row.personId)) || normalizedEmails.has(row.email);
    if (isSupervisor) supervisors.push(row);
    else workers.push(row);
  }
  const unmappedRest: CaptchaUserDayStats[] = [];
  for (const entry of unmapped) {
    if (normalizedEmails.has(entry.email)) {
      supervisors.push({
        ...entry,
        displayName: entry.email,
        picture: null,
        personId: null,
        celula: null,
      });
    } else {
      unmappedRest.push(entry);
    }
  }
  // Mismo criterio que el ranking general (2026-11-23): completed + banned,
  // no solo completed. Un supervisor con baneos aporta al total igual que uno
  // con tareas resueltas.
  supervisors.sort(
    (a, b) =>
      b.completed + b.banned - (a.completed + a.banned) || a.displayName.localeCompare(b.displayName, "es"),
  );
  return { workers, supervisors, unmappedRest };
}

export type CaptchaSessionInput = { claimedMs: number | null; completedMs: number | null };

export type CaptchaSession = {
  startMs: number;
  endMs: number;
  taskCount: number;
};

/**
 * Seguidillas de captcha de UN usuario en UN día: tareas ordenadas por claimed
 * encadenadas mientras el hueco entre `completed` anterior y `claimed`
 * siguiente no supere `bridgeSeconds`. Solo califican las que duran
 * `minSessionSeconds` o más (default 120s / 600s): las cortas no excusan
 * baches. Entradas inválidas (sin tiempos o fin <= inicio) se ignoran.
 */
export function buildCaptchaSessions(
  tasks: CaptchaSessionInput[],
  bridgeSeconds = 120,
  minSessionSeconds = 600,
): CaptchaSession[] {
  const spans: Array<{ startMs: number; endMs: number }> = [];
  for (const task of tasks) {
    if (
      typeof task.claimedMs !== "number" ||
      typeof task.completedMs !== "number" ||
      !Number.isFinite(task.claimedMs) ||
      !Number.isFinite(task.completedMs) ||
      !(task.completedMs > task.claimedMs)
    ) {
      continue;
    }
    spans.push({ startMs: task.claimedMs, endMs: task.completedMs });
  }
  spans.sort((a, b) => a.startMs - b.startMs);
  const sessions: CaptchaSession[] = [];
  let current: { startMs: number; endMs: number; taskCount: number } | null = null;
  for (const span of spans) {
    if (current && span.startMs - current.endMs <= bridgeSeconds * 1000) {
      current = {
        startMs: current.startMs,
        endMs: Math.max(current.endMs, span.endMs),
        taskCount: current.taskCount + 1,
      };
      continue;
    }
    if (current && current.endMs - current.startMs >= minSessionSeconds * 1000) {
      sessions.push({ startMs: current.startMs, endMs: current.endMs, taskCount: current.taskCount });
    }
    current = { startMs: span.startMs, endMs: span.endMs, taskCount: 1 };
  }
  if (current && current.endMs - current.startMs >= minSessionSeconds * 1000) {
    sessions.push({ startMs: current.startMs, endMs: current.endMs, taskCount: current.taskCount });
  }
  return sessions;
}

/** Evidencia legible de una sesión para auditoría ("Captcha: 23 tareas 09:31–10:14"). */
export function describeCaptchaSession(session: CaptchaSession): string {
  const fmt = (ms: number): string =>
    new Intl.DateTimeFormat("es-AR", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "America/Argentina/Buenos_Aires",
    }).format(new Date(ms));
  return `Captcha: ${session.taskCount} tareas ${fmt(session.startMs)}–${fmt(session.endMs)}`;
}
