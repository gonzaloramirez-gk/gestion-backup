/**
 * Wordle — servicio de juego (lógica de la partida, sin HTTP).
 *
 * Orquesta el núcleo puro + el store. Los Route Handlers son un envoltorio
 * delgado sobre estas funciones, y los tests las ejercitan con una DB aislada.
 *
 * INVARIANTE anti-cheat: la solución NUNCA viaja al cliente salvo cuando la
 * partida terminó (WIN/LOSE), para el "compartir". En IN_PROGRESS sólo se
 * devuelven tiles + estados de teclado, evaluados server-side.
 */
import type { Client } from "@libsql/client"

import { evaluateTiles, getPlayDate, mergeKeyStatus, resolveWordForPlayDate, scoreForAttempts, wordPattern, type TileState } from "./league"
import { isValidGuess } from "./dictionary"
import {
  defaultGuessesFor,
  getAttempt,
  getDailyWordByDate,
  getLeagueSettings,
  getPlay,
  getTotals,
  hasHint,
  isDatedWord,
  recordAttempt,
  savePlay,
} from "@/lib/db/repos/wordle-switch"

export type GuessReject = "no_game" | "already_played" | "bad_format" | "invalid_word"

export interface GuessResult {
  ok: boolean
  reason?: GuessReject
  status?: "IN_PROGRESS" | "WIN" | "LOSE"
  tiles?: TileState[]
  keyStatus?: Record<string, TileState>
  score?: number
  won?: boolean
  attemptsUsed?: number
  guesses?: string[]
  /** Sólo se llena cuando la partida terminó (para compartir). */
  solution?: string
}

export interface DayState {
  playDate: string
  status: string
  alreadyPlayed: boolean
  won: boolean
  score: number
  attemptsUsed: number
  guesses: string[]
  tiles: TileState[][]
  keyStatus: Record<string, TileState>
  hintUsed: boolean
  /** Reglas vigentes de la liga (la UI adapta tablero e intentos). */
  wordLength: number
  guessesAllowed: number
}

/**
 * Reglas EFECTIVAS de la jornada: si la palabra del día tiene una longitud
 * soportada distinta a la de la liga (carga manual del admin en /juridico),
 * ESA manda — el tablero se adapta y los intentos caen al default de la
 * longitud (4/5→6, 6→8). Coincidiendo con la liga o sin palabra, mandan los
 * settings (reglas personalizadas del admin).
 */
async function effectiveRules(
  client: Client | null,
  entry: { word: string } | null,
): Promise<{ wordLength: number; guessesAllowed: number }> {
  const settings = await getLeagueSettings(client)
  const entryLength = entry ? entry.word.length : 0
  if (entry && entryLength !== settings.wordLength && [4, 5, 6].includes(entryLength)) {
    return { wordLength: entryLength, guessesAllowed: defaultGuessesFor(entryLength) }
  }
  return { wordLength: settings.wordLength, guessesAllowed: settings.guesses }
}

/**
 * Progreso guardado que la jornada puede mostrar: sólo palabras de la longitud
 * del día. Un cambio de largo (carga del admin) o un residuo de otra jornada no
 * debe pintar filas de 6 en un tablero de 5 — eso rompía el layout.
 */
function guessesForLength(guesses: readonly string[], wordLength: number): string[] {
  const pattern = wordPattern(wordLength)
  return guesses.map((g) => String(g).trim().toUpperCase()).filter((g) => pattern.test(g))
}

/** Estado del día para el jugador (sin exponer la solución si sigue en juego). */
export async function getDayState(client: Client | null, email: string, now: Date = new Date()): Promise<DayState> {
  const playDate = getPlayDate(now)
  const entry = await getDailyWordByDate(client, playDate)
  const rules = await effectiveRules(client, entry)
  const { word: solution, status } = resolveWordForPlayDate(playDate, entry, rules.wordLength)
  const guesses = guessesForLength(await getPlay(client, email, playDate), rules.wordLength)
  const attempt = await getAttempt(client, email, playDate)
  const hintUsed = await hasHint(client, email, playDate)

  const tiles: TileState[][] = solution ? guesses.map((g) => evaluateTiles(g, solution)) : []
  const keyStatus: Record<string, TileState> = {}
  guesses.forEach((g, i) => {
    if (tiles[i]) Object.assign(keyStatus, mergeKeyStatus(keyStatus, g, tiles[i]))
  })

  return {
    playDate,
    status,
    alreadyPlayed: Boolean(attempt),
    won: attempt?.won === 1,
    score: attempt?.score ?? 0,
    attemptsUsed: attempt?.attempts_used ?? guesses.length,
    guesses,
    tiles,
    keyStatus,
    hintUsed,
    wordLength: rules.wordLength,
    guessesAllowed: rules.guessesAllowed,
  }
}

