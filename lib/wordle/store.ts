/**
 * Wordle — capa de datos: schema, seed y repos (queries PARAMETRIZADAS).
 *
 * Porte de la lógica de persistencia de `wordle-react-clone/api/_lib/league.ts`,
 * pero sobre `@libsql/client` y con `?`/args en vez de concatenar SQL (el
 * original usaba `esc()`; acá se parametriza, que es la forma correcta).
 *
 * Todos los repos toman `client` como primer parámetro: el endpoint llama
 * `getWordleDb()` y lo pasa; los tests crean su propio cliente aislado.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Client } from "@libsql/client"

import { isValidWordFormat, LEAGUE_END_DATE, LEAGUE_START_DATE, addDays, computeStreak, finalStreakDate, getPlayDate, isWeekend, type DailyEntry } from "./league"

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const DAILY_WORDS_PATH = join(process.cwd(), "data", "wordle", "daily-words.json")

/**
 * Crea el schema del wordle si falta. Fuente de verdad del deploy:
 * `lib/db/migrations/112_wordle.sql` (queda en el ledger `schema_migrations` y
 * tiene rollback en `lib/db/rollback/112_wordle.down.sql`).
 *
 * Esta función sigue viva como red de seguridad idempotente (tests y cold start
 * con un ledger viejo). Si cambia el DDL acá, cambialo también en la 112:
 * `tests/wordle-migration.test.ts` compara ambos esquemas y falla si divergen.
 */
