/**
 * Wordle/Liga — núcleo puro (sin I/O, sin DB).
 *
 * Porte de `wordle-react-clone/api/_lib/league.ts`, conservando la paridad de
 * comportamiento con el juego original: corte diario 09:00 ART, renovación en
 * días laborables, scoring por intentos, racha sobre días ganados, y la
 * evaluación Wordle estándar en dos pasadas (letras repetidas).
 *
 * La parte que tocaba Turso por HTTP (`pipeline`, `getAttempt`, rankings,
 * streaks contra DB) vive en la capa de datos; acá quedan sólo funciones puras
 * y testeables. La solución NUNCA sale de estas funciones hacia el cliente: la
 * evaluación ocurre server-side en los Route Handlers.
 */

export const LEAGUE_TIMEZONE = process.env.LEAGUE_TIMEZONE || "America/Argentina/Buenos_Aires"
export const LEAGUE_START_DATE = process.env.LEAGUE_START_DATE || "2026-10-05"
/**
 * Cierre de la liga (2026-11-24): desde esta fecha de juego el estado es
 * `finished` y la vista muestra el podio final. La última palabra fue el
 * viernes 2026-11-20; el lunes 23 es feriado (Soberanía trasladada), por eso
 * el cierre cae el martes 24.
 */
export const LEAGUE_END_DATE = process.env.LEAGUE_END_DATE || "2026-11-24"

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
/** Patrón de palabra de N letras A-Z (incluye Ñ), como en el juego original. */
export function wordPattern(wordLength: number): RegExp {
  return new RegExp(`^[A-ZÑ]{${Math.trunc(wordLength)}}$`)
}
/** Default histórico: la liga arrancó con 5 letras. */
const WORD_RE = wordPattern(5)

export const TILE_RANK: Record<string, number> = { absent: 0, present: 1, correct: 2 }
export type TileState = "correct" | "present" | "absent"

/** Partes de la fecha/hora en la zona de la liga. `hour` 24 = medianoche. */
function tzParts(now: Date, tz: string): { ymd: string; hour: number } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]))
  return { ymd: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) }
}

