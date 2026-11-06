/**
 * Merge del estado de Wordle desde el Turso viejo (o el snapshot local) al
 * target Supabase. Sirve para el hueco entre el snapshot y el corte: alguien
 * jugó en el Vercel viejo y esas filas no están en Supabase.
 *
 * Estrategia por tabla:
 *   - plays / attempts: si la fila del source es más nueva (updated_at /
 *     created_at), se upsertea; si la del target es más nueva, se conserva.
 *   - hints: inserta las que faltan; no borra las del target.
 *   - daily_words: inserta las fechas que faltan; si la palabra difiere en una
 *     fecha que existe en ambos, gana la del source (es la histórica).
 *   - players / league_meta: inserta las que faltan; league_meta se actualiza.
 *   - No borra ninguna fila del target: las jugadas nuevas del Vercel nuevo se
 *     quedan.
 *
 * Uso:
 *   # source = Turso viejo (recomendado para el delta real)
 *   $env:TURSO_DATABASE_URL="libsql://..."
 *   $env:TURSO_AUTH_TOKEN="..."
 *   node --env-file-if-exists=.env.local --import tsx scripts/sync-wordle-delta.ts
 *
 *   # source = snapshot local (rehearsal; no toca Turso)
 *   node --env-file-if-exists=.env.local --import tsx scripts/sync-wordle-delta.ts
 *
 *   # aplicar
 *   node --env-file-if-exists=.env.local --import tsx scripts/sync-wordle-delta.ts --apply
 */
import { createClient } from "@libsql/client"
import { sql } from "drizzle-orm"

import { getDrizzleDb, closeDrizzle } from "../lib/db/drizzle"
import {
  attempts,
  dailyWords,
  hints,
  leagueMeta,
  players,
  plays,
} from "../lib/db/drizzle-schema"

type Row = Record<string, unknown>
const APPLY = process.argv.includes("--apply")

function ms(value: unknown): number {
  if (value === null || value === undefined) return 0
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : 0
}

function key2(email: unknown, date: unknown): string {
  return `${String(email ?? "")}\u0000${String(date ?? "")}`
}

function logDiff(
  name: string,
  sourceRows: Row[],
  targetKeys: Map<string, Row>,
  toUpsert: Row[],
  targetOnly: number,
  sourceNewer: number,
  sameKeyDifferent = 0,
): void {
  console.log(
    `${name}: source=${sourceRows.length} target=${targetKeys.size} | to-upsert=${toUpsert.length} source-newer=${sourceNewer} target-only=${targetOnly} same-key-different=${sameKeyDifferent}`,
  )
}

