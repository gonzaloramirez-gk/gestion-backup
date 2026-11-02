/**
 * Wordle — validador de palabras contra el diccionario, POR LONGITUD.
 *
 * Para 5 letras (histórico) une los tres JSON copiados del juego original
 * (ES + intentos válidos + EN de respaldo). Para 4/6 letras usa los archivos
 * con sufijo `-N` y SIEMPRE suma el corpus del día (`daily-words-N.json`),
 * para que las palabras sembradas sean aceptadas aunque no haya diccionario
 * propio todavía. La carga es tolerante: archivo ausente no rompe (original).
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

const cache = new Map<number, Set<string>>()
/** Override de tests: diccionario de una longitud sin tocar archivos. */
const overrides = new Map<number, Set<string>>()

function readWords(fileName: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(join(process.cwd(), "data", "wordle", fileName), "utf8")) as unknown
    if (!Array.isArray(raw)) return []
    return raw
      .map((e) => (typeof e === "string" ? e : String((e as { word?: unknown })?.word ?? "")))
      .filter((w) => w.length > 0)
  } catch {
    // si el archivo no está, se continúa con los demás
    return []
  }
}

function fileNamesFor(wordLength: number): string[] {
  return wordLength === 5
    ? ["league-valid-es.json", "valid-guesses.json", "word-list.json"]
    : [
        `league-valid-es-${wordLength}.json`,
        `valid-guesses-${wordLength}.json`,
        `daily-words-${wordLength}.json`,
        `palabras_${wordLength}.json`,
      ]
}

export function getValidWords(wordLength = 5): Set<string> {
  const override = overrides.get(wordLength)
  if (override) return override
  const hit = cache.get(wordLength)
  if (hit) return hit
  const set = new Set<string>()
  for (const name of fileNamesFor(wordLength)) {
    for (const w of readWords(name)) set.add(w.toLowerCase())
  }
  cache.set(wordLength, set)
  return set
}

/** ¿La palabra es un intento válido para la longitud vigente? */
export function isValidGuess(guess: string, wordLength = 5): boolean {
  return getValidWords(wordLength).has(guess.toLowerCase())
}

/** Pan de testing: limpia cache y overrides entre corridadas. */
export function __resetDictionaryCache(): void {
  cache.clear()
  overrides.clear()
}

/** Pan de testing: fuerza el diccionario de una longitud sin archivos. */
export function __setDictionaryForTests(wordLength: number, words: Iterable<string>): void {
  overrides.set(wordLength, new Set([...words].map((w) => w.toLowerCase())))
}
