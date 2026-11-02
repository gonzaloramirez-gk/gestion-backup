/**
 * Pure domain types — apercibimientos (registro disciplinario, NO ausencia).
 *
 * Un apercibimiento es un escalón por debajo de la sanción: queda registrado
 * con una fecha, un motivo y quién lo cargó, pero no descuenta ausencia, no
 * bloquea tareas y no participa de `time_off`. Por eso vive en su propio
 * archivo de dominio y no en `lib/domain/timeoff.ts`.
 */
import { isISODate } from "./date"

/** Etiqueta única en español (UI y mensajes). */
export const REPRIMAND_LABEL = "Apercibimiento"

/** Tope del motivo, alineado con el de las sanciones (`/api/pm/sanciones`). */
export const REPRIMAND_NOTE_MAX_LENGTH = 500

export type Reprimand = {
  id: string
  /** GLOBAL person id (`people.id`) — el registro sigue a la persona. */
  personId: string
  /** ISO date (YYYY-MM-DD) del día del apercibimiento. Sin fecha de fin. */
  date: string
  note: string
  /** users.id de quien lo cargó, cuando se conoce. */
  createdBy?: string
  /** username de quien lo cargó, resuelto en lectura para mostrar en la UI. */
  createdByName?: string
  /** ISO timestamp de la carga. Inmutable. */
  createdAt: string
  /** ISO timestamp de la última edición (o de la baja). Igual a createdAt si nunca se tocó. */
  updatedAt: string
  /** ISO timestamp de la baja lógica; presente solo en filas dadas de baja. */
  deletedAt?: string
  /** users.id de quien dio de baja el registro. */
  deletedBy?: string
}

/** Campos editables de un apercibimiento (payload de super y PM). */
export type ReprimandFields = {
  date: string
  note: string
}

/**
 * Valida los campos de un apercibimiento (pure, auth-free: la usan la server
 * action del supervisor, la ruta del PM y los tests). Solo hay fecha de inicio:
 * un apercibimiento se emite en un día, no cubre un rango.
 */
export function parseReprimandFields(
  input: { date?: unknown; note?: unknown },
): { ok: true; value: ReprimandFields } | { ok: false; error: string } {
  const date = typeof input.date === "string" ? input.date.trim() : ""
  if (!date) {
    return { ok: false, error: "La fecha es obligatoria." }
  }
  if (!isISODate(date)) {
    return { ok: false, error: "La fecha debe ser válida (AAAA-MM-DD)." }
  }
  const note = typeof input.note === "string" ? input.note.trim() : ""
  if (!note) {
    return { ok: false, error: "El motivo es obligatorio." }
  }
  if (note.length > REPRIMAND_NOTE_MAX_LENGTH) {
    return {
      ok: false,
      error: `El motivo no puede superar los ${REPRIMAND_NOTE_MAX_LENGTH} caracteres.`,
    }
  }
  return { ok: true, value: { date, note } }
}
