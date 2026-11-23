const EMAIL_KEY = "league-email"
export const getStoredEmail = (): string => (typeof window !== "undefined" ? localStorage.getItem(EMAIL_KEY) || "" : "")
export const setStoredEmail = (email: string) => { if (typeof window !== "undefined") localStorage.setItem(EMAIL_KEY, email.toLowerCase().trim()) }
export const clearStoredEmail = (): void => { if (typeof window !== "undefined") localStorage.removeItem(EMAIL_KEY) }
export const formatPlayerName = (email: string): string =>
  email
    .split("@")[0]
    .replace(/\./g, " ")
    .trim()

// Ranking para ligas grandes (90+ personas): los helpers puros viven en el núcleo.
export { RANKING_TOP, groupFinalPodium, rankingRowsWithOwn } from "@/lib/wordle/league"