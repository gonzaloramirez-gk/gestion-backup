/**
 * Texto de score del share (puro, sin React: testeable en node).
 *
 * BUG 2026-10-26: el total de intentos estaba hardcodeado en 6 en `DayEnd`, así
 * que en la liga de 6 letras (8 intentos) el resultado que se pegaba en Slack
 * mentía. El total sale de las reglas vigentes del día.
 */
export interface ShareAttempt {
  won: boolean
  attemptsUsed: number
  score: number
  hintUsed: boolean
}

export function shareScoreLine(attempt: ShareAttempt, guessesAllowed: number): string {
  if (!attempt.won) return `X/${guessesAllowed} · 0 pts`
  const hint = attempt.hintUsed ? " · 💡" : ""
  return `${attempt.attemptsUsed}/${guessesAllowed} · ${attempt.score} pts${hint}`
}
