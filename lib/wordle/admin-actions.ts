"use server"

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"

import { assertGonza } from "@/lib/wordle/admin-guard"
import { getWordleDb } from "@/lib/wordle/db"
import { addDays, getPlayDate, isWeekend } from "@/lib/wordle/league"
import {
  defaultGuessesFor,
  deleteDayPlays,
  getLeagueSettings,
  readDailyEntries,
  reseedUpcomingDailyWords,
  setLeagueSettings,
  upsertDailyWord,
} from "@/lib/db/repos/wordle-switch"

/** Guarda/actualiza la palabra de una fecha. Solo gonza (assertGonza lanza si no). */
export async function saveDailyWordAction(formData: FormData): Promise<void> {
  await assertGonza()
  const date = String(formData.get("date") ?? "")
  const word = String(formData.get("word") ?? "")
  const hint = String(formData.get("hint") ?? "")
  const db = await getWordleDb()
  const result = await upsertDailyWord(db, date, word, hint)
  revalidatePath("/juridico")
  if (!result.ok) redirect(`/juridico?error=${result.error}`)
  redirect("/juridico?ok=1")
}

/** Próximo día laborable después de `date` (la "próxima palabra"). */
function nextLaborableFrom(date: string): string {
  let cur = addDays(date, 1)
  while (isWeekend(cur)) cur = addDays(cur, 1)
  return cur
}

/**
 * Guarda las reglas de la liga (letras + intentos). Solo gonza. Si cambia la
 * longitud, re-siembra las palabras DESDE LA PRÓXIMA (nunca retroactivo) con
 * el corpus de esa longitud; si el corpus no está, avisa y NO cambia nada.
 * Intentos vacío/inválido → default de la longitud (4/5→6, 6→8).
 */
export async function saveLeagueSettingsAction(formData: FormData): Promise<void> {
  await assertGonza()
  const wordLength = Number(formData.get("wordLength"))
  if (![4, 5, 6].includes(wordLength)) redirect("/juridico?error=bad_length")
  const guessesRaw = Number(formData.get("guesses"))
  const guesses =
    Number.isInteger(guessesRaw) && guessesRaw >= 1 && guessesRaw <= 10 ? guessesRaw : defaultGuessesFor(wordLength)
  const db = await getWordleDb()
  const previous = await getLeagueSettings(db)
  const lengthChanged = previous.wordLength !== wordLength
  if (lengthChanged && readDailyEntries(wordLength).length === 0) {
    redirect(`/juridico?error=missing_words&len=${wordLength}`)
  }
  await setLeagueSettings(db, { wordLength, guesses })
  if (lengthChanged) {
    await reseedUpcomingDailyWords(db, wordLength, nextLaborableFrom(getPlayDate()))
  }
  revalidatePath("/juridico")
  redirect("/juridico?ok=rules")
}

/**
 * RESET de los jugados de HOY — SOLO DESARROLLO. Borra attempts + plays +
 * hints de la fecha de juego vigente para volver a jugar la palabra del día.
 * En producción rechaza (y la UI no lo muestra): es una herramienta de banco
 * de pruebas, no una operación productiva.
 */
export async function resetTodayAction(): Promise<void> {
  await assertGonza()
  if (process.env.NODE_ENV === "production") redirect("/juridico?error=dev_only")
  const db = await getWordleDb()
  const result = await deleteDayPlays(db, getPlayDate())
  revalidatePath("/juridico")
  redirect(`/juridico?ok=reset&a=${result.attempts}&p=${result.plays}&h=${result.hints}`)
}