async function main(): Promise<void> {
  const remote = process.env.TURSO_DATABASE_URL?.trim()
  const source = createClient(
    remote
      ? { url: remote, authToken: process.env.TURSO_AUTH_TOKEN }
      : { url: "file:data/tracker.db" },
  )
  console.log(`SOURCE — ${remote ? "Turso remoto (solo lectura)" : "snapshot local data/tracker.db"}`)

  const db = getDrizzleDb()

  // ---------------------------------------------------------------- plays
  const sourcePlays = (await source.execute(
    "select email, play_date, guesses_json, updated_at from plays",
  )).rows as Row[]
  const targetPlays = await db.select().from(plays)
  const targetPlaysByKey = new Map(targetPlays.map((row) => [key2(row.email, row.playDate), row]))
  const playsToUpsert: Array<typeof plays.$inferInsert> = []
  let playsSourceOnly = 0
  let playsSourceNewer = 0
  let playsTargetOnly = 0
  let playsDifferentSameTime = 0
  for (const row of sourcePlays) {
    const key = key2(row.email, row.play_date)
    const target = targetPlaysByKey.get(key)
    if (!target) {
      playsSourceOnly += 1
      playsToUpsert.push({
        email: String(row.email ?? ""),
        playDate: String(row.play_date ?? ""),
        guessesJson: row.guesses_json === null ? null : String(row.guesses_json),
        updatedAt: row.updated_at === null ? null : String(row.updated_at),
      })
      continue
    }
    const sourceMs = ms(row.updated_at)
    const targetMs = ms(target.updatedAt)
    if (sourceMs > targetMs) {
      playsSourceNewer += 1
      playsToUpsert.push({
        email: String(row.email ?? ""),
        playDate: String(row.play_date ?? ""),
        guessesJson: row.guesses_json === null ? null : String(row.guesses_json),
        updatedAt: row.updated_at === null ? null : String(row.updated_at),
      })
    } else if (String(row.guesses_json ?? "") !== String(target.guessesJson ?? "")) {
      playsDifferentSameTime += 1
    }
  }
  for (const key of targetPlaysByKey.keys()) {
    if (!sourcePlays.some((row) => key2(row.email, row.play_date) === key)) playsTargetOnly += 1
  }
  logDiff("plays", sourcePlays, targetPlaysByKey, playsToUpsert, playsTargetOnly, playsSourceNewer, playsDifferentSameTime)

  // ------------------------------------------------------------- attempts
  const sourceAttempts = (await source.execute(
    "select email, play_date, guesses_json, attempts_used, won, score, hint_used, created_at from attempts",
  )).rows as Row[]
  const targetAttempts = await db.select().from(attempts)
  const targetAttemptsByKey = new Map(targetAttempts.map((row) => [key2(row.email, row.playDate), row]))
  const attemptsToUpsert: Array<typeof attempts.$inferInsert> = []
  let attemptsSourceOnly = 0
  let attemptsSourceNewer = 0
  let attemptsTargetOnly = 0
  let attemptsDifferentSameTime = 0
  for (const row of sourceAttempts) {
    const key = key2(row.email, row.play_date)
    const target = targetAttemptsByKey.get(key)
    const mapped: typeof attempts.$inferInsert = {
      email: String(row.email ?? ""),
      playDate: String(row.play_date ?? ""),
      guessesJson: row.guesses_json === null ? null : String(row.guesses_json),
      attemptsUsed: row.attempts_used === null ? null : Number(row.attempts_used),
      won: row.won === null ? null : Number(row.won),
      score: row.score === null ? null : Number(row.score),
      hintUsed: Number(row.hint_used ?? 0),
      createdAt: row.created_at === null ? null : String(row.created_at),
    }
    if (!target) {
      attemptsSourceOnly += 1
      attemptsToUpsert.push(mapped)
      continue
    }
    if (ms(row.created_at) > ms(target.createdAt)) {
      attemptsSourceNewer += 1
      attemptsToUpsert.push(mapped)
    } else if (String(row.guesses_json ?? "") !== String(target.guessesJson ?? "")) {
      attemptsDifferentSameTime += 1
    }
  }
  for (const key of targetAttemptsByKey.keys()) {
    if (!sourceAttempts.some((row) => key2(row.email, row.play_date) === key)) attemptsTargetOnly += 1
  }
  logDiff("attempts", sourceAttempts, targetAttemptsByKey, attemptsToUpsert, attemptsTargetOnly, attemptsSourceNewer, attemptsDifferentSameTime)

  // ---------------------------------------------------------------- hints
  const sourceHints = (await source.execute(
    "select email, play_date, created_at from hints",
  )).rows as Row[]
  const targetHints = await db.select().from(hints)
  const targetHintsByKey = new Map(targetHints.map((row) => [key2(row.email, row.playDate), row]))
  const hintsToInsert: Array<typeof hints.$inferInsert> = []
  let hintsSourceOnly = 0
  let hintsTargetOnly = 0
  for (const row of sourceHints) {
    const key = key2(row.email, row.play_date)
    if (!targetHintsByKey.has(key)) {
      hintsSourceOnly += 1
      hintsToInsert.push({
        email: String(row.email ?? ""),
        playDate: String(row.play_date ?? ""),
        createdAt: row.created_at === null ? null : String(row.created_at),
      })
    }
  }
  for (const key of targetHintsByKey.keys()) {
    if (!sourceHints.some((row) => key2(row.email, row.play_date) === key)) hintsTargetOnly += 1
  }
  logDiff("hints", sourceHints, targetHintsByKey, hintsToInsert, hintsTargetOnly, 0)

  // ----------------------------------------------------------- daily_words
  const sourceWords = (await source.execute(
    "select play_date, word, hint from daily_words",
  )).rows as Row[]
  const targetWords = await db.select().from(dailyWords)
  const targetWordsByKey = new Map(targetWords.map((row) => [String(row.playDate), row]))
  const wordsToUpsert: Array<typeof dailyWords.$inferInsert> = []
  let wordsSourceOnly = 0
  let wordsTargetOnly = 0
  let wordsDifferent = 0
  for (const row of sourceWords) {
    const key = String(row.play_date ?? "")
    const target = targetWordsByKey.get(key)
    if (!target) {
      wordsSourceOnly += 1
      wordsToUpsert.push({
        playDate: key,
        word: String(row.word ?? ""),
        hint: row.hint === null ? null : String(row.hint),
      })
      continue
    }
    if (String(row.word ?? "") !== String(target.word ?? "")) {
      wordsDifferent += 1
      wordsToUpsert.push({
        playDate: key,
        word: String(row.word ?? ""),
        hint: row.hint === null ? null : String(row.hint),
      })
    }
  }
  for (const key of targetWordsByKey.keys()) {
    if (!sourceWords.some((row) => String(row.play_date ?? "") === key)) wordsTargetOnly += 1
  }
  logDiff("daily_words", sourceWords, targetWordsByKey, wordsToUpsert, wordsTargetOnly, 0, wordsDifferent)

  // -------------------------------------------------------------- players
  const sourcePlayers = (await source.execute(
    "select email, created_at from players",
  )).rows as Row[]
  const targetPlayers = await db.select().from(players)
  const targetPlayersByKey = new Map(targetPlayers.map((row) => [String(row.email ?? ""), row]))
  const playersToInsert: Array<typeof players.$inferInsert> = []
  let playersSourceOnly = 0
  let playersTargetOnly = 0
  for (const row of sourcePlayers) {
    const key = String(row.email ?? "")
    if (!targetPlayersByKey.has(key)) {
      playersSourceOnly += 1
      playersToInsert.push({
        email: key,
        createdAt: row.created_at === null ? null : String(row.created_at),
      })
    }
  }
  for (const key of targetPlayersByKey.keys()) {
    if (!sourcePlayers.some((row) => String(row.email ?? "") === key)) playersTargetOnly += 1
  }
  logDiff("players", sourcePlayers, targetPlayersByKey, playersToInsert, playersTargetOnly, 0)

  // ----------------------------------------------------------- league_meta
  const sourceMeta = (await source.execute("select key, value from league_meta")).rows as Row[]
  const targetMeta = await db.select().from(leagueMeta)
  const targetMetaByKey = new Map(targetMeta.map((row) => [String(row.key ?? ""), row]))
  const metaToUpsert: Array<typeof leagueMeta.$inferInsert> = []
  let metaSourceOnly = 0
  let metaTargetOnly = 0
  for (const row of sourceMeta) {
    const key = String(row.key ?? "")
    if (!targetMetaByKey.has(key)) metaSourceOnly += 1
    metaToUpsert.push({ key, value: row.value === null ? null : String(row.value) })
  }
  for (const key of targetMetaByKey.keys()) {
    if (!sourceMeta.some((row) => String(row.key ?? "") === key)) metaTargetOnly += 1
  }
  logDiff("league_meta", sourceMeta, targetMetaByKey, metaToUpsert, metaTargetOnly, 0)

  if (!APPLY) {
    console.log("DRY RUN — nada escrito. Repetí con --apply para aplicar el merge.")
    await source.close()
    await closeDrizzle()
    return
  }

  if (playsToUpsert.length > 0) {
    await db.insert(plays).values(playsToUpsert).onConflictDoUpdate({
      target: [plays.email, plays.playDate],
      set: {
        guessesJson: sql`excluded.guesses_json`,
        updatedAt: sql`excluded.updated_at`,
      },
    })
  }
  if (attemptsToUpsert.length > 0) {
    await db.insert(attempts).values(attemptsToUpsert).onConflictDoUpdate({
      target: [attempts.email, attempts.playDate],
      set: {
        guessesJson: sql`excluded.guesses_json`,
        attemptsUsed: sql`excluded.attempts_used`,
        won: sql`excluded.won`,
        score: sql`excluded.score`,
        hintUsed: sql`excluded.hint_used`,
        createdAt: sql`excluded.created_at`,
      },
    })
  }
  if (hintsToInsert.length > 0) {
    await db.insert(hints).values(hintsToInsert).onConflictDoNothing()
  }
  if (wordsToUpsert.length > 0) {
    await db.insert(dailyWords).values(wordsToUpsert).onConflictDoUpdate({
      target: dailyWords.playDate,
      set: { word: sql`excluded.word`, hint: sql`excluded.hint` },
    })
  }
  if (playersToInsert.length > 0) {
    await db.insert(players).values(playersToInsert).onConflictDoNothing()
  }
  if (metaToUpsert.length > 0) {
    await db.insert(leagueMeta).values(metaToUpsert).onConflictDoUpdate({
      target: leagueMeta.key,
      set: { value: sql`excluded.value` },
    })
  }

  console.log("APPLY OK — Wordle mergeado (las filas nuevas del target se conservaron).")
  await source.close()
  await closeDrizzle()
}

main().catch(async (error) => {
  console.error("FAIL —", error instanceof Error ? error.message : error)
  await closeDrizzle().catch(() => undefined)
  process.exitCode = 1
})
