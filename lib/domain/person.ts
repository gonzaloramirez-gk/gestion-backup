/**
 * Pure domain helpers — global person identity.
 * No Next.js or I/O dependencies on purpose (REQ-CC-001).
 *
 * A person's canonical id is their normalized name ("nombre apellido"):
 * lowercase, accents stripped (NFD + combining marks removed), email
 * addresses dropped, separators (space/hyphen/underscore) collapsed into
 * dots. Deterministic and idempotent: the same physical person always
 * normalizes to the same canonical, across cells and sheets.
 */

const EMAIL_IN_BRACKETS = /<[^<>]*@[^<>]*>/g

/**
 * Normalizes a raw member/sheet name into a person's canonical id, or null
 * when nothing recognizable remains (empty, email-only, separators only).
 *
 * Steps, in order:
 *   1. lowercase
 *   2. NFC input → NFD and drop combining marks (\u0300-\u036f): accents go
 *      away without a locale table ("Pérez" → "perez")
 *   3. drop email addresses wrapped in angle brackets ("Name <a@b.c>" — the
 *      spec's sheet format); a bare "a@b.c" keeps only the part before "@"
 *      ("drop @domain")
 *   4. spaces / hyphens / underscores → dots
 *   5. collapse repeated dots, trim edge dots, null when empty
 */
export function normalizePersonName(name: string): string | null {
  if (!name) return null
  const value = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(EMAIL_IN_BRACKETS, " ")
    .replace(/@[\w.-]*/g, "")
    .replace(/[\s_-]+/g, ".")
    .replace(/\.{2,}/g, ".")
    .replace(/^\.+|\.+$/g, "")
  return value.length > 0 ? value : null
}

/** Canonical id of a person = normalized name. */
export const personIdOf = normalizePersonName
