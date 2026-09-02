/**
 * Pure domain types + datos locales de feriados argentinos.
 *
 * Sin dependencias (REQ-CC-001): importable desde server y client. Los datos
 * de fallback y los overrides viven acá para que el service de feriados
 * (`lib/services/holidays.ts`) los use sin acoplarse a la API.
 */

export type Holiday = {
  /** ISO date (YYYY-MM-DD). */
  date: string
  name: string
  /** 'feriado' | 'puente' | 'inamovible' | 'trasladable' … */
  type: string
  /** 'api' | 'override' | 'fallback' | 'manual' (manual = creado/editado por la PM). */
  source: "api" | "override" | "fallback" | "manual"
}

/**
 * Overrides locales 2027 (regla confirmada): la API aún no publica los
 * trasladables corridos a lunes (Güemes 17/6 → lun 21/6, San Martín 17/8 →
 * lun 16/8). Se aplican SIEMPRE después de cada fetch y pisando lo que venga
 * de la API (source 'override').
 */
export const OVERRIDES_2027: Holiday[] = [
  { date: "2027-06-21", name: "Paso a la Inmortalidad del General Martín Güemes (trasladado)", type: "trasladable", source: "override" },
  { date: "2027-08-16", name: "Paso a la Inmortalidad del Gral. José de San Martín (trasladado)", type: "trasladable", source: "override" },
]

/**
 * Fallback dataset hardcodeado 2026/2027 — se usa cuando la API no responde
 * (VR-6: "Ante fallo de la API, MUST usar cache/dataset local"). Snapshot del
 * endpoint api.argentinadatos.com/v1/feriados/{año} del 2026-08-22.
 */
export const FALLBACK_DATASET: Holiday[] = [
  // 2026
  { date: "2026-01-01", name: "Año nuevo", type: "inamovible", source: "fallback" },
  { date: "2026-02-16", name: "Carnaval", type: "inamovible", source: "fallback" },
  { date: "2026-02-17", name: "Carnaval", type: "inamovible", source: "fallback" },
  { date: "2026-03-23", name: "Puente turístico no laborable", type: "puente", source: "fallback" },
  { date: "2026-03-24", name: "Día Nacional de la Memoria por la Verdad y la Justicia", type: "inamovible", source: "fallback" },
  { date: "2026-04-02", name: "Día del Veterano y de los Caídos en la Guerra de Malvinas", type: "inamovible", source: "fallback" },
  { date: "2026-04-03", name: "Viernes Santo", type: "inamovible", source: "fallback" },
  { date: "2026-05-01", name: "Día del Trabajador", type: "inamovible", source: "fallback" },
  { date: "2026-05-25", name: "Día de la Revolución de Mayo", type: "inamovible", source: "fallback" },
  { date: "2026-06-15", name: "Paso a la Inmortalidad del General Martín Güemes (17/6)", type: "trasladable", source: "fallback" },
  { date: "2026-06-20", name: "Paso a la Inmortalidad del General Manuel Belgrano", type: "inamovible", source: "fallback" },
  { date: "2026-07-09", name: "Día de la Independencia", type: "inamovible", source: "fallback" },
  { date: "2026-07-10", name: "Puente turístico no laborable", type: "puente", source: "fallback" },
  { date: "2026-08-17", name: "Paso a la Inmortalidad del Gral. José de San Martín", type: "trasladable", source: "fallback" },
  { date: "2026-10-12", name: "Día del Respeto a la Diversidad Cultural", type: "trasladable", source: "fallback" },
  { date: "2026-11-23", name: "Día de la Soberanía Nacional (20/11)", type: "trasladable", source: "fallback" },
  { date: "2026-12-07", name: "Puente turístico no laborable", type: "puente", source: "fallback" },
  { date: "2026-12-08", name: "Día de la Inmaculada Concepción de María", type: "inamovible", source: "fallback" },
  { date: "2026-12-25", name: "Navidad", type: "inamovible", source: "fallback" },
  // 2027 (la API aún no corre los trasladables — los overrides los agregan)
  { date: "2027-01-01", name: "Año nuevo", type: "inamovible", source: "fallback" },
  { date: "2027-02-08", name: "Carnaval", type: "inamovible", source: "fallback" },
  { date: "2027-02-09", name: "Carnaval", type: "inamovible", source: "fallback" },
  { date: "2027-03-24", name: "Día Nacional de la Memoria por la Verdad y la Justicia", type: "inamovible", source: "fallback" },
  { date: "2027-03-26", name: "Viernes Santo", type: "inamovible", source: "fallback" },
  { date: "2027-04-02", name: "Día del Veterano y de los Caídos en la Guerra de Malvinas", type: "inamovible", source: "fallback" },
  { date: "2027-05-01", name: "Día del Trabajador", type: "inamovible", source: "fallback" },
  { date: "2027-05-25", name: "Día de la Revolución de Mayo", type: "inamovible", source: "fallback" },
  { date: "2027-06-17", name: "Paso a la Inmortalidad del General Martín Güemes", type: "trasladable", source: "fallback" },
  { date: "2027-06-20", name: "Paso a la Inmortalidad del General Manuel Belgrano", type: "inamovible", source: "fallback" },
  { date: "2027-07-09", name: "Día de la Independencia", type: "inamovible", source: "fallback" },
  { date: "2027-08-17", name: "Paso a la Inmortalidad del Gral. José de San Martín", type: "trasladable", source: "fallback" },
  { date: "2027-10-12", name: "Día del Respeto a la Diversidad Cultural", type: "trasladable", source: "fallback" },
  { date: "2027-11-20", name: "Día de la Soberanía Nacional", type: "trasladable", source: "fallback" },
  { date: "2027-12-08", name: "Día de la Inmaculada Concepción de María", type: "inamovible", source: "fallback" },
  { date: "2027-12-25", name: "Navidad", type: "inamovible", source: "fallback" },
]