export const addDays = (ymd: string, n: number): string => {
  const d = new Date(`${ymd}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/**
 * Fecha de juego para un instante: renueva a las 09:00 ART. Antes de las 09:00
 * sigue contando el día calendario anterior. Argentina es UTC-3 fijo (sin DST).
 */
export function getPlayDate(now: Date = new Date(), tz: string = LEAGUE_TIMEZONE): string {
  const { ymd, hour } = tzParts(now, tz)
  const h = hour === 24 ? 0 : hour
  return h < 9 ? addDays(ymd, -1) : ymd
}

export function isWeekend(ymd: string): boolean {
  const dow = new Date(`${ymd}T12:00:00Z`).getUTCDay()
  return dow === 0 || dow === 6
}

/**
 * Feriados de la liga: no hay Wordle y la racha no se corta. Se mantiene acá
 * (y no en la tabla `holidays`) porque el cliente también calcula la racha y
 * el countdown; una env del servidor no llegaría al bundle del navegador.
 * Al sumar un feriado, agregarlo también acá.
 */
export const WORDLE_HOLIDAYS: ReadonlySet<string> = new Set([
  "2026-11-09", // Visita del papa León XIV
  "2026-11-10", // Feriado
  "2026-11-23", // Día de la Soberanía Nacional (trasladado del 20/11)
])

export function isWordleHoliday(ymd: string): boolean {
  return WORDLE_HOLIDAYS.has(ymd)
}

/** Día sin juego: fin de semana o feriado. */
export function isNonWorkingDay(ymd: string): boolean {
  return isWeekend(ymd) || isWordleHoliday(ymd)
}

const DAY_MS = 24 * 3600 * 1000

/**
 * Milisegundos hasta el próximo arranque de jornada: 09:00 ART (12:00 UTC) del
 * próximo día LABORABLE. Sábados, domingos y feriados no hay juego: el viernes
 * apunta al próximo día hábil (la liga y la racha son de lunes a viernes, sin
 * feriados).
 */
export function msUntilNextWord(now: number): number {
  const d = new Date(now)
  let target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0)
  if (target <= now) target += DAY_MS
  while (isNonWorkingDay(new Date(target).toISOString().slice(0, 10))) target += DAY_MS
  return target - now
}

/** Cantidad de días laborables (lun–vie, sin feriados) desde start..playDate inclusive; -1 si playDate < start. */
export function laborableIndex(playDate: string, startDate: string = LEAGUE_START_DATE): number {
  if (!DATE_RE.test(playDate) || !DATE_RE.test(startDate)) return -1
  if (playDate < startDate) return -1
  let count = 0
  let cur = startDate
  while (cur <= playDate) {
    if (!isNonWorkingDay(cur)) count += 1
    cur = addDays(cur, 1)
  }
  return count - 1
}

/** Día laborable anterior a `ymd` (salta fines de semana y feriados hacia atrás). */
export function prevLaborable(ymd: string): string {
  let cur = addDays(ymd, -1)
  while (isNonWorkingDay(cur)) cur = addDays(cur, -1)
  return cur
}

/**
 * Última fecha de juego con palabra: el día laborable anterior al cierre.
 * Con el cierre el martes 2026-11-24 (y el 23 feriado) devuelve 2026-11-20.
 * La usa el ranking final para calcular la racha "congelada" del último día
 * jugado en vez de la de hoy (que daría 0 para todos).
 */
export function finalStreakDate(): string {
  return prevLaborable(LEAGUE_END_DATE)
}

export interface DailyEntry {
  word: string
  hint: string
}

export type WordStatus = "ok" | "paused_weekend" | "paused_holiday" | "not_started" | "finished" | "misconfigured_word" | "no_word"

export interface WordForDateResult {
  word: string | null
  status: WordStatus
  index: number
}

/**
 * Palabra del día para una fecha de juego. `words` es la lista sembrada de
 * palabras diarias (índice laborable). La palabra sólo se entrega cuando el
 * estado es `ok`; el cliente nunca debe recibir la palabra de otro modo.
 */
export function wordForDate(playDate: string, words: DailyEntry[]): WordForDateResult {
  if (playDate >= LEAGUE_END_DATE) return { word: null, status: "finished", index: -1 }
  if (isWeekend(playDate)) return { word: null, status: "paused_weekend", index: -1 }
  if (isWordleHoliday(playDate)) return { word: null, status: "paused_holiday", index: -1 }
  const index = laborableIndex(playDate)
  if (index < 0) return { word: null, status: "not_started", index }
  if (index >= words.length) return { word: null, status: "finished", index }
  const word = words[index]?.word ?? null
  if (!word || !WORD_RE.test(word)) return { word: null, status: "misconfigured_word", index }
  return { word, status: "ok", index }
}

/**
 * Scoring proporcional a los intentos permitidos: 1º=N … Nº=1, fallar=0.
 * N=6 histórico (verbatim de la regla del juego original); 6 letras usa N=8
 * (decisión del usuario 2026-10-16). Con pista usada, ganar vale 1 punto.
 */
export function scoreForAttempts(attemptsUsed: number, won: boolean, hintUsed = false, guessesAllowed = 6): number {
  if (!won) return 0
  if (hintUsed) return 1
  if (attemptsUsed < 1 || attemptsUsed > guessesAllowed) return 0
  return guessesAllowed + 1 - attemptsUsed
}

/** Formato de la palabra del día para la longitud vigente (default: 5, histórico). */
export function isValidWordFormat(word: string, wordLength = 5): boolean {
  return wordPattern(wordLength).test(word)
}

/** Puestos visibles del ranking en las vistas de jugador (liga de 90+ personas). */
export const RANKING_TOP = 10

/**
 * Filas visibles del ranking para un jugador: Top N + SU propia fila cuando
 * quedó afuera del top (así la liga completa no llena la vista y cada uno se
 * sigue viendo). `ownIndex` es 0-based (-1 si no está en la tabla).
 */
export function rankingRowsWithOwn<T extends { email: string }>(
  rows: readonly T[],
  own: string,
  limit = RANKING_TOP,
): { top: T[]; ownRow: T | null; ownIndex: number } {
  const ownIndex = own ? rows.findIndex((r) => r.email === own) : -1
  return {
    top: rows.slice(0, limit),
    ownRow: ownIndex >= limit ? rows[ownIndex] ?? null : null,
    ownIndex,
  }
}

/** Grupo del podio final: mismo puntaje = mismo puesto. */
export type FinalPodiumGroup<T> = {
  /** Puesto 1-based con ranking denso (1, 1, 2, 3…). */
  rank: number
  players: T[]
}

/**
 * Agrupa el ranking final por PUNTAJE (2026-11-20): los que tienen los mismos
 * puntos comparten puesto y se muestran juntos; el grupo siguiente toma el
 * puesto inmediato (ranking denso: 1, 1, 2, 3). Orden de entrada ya viene por
 * total/wins desc; el sort por total es estable y conserva ese desempate.
 */
export function groupFinalPodium<T extends { total: number }>(
  rows: readonly T[],
): FinalPodiumGroup<T>[] {
  const groups: FinalPodiumGroup<T>[] = []
  for (const row of [...rows].sort((a, b) => b.total - a.total)) {
    const last = groups[groups.length - 1]
    if (last && last.players[0]!.total === row.total) {
      last.players.push(row)
      continue
    }
    groups.push({ rank: groups.length + 1, players: [row] })
  }
  return groups
}

/**
 * Resuelve la palabra del día POR FECHA (fuente: daily_words). Es lo que usa
 * el juego: si gonza guarda la palabra de hoy en /juridico, el juego de hoy
 * la usa. No depende de índices ni de sembrar todos los días sin huecos.
 * `wordLength` valida el formato contra la longitud vigente (default: 5).
 */
export function resolveWordForPlayDate(
  playDate: string,
  entry: DailyEntry | null,
  wordLength = 5,
): WordForDateResult {
  if (playDate >= LEAGUE_END_DATE) return { word: null, status: "finished", index: -1 }
  if (isWeekend(playDate)) return { word: null, status: "paused_weekend", index: -1 }
  if (isWordleHoliday(playDate)) return { word: null, status: "paused_holiday", index: -1 }
  if (playDate < LEAGUE_START_DATE) return { word: null, status: "not_started", index: -1 }
  if (!entry) return { word: null, status: "no_word", index: -1 }
  // La DB es la fuente de verdad del admin: normalizamos acá para que una fila
  // guardada en minúsculas/con espacios no deje la jornada "misconfigured".
  const word = entry.word.trim().toUpperCase()
  if (!wordPattern(wordLength).test(word)) return { word: null, status: "misconfigured_word", index: -1 }
  return { word, status: "ok", index: -1 }
}

/**
 * Racha de un jugador a partir de las fechas (YYYY-MM-DD) que ganó. Retrocede
 * laborable a laborable desde `from` (default: hoy) mientras haya ganado ese
 * día; los findes y feriados se saltan sin cortar la racha. `wonDates` es el
 * set de fechas con victoria.
 */
export function computeStreak(wonDates: ReadonlySet<string>, from: string = getPlayDate()): number {
  let streak = 0
  let cursor = from
  for (let i = 0; i < 40; i += 1) {
    if (wonDates.has(cursor)) {
      streak += 1
      cursor = prevLaborable(cursor)
    } else if (isNonWorkingDay(cursor)) {
      cursor = prevLaborable(cursor)
    } else {
      break
    }
  }
  return streak
}

/** Evaluación Wordle estándar en dos pasadas (respeta letras repetidas). */
export function evaluateTiles(guess: string, solution: string): TileState[] {
  const g = guess.toUpperCase().split("")
  const s: (string | null)[] = solution.toUpperCase().split("")
  const out: TileState[] = new Array<TileState>(g.length).fill("absent")
  for (let i = 0; i < g.length; i += 1) {
    if (s[i] === g[i]) {
      out[i] = "correct"
      s[i] = null
    }
  }
  for (let i = 0; i < g.length; i += 1) {
    if (out[i] === "correct") continue
    const j = s.indexOf(g[i])
    if (j >= 0) {
      out[i] = "present"
      s[j] = null
    }
  }
  return out
}

/** Mezcla estados del teclado sin degradar nunca (correct > present > absent). */
export function mergeKeyStatus(
  current: Record<string, TileState | undefined>,
  guess: string,
  tiles: TileState[],
): Record<string, TileState> {
  const next: Record<string, TileState> = { ...(current as Record<string, TileState>) }
  for (const [i, letter] of [...guess.toUpperCase()].entries()) {
    const rank = TILE_RANK[tiles[i]] ?? -1
    const curRank = TILE_RANK[next[letter]] ?? -1
    if (rank > curRank) next[letter] = tiles[i]
  }
  return next
}