/** Procesa un intento del jugador. Server-side evalúa contra la solución. */
export async function submitGuess(
  client: Client | null,
  email: string,
  rawGuess: string,
  now: Date = new Date(),
): Promise<GuessResult> {
  const playDate = getPlayDate(now)
  const entry = await getDailyWordByDate(client, playDate)
  const rules = await effectiveRules(client, entry)
  const { word: solution, status } = resolveWordForPlayDate(playDate, entry, rules.wordLength)
  if (status !== "ok" || !solution) return { ok: false, reason: "no_game" }

  if (await getAttempt(client, email, playDate)) return { ok: false, reason: "already_played" }

  const guess = rawGuess.trim().toUpperCase()
  if (!wordPattern(rules.wordLength).test(guess)) return { ok: false, reason: "bad_format" }
  // La palabra del día SIEMPRE vale como intento, y también cualquier palabra
  // que el admin haya cargado por fecha (aunque no esté en el diccionario, ej.
  // "SHEIN"): se evalúa normal y pinta verde/amarillo. El resto exige diccionario.
  if (
    guess !== solution &&
    !(await isDatedWord(client, guess)) &&
    !isValidGuess(guess, rules.wordLength)
  ) {
    return { ok: false, reason: "invalid_word" }
  }

  const prev = guessesForLength(await getPlay(client, email, playDate), rules.wordLength)
  const guesses = [...prev, guess]
  const tiles = evaluateTiles(guess, solution)
  await savePlay(client, email, playDate, guesses, {})

  const keyStatus: Record<string, TileState> = {}
  for (const g of guesses) Object.assign(keyStatus, mergeKeyStatus(keyStatus, g, evaluateTiles(g, solution)))

  const won = guess === solution
  const hintUsed = await hasHint(client, email, playDate)
  const gameStatus: "IN_PROGRESS" | "WIN" | "LOSE" = won ? "WIN" : guesses.length >= rules.guessesAllowed ? "LOSE" : "IN_PROGRESS"

  let score = 0
  if (gameStatus !== "IN_PROGRESS") {
    score = scoreForAttempts(guesses.length, won, hintUsed, rules.guessesAllowed)
    await recordAttempt(client, email, playDate, guesses.length, won, score, hintUsed, guesses)
  }

  return {
    ok: true,
    status: gameStatus,
    tiles,
    keyStatus,
    score,
    won,
    attemptsUsed: guesses.length,
    guesses,
    solution: gameStatus === "IN_PROGRESS" ? undefined : solution,
  }
}

/** Ranking global con racha calculada (usa el store, ya con computeStreak). */
export async function getRanking(client: Client | null): Promise<ReturnType<typeof getTotals> extends Promise<infer R> ? R : never> {
  return getTotals(client)
}

/** Marca la pista del día (idempotente). Devuelve la pista de la palabra. */
export async function useHint(client: Client | null, email: string, now: Date = new Date()): Promise<{ used: boolean; hint: string | null }> {
  const playDate = getPlayDate(now)
  const entry = await getDailyWordByDate(client, playDate)
  if (!entry) return { used: false, hint: null }
  // Sin texto no hay pista: no se marca usada (si no, el jugador pierde el
  // punto de la pista sin ver nada).
  const hint = entry.hint.trim()
  if (!hint) return { used: false, hint: null }
  await saveHintOnce(client, email, playDate)
  return { used: true, hint }
}

async function saveHintOnce(client: Client | null, email: string, playDate: string): Promise<void> {
  // claimHint ya es INSERT OR IGNORE; lo reutilizamos.
  const { claimHint } = await import("@/lib/db/repos/wordle-switch")
  await claimHint(client, email, playDate)
}