export async function ensureWordleSchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS attempts (
      email TEXT, play_date TEXT, guesses_json TEXT, attempts_used INTEGER,
      won INTEGER, score INTEGER, hint_used INTEGER NOT NULL DEFAULT 0, created_at TEXT,
      PRIMARY KEY(email, play_date)
    );
    CREATE TABLE IF NOT EXISTS daily_words (
      play_date TEXT PRIMARY KEY, word TEXT NOT NULL, hint TEXT
    );
    CREATE TABLE IF NOT EXISTS hints (
      email TEXT, play_date TEXT, created_at TEXT, PRIMARY KEY(email, play_date)
    );
    CREATE TABLE IF NOT EXISTS plays (
      email TEXT, play_date TEXT, guesses_json TEXT, updated_at TEXT,
      PRIMARY KEY(email, play_date)
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, play_date TEXT,
      type TEXT, detail_json TEXT, created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS players (email TEXT PRIMARY KEY, created_at TEXT);
    CREATE TABLE IF NOT EXISTS league_meta (key TEXT PRIMARY KEY, value TEXT);
  `)
}

/**
 * Paths candidatos del corpus del día por longitud: el canónico
 * (`daily-words-N.json`) y el que pasó el usuario (`palabras_N.json`).
 * El 5 histórico no lleva sufijo.
 */
function dailyWordsPaths(wordLength: number): string[] {
  if (wordLength === 5) return [DAILY_WORDS_PATH]
  const dir = join(process.cwd(), "data", "wordle")
  return [join(dir, `daily-words-${wordLength}.json`), join(dir, `palabras_${wordLength}.json`)]
}

/**
 * Lee las palabras diarias del JSON sembrado y las NORMALIZA: mayúsculas, sin
 * duplicados y SOLO palabras jugables (A-Z/Ñ + longitud exacta) — las listas
 * crudas pueden traer acentos (Á/É/Í/Ó/Ú) que el tablero no puede escribir.
 */
export function readDailyEntries(wordLength = 5): DailyEntry[] {
  const out: DailyEntry[] = []
  const seen = new Set<string>()
  for (const file of dailyWordsPaths(wordLength)) {
    let raw: (string | DailyEntry)[]
    try {
      raw = JSON.parse(readFileSync(file, "utf8")) as (string | DailyEntry)[]
    } catch {
      continue
    }
    if (!Array.isArray(raw)) continue
    for (const e of raw) {
      const word = (typeof e === "string" ? e : e.word ?? "").toUpperCase().trim()
      if (!word || seen.has(word) || !isValidWordFormat(word, wordLength)) continue
      seen.add(word)
      out.push({ word, hint: typeof e === "string" ? "" : e.hint || "" })
    }
  }
  return out
}

// --- Reglas de la liga (settings, 2026-10-16) ---

export interface LeagueSettings {
  wordLength: number
  guesses: number
}

export const DEFAULT_LEAGUE_SETTINGS: LeagueSettings = { wordLength: 5, guesses: 6 }

/** Intentos por defecto según la longitud (pedido del usuario: 6→8; 4/5→6). */
export function defaultGuessesFor(wordLength: number): number {
  return wordLength === 6 ? 8 : 6
}

/** Settings vigentes (league_meta). Sin fila o valor inválido → default 5/6. */
export async function getLeagueSettings(client: Client): Promise<LeagueSettings> {
  const rs = await client.execute("SELECT key, value FROM league_meta WHERE key IN ('word_length', 'guesses')")
  const map = new Map(rs.rows.map((r) => [String(r.key), String(r.value)]))
  const wordLength = Number(map.get("word_length"))
  const guesses = Number(map.get("guesses"))
  return {
    wordLength:
      Number.isInteger(wordLength) && wordLength >= 4 && wordLength <= 6
        ? wordLength
        : DEFAULT_LEAGUE_SETTINGS.wordLength,
    guesses:
      Number.isInteger(guesses) && guesses >= 1 && guesses <= 10 ? guesses : DEFAULT_LEAGUE_SETTINGS.guesses,
  }
}

/** Guarda las reglas de la liga (upsert en league_meta). */
export async function setLeagueSettings(client: Client, settings: LeagueSettings): Promise<void> {
  await client.batch(
    [
      {
        sql: "INSERT INTO league_meta (key, value) VALUES ('word_length', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        args: [String(settings.wordLength)],
      },
      {
        sql: "INSERT INTO league_meta (key, value) VALUES ('guesses', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        args: [String(settings.guesses)],
      },
    ],
    "write",
  )
}

/**
 * Cambio de reglas: re-siembra las palabras del día DESDE `fromPlayDate`
 * (típicamente la PRÓXIMA palabra — nunca retroactivo) con el corpus de la
 * longitud nueva. Borra las palabras de los laborables futuros (sin juego
 * posible) y reinserta el corpus en orden. Falla si el corpus no existe.
 */
export async function reseedUpcomingDailyWords(
  client: Client,
  wordLength: number,
  fromPlayDate: string,
): Promise<{ ok: boolean; error?: string; seeded: number }> {
  const entries = readDailyEntries(wordLength)
  if (entries.length === 0) return { ok: false, error: "missing_words", seeded: 0 }
  const dates: string[] = []
  let cur = fromPlayDate
  for (let i = 0; i < entries.length; i++) {
    while (isWeekend(cur)) cur = addDays(cur, 1)
    dates.push(cur)
    cur = addDays(cur, 1)
  }
  await client.batch(
    [
      { sql: "DELETE FROM daily_words WHERE play_date >= ?", args: [fromPlayDate] },
      ...entries.map((e, i) => ({
        sql: "INSERT INTO daily_words (play_date, word, hint) VALUES (?, ?, ?)",
        args: [dates[i], e.word, e.hint],
      })),
    ],
    "write",
  )
  return { ok: true, seeded: entries.length }
}

/**
 * Siembra `daily_words` mapeando cada entrada a un día laborable desde
 * `LEAGUE_START_DATE` (salta findes). Idempotente via `INSERT OR IGNORE` y
 * usa el corpus de la LONGITUD vigente (settings).
 *
 * Guard de arranque: si ya hay palabras cargadas, no hace nada. Antes se
 * parseaba el JSON y se mandaba un batch de writes en CADA cold start; con
 * un pico de usuarios eso son decenas de escrituras simultáneas sobre SQLite.
 */
export async function seedDailyWords(client: Client): Promise<void> {
  const existing = await client.execute("SELECT COUNT(*) AS n FROM daily_words")
  if (Number(existing.rows[0]?.n ?? 0) > 0) return
  const { wordLength } = await getLeagueSettings(client)
  const entries = readDailyEntries(wordLength)
  if (entries.length === 0) return
  let cur = LEAGUE_START_DATE
  const rows: { d: string; w: string; h: string }[] = []
  for (const e of entries) {
    while (isWeekend(cur)) cur = addDays(cur, 1)
    rows.push({ d: cur, w: e.word, h: e.hint })
    cur = addDays(cur, 1)
  }
  await client.batch(
    rows.map((r) => ({
      sql: "INSERT OR IGNORE INTO daily_words (play_date, word, hint) VALUES (?, ?, ?)",
      args: [r.d, r.w, r.h],
    })),
    "write",
  )
}

/** Palabras diarias ordenadas por fecha (el índice laborable coincide con la posición). */
export async function readAllDailyWords(client: Client): Promise<DailyEntry[]> {
  const rs = await client.execute("SELECT word, hint FROM daily_words ORDER BY play_date ASC")
  return rs.rows.map((r) => ({ word: String(r.word), hint: String(r.hint ?? "") }))
}

export async function getDailyWordByDate(client: Client, playDate: string): Promise<DailyEntry | null> {
  const rs = await client.execute({
    sql: "SELECT word, hint FROM daily_words WHERE play_date = ?",
    args: [playDate],
  })
  const row = rs.rows[0]
  return row ? { word: String(row.word), hint: String(row.hint ?? "") } : null
}

/**
 * ¿La palabra está cargada en `daily_words` para alguna fecha? Las palabras que
 * el admin carga por fecha son válidas como intento aunque no estén en el
 * diccionario (paridad con el clon, que aceptaba `dated.some(d => d.word === guess)`).
 * Se compara normalizada porque la DB puede traer filas viejas en minúsculas.
 */
export async function isDatedWord(client: Client, word: string): Promise<boolean> {
  const normalized = word.trim().toUpperCase()
  if (!normalized) return false
  const rs = await client.execute({
    sql: "SELECT 1 AS hit FROM daily_words WHERE UPPER(word) = ? LIMIT 1",
    args: [normalized],
  })
  return rs.rows.length > 0
}

/** Próximas palabras cargadas (>= `desde`), en orden de juego — panel admin. */
export async function listUpcomingDailyWords(
  client: Client,
  desde: string,
  limit = 10,
): Promise<Array<{ playDate: string; word: string; hint: string }>> {
  const rs = await client.execute({
    sql: "SELECT play_date, word, hint FROM daily_words WHERE play_date >= ? ORDER BY play_date ASC LIMIT ?",
    args: [desde, limit],
  })
  return rs.rows.map((r) => ({
    playDate: String(r.play_date),
    word: String(r.word),
    hint: String(r.hint ?? ""),
  }))
}

/**
 * RESET de una jornada (operación de producción, la dispara gonza desde
 * /juridico): borra resultados (attempts), progreso en curso (plays) y pistas
 * (hints) de ESA fecha — todos vuelven a poder jugar la palabra del día. No
 * toca otras fechas ni la palabra. Devuelve cuántas filas borró de cada tabla.
 */
export async function deleteDayPlays(
  client: Client,
  playDate: string,
): Promise<{ attempts: number; plays: number; hints: number }> {
  const counts = await client.execute({
    sql: `SELECT
            (SELECT COUNT(*) FROM attempts WHERE play_date = ?) AS attempts,
            (SELECT COUNT(*) FROM plays WHERE play_date = ?) AS plays,
            (SELECT COUNT(*) FROM hints WHERE play_date = ?) AS hints`,
    args: [playDate, playDate, playDate],
  })
  const row = counts.rows[0]
  await client.batch(
    [
      { sql: "DELETE FROM attempts WHERE play_date = ?", args: [playDate] },
      { sql: "DELETE FROM plays WHERE play_date = ?", args: [playDate] },
      { sql: "DELETE FROM hints WHERE play_date = ?", args: [playDate] },
    ],
    "write",
  )
  return {
    attempts: Number(row?.attempts ?? 0),
    plays: Number(row?.plays ?? 0),
    hints: Number(row?.hints ?? 0),
  }
}

/** Crea/actualiza la palabra (y pista) de una fecha. Devuelve error si los datos no son válidos. */
export async function upsertDailyWord(
  client: Client,
  playDate: string,
  word: string,
  hint: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!DATE_RE.test(playDate)) return { ok: false, error: "bad_date" }
  const w = word.trim().toUpperCase()
  // El admin puede cargar CUALQUIER palabra de las longitudes soportadas
  // (4/5/6, A-Z/Ñ): la jornada juega con la longitud de ESA palabra (ver
  // `effectiveRules` del service), así no hay que tocar las reglas primero.
  if (![4, 5, 6].some((len) => isValidWordFormat(w, len))) return { ok: false, error: "bad_word" }
  await client.execute({
    sql: "INSERT INTO daily_words (play_date, word, hint) VALUES (?, ?, ?) ON CONFLICT(play_date) DO UPDATE SET word = excluded.word, hint = excluded.hint",
    args: [playDate, w, hint.trim()],
  })
  return { ok: true }
}

// --- Progreso de la partida (plays) ---

export async function getPlay(client: Client, email: string, playDate: string): Promise<string[]> {
  const rs = await client.execute({
    sql: "SELECT guesses_json FROM plays WHERE email = ? AND play_date = ?",
    args: [email.toLowerCase(), playDate],
  })
  const raw = rs.rows[0]?.guesses_json
  if (!raw) return []
  try {
    return JSON.parse(String(raw)) as string[]
  } catch {
    return []
  }
}

export async function savePlay(
  client: Client,
  email: string,
  playDate: string,
  guesses: string[],
  keyStatus: Record<string, string>,
): Promise<void> {
  await client.execute({
    sql: `INSERT INTO plays (email, play_date, guesses_json, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(email, play_date) DO UPDATE SET guesses_json = excluded.guesses_json, updated_at = excluded.updated_at`,
    args: [email.toLowerCase(), playDate, JSON.stringify(guesses), new Date().toISOString()],
  })
  void keyStatus // reservado para futura persistencia de estado de teclado
}

/**
 * Limpieza diaria del progreso en curso: `plays` sólo tiene sentido para la
 * jornada vigente (los resultados viven en `attempts`, que NO se tocan).
 *
 * Al entrar cada día se borra todo lo que no sea de `playDate`, así una partida
 * abandonada —por ejemplo la de 6 letras de ayer— no reaparece en la palabra de
 * hoy y no rompe el tablero. Devuelve cuántas filas borró (0 si ya estaba limpio).
 */
export async function pruneStalePlays(client: Client, playDate: string): Promise<number> {
  const rs = await client.execute({
    sql: "DELETE FROM plays WHERE play_date <> ?",
    args: [playDate],
  })
  return rs.rowsAffected
}

// --- Resultado final (attempts) ---

export interface AttemptRow {
  email: string
  play_date: string
  attempts_used: number
  won: number
  score: number
  hint_used: number
  /**
   * Solución del día (JOIN con `daily_words`). Se lee junto al intento final:
   * con la partida terminada no hay anti-cheat que cuidar — es la palabra que
   * el day-end muestra "en grande" y la base de la grilla del share.
   */
  solution: string | null
  /** Gueses del intento final, en orden (grilla de emojis del share). */
  guesses: string[]
}

export async function getAttempt(client: Client, email: string, playDate: string): Promise<AttemptRow | null> {
  const rs = await client.execute({
    sql: `SELECT a.email, a.play_date, a.attempts_used, a.won, a.score, a.hint_used, a.guesses_json, d.word AS solution
          FROM attempts a
          LEFT JOIN daily_words d ON d.play_date = a.play_date
          WHERE a.email = ? AND a.play_date = ?`,
    args: [email.toLowerCase(), playDate],
  })
  const r = rs.rows[0]
  if (!r) return null
  let guesses: string[] = []
  try {
    const parsed = JSON.parse(String(r.guesses_json ?? "[]"))
    if (Array.isArray(parsed)) guesses = parsed.map((g) => String(g))
  } catch {
    guesses = []
  }
  return {
    email: String(r.email),
    play_date: String(r.play_date),
    attempts_used: Number(r.attempts_used),
    won: Number(r.won),
    score: Number(r.score),
    hint_used: Number(r.hint_used ?? 0),
    solution: r.solution == null ? null : String(r.solution),
    guesses,
  }
}

export async function recordWin(
  client: Client,
  email: string,
  playDate: string,
  attemptsUsed: number,
  score: number,
  hintUsed: boolean,
  solution: string,
  guesses: string[],
): Promise<void> {
  await recordAttempt(client, email, playDate, attemptsUsed, true, score, hintUsed, guesses)
  void solution // la solución se deriva de daily_words; no se persiste por jugador
}

/** Registra el intento FINAL del día (gane o pérdida). Idempotente por (email, fecha). */
export async function recordAttempt(
  client: Client,
  email: string,
  playDate: string,
  attemptsUsed: number,
  won: boolean,
  score: number,
  hintUsed: boolean,
  guesses: string[],
): Promise<void> {
  await client.execute({
    sql: `INSERT INTO attempts (email, play_date, guesses_json, attempts_used, won, score, hint_used, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(email, play_date) DO NOTHING`,
    args: [
      email.toLowerCase(),
      playDate,
      JSON.stringify(guesses),
      attemptsUsed,
      won ? 1 : 0,
      score,
      hintUsed ? 1 : 0,
      new Date().toISOString(),
    ],
  })
}

// --- Pistas ---

export async function hasHint(client: Client, email: string, playDate: string): Promise<boolean> {
  const rs = await client.execute({
    sql: "SELECT 1 FROM hints WHERE email = ? AND play_date = ?",
    args: [email.toLowerCase(), playDate],
  })
  return rs.rows.length > 0
}

export async function claimHint(client: Client, email: string, playDate: string): Promise<void> {
  await client.execute({
    sql: "INSERT OR IGNORE INTO hints (email, play_date, created_at) VALUES (?, ?, ?)",
    args: [email.toLowerCase(), playDate, new Date().toISOString()],
  })
}

// --- Ranking ---

export interface TotalRow {
  email: string
  total: number
  played: number
  wins: number
  streak: number
}

export async function getTotals(client: Client): Promise<TotalRow[]> {
  const rs = await client.execute(
    `SELECT email, SUM(score) AS total, COUNT(*) AS played, SUM(won) AS wins
     FROM attempts GROUP BY email ORDER BY total DESC, wins DESC`,
  )
  const winDates = await getWinDatesByEmail(client)
  return rs.rows.map((r) => {
    const email = String(r.email)
    return {
      email,
      total: Number(r.total ?? 0),
      played: Number(r.played ?? 0),
      wins: Number(r.wins ?? 0),
      streak: streakOf(winDates.get(email)),
    }
  })
}

async function getWinDatesByEmail(client: Client): Promise<Map<string, string[]>> {
  const rs = await client.execute("SELECT email, play_date FROM attempts WHERE won = 1 ORDER BY play_date DESC")
  const map = new Map<string, string[]>()
  for (const row of rs.rows) {
    const email = String(row.email)
    const list = map.get(email) ?? []
    list.push(String(row.play_date))
    map.set(email, list)
  }
  return map
}

function streakOf(dates: string[] | undefined): number {
  if (!dates) return 0
  // Liga cerrada (2026-11-24): la racha se congela en el último día jugado
  // (2026-11-20). Calculada desde "hoy" daría 0 para todos el día del podio.
  const from = getPlayDate() >= LEAGUE_END_DATE ? finalStreakDate() : undefined
  return computeStreak(new Set(dates), from)
}

// --- Ranking diario (endpoint público) ---

export interface DailyLeaderboardRow {
  email: string
  attempts_used: number
  won: number
  score: number
}

/**
 * Final attempts of ONE match day, in podium order: wins first, then fewer
 * attempts, then higher score. The ranking endpoint used to inline this SQL;
 * it lives here so the Postgres path has a counterpart and the route never
 * touches a driver handle directly.
 */
export async function listDailyLeaderboard(
  client: Client,
  playDate: string,
): Promise<DailyLeaderboardRow[]> {
  const rs = await client.execute({
    sql: "SELECT email, attempts_used, won, score FROM attempts WHERE play_date = ? ORDER BY won DESC, attempts_used ASC, score DESC",
    args: [playDate],
  })
  return rs.rows.map((r) => ({
    email: String(r.email),
    attempts_used: Number(r.attempts_used),
    won: Number(r.won),
    score: Number(r.score),
  }))
}
