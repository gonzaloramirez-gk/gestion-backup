/**
 * Reglas puras de las ausencias que se publican en `auth_custom.ausencias`.
 *
 * POR QUÉ ESTÁ ACÁ Y NO EN EL SERVICIO
 * Estas reglas son las que evitan ensuciar la tabla que lee la plataforma
 * externa con datos que no son ausencias (una `Renuncia` de dos años, un rango
 * de 252 días, un texto libre que no se entiende). Al ser puras se testean sin
 * base y se reusan desde el cron, la carga manual y PeopleForce.
 *
 * EL PROBLEMA ES QUE `razon` ES TEXTO LIBRE
 * La tabla actual tiene 15 variantes del mismo concepto (`Vacaciones`,
 * `Licencia por vacaciones`, `vacaciones`, con punto final, con espacio final,
 * con y sin tilde). El mapeo es una TABLA EXPLÍCITA, no un `startsWith`: si
 * aparece un valor nuevo, se rechaza y va al reporte en vez de adivinar.
 */

export const AUSENCIA_TIPOS = [
  "vacaciones",
  "licencia",
  "enfermedad",
  "feriado",
  "sancion",
] as const

export type AusenciaTipo = (typeof AUSENCIA_TIPOS)[number]

/** Rangos más largos que esto no son una ausencia: van al reporte. */
export const AUSENCIA_RANGO_MAXIMO_DIAS = 45

/**
 * Razones que NO son ausencias. Una `Renuncia` con `hasta 2028-10-27` pintaría
 * a la persona ausente por dos años en el calendario de la otra plataforma.
 */
const RAZONES_BLOQUEADAS = new Set(["renuncia", "inactivo", "inactiva", "baja"])

/** Mapeo explícito. La clave es el texto ya normalizado (sin tildes, minúsculas). */
const TIPO_POR_RAZON: Record<string, AusenciaTipo> = {
  vacaciones: "vacaciones",
  "licencia por vacaciones": "vacaciones",
  "vacaciones anuales": "vacaciones",

  licencia: "licencia",
  "licencia por estudio": "licencia",
  "licencia de estudio": "licencia",
  "licencia por estudio/examen": "licencia",
  estudio: "licencia",
  "dia de estudio": "licencia",
  "dia sin goce de sueldo": "licencia",
  "sin goce": "licencia",
  "licencia fallecimiento familiar": "licencia",
  mudanza: "licencia",
  ausencia: "licencia",

  enfermedad: "enfermedad",
  "licencia medica": "enfermedad",
  "licencia por enfermedad": "enfermedad",
  "licencia medica por reposo": "enfermedad",
  reposo: "enfermedad",
  "licencia por reposo": "enfermedad",
  // Typo real en la tabla de origen (2026-10-07): no se corrige el dato,
  // se mapea para que no se pierda.
  "licencia por resposo": "enfermedad",

  feriado: "feriado",
  "feriado nacional": "feriado",

  sancion: "sancion",
  "ausencia por sancion": "sancion",
}

/** Minúsculas, sin tildes, sin punto final, espacios colapsados. */
export function normalizeRazon(razon: string): string {
  return razon
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "")
    .trim()
}

export type AusenciaGuardResult =
  | { ok: true; tipo: AusenciaTipo }
  | { ok: false; reason: string }

/** Etiqueta humana que ve la plataforma externa. `razon` es texto libre allí. */
export const TIPO_LABEL: Record<AusenciaTipo, string> = {
  vacaciones: "Vacaciones",
  licencia: "Licencia",
  enfermedad: "Enfermedad",
  feriado: "Feriado",
  sancion: "Sanción",
}

/**
 * Los cinco valores de `time_off.type` (001/011/073). `sanction` es una
 * ausencia disciplinaria: sí se publica, con su propia etiqueta.
 */
export function tipoFromTimeOff(type: string): AusenciaTipo | null {
  switch (type) {
    case "vacation":
      return "vacaciones"
    case "license":
      return "licencia"
    case "sickness":
      return "enfermedad"
    case "holiday":
      return "feriado"
    case "sanction":
      return "sancion"
    default:
      return null
  }
}

/**
 * Tipo a partir de `peopleforce_leaves.leave_type`, que viene en el
 * vocabulario de PeopleForce (inglés y libre). Es una clasificación para
 * MOSTRAR: el valor crudo sigue en el espejo. Nunca devuelve null — una
 * licencia oficial siempre se publica, aunque sea como "licencia".
 */
export function tipoFromPfLeave(leaveType: string): AusenciaTipo {
  const value = normalizeRazon(leaveType)
  if (!value) return "licencia"
  if (value.includes("vacation") || value.includes("vacacion")) return "vacaciones"
  if (
    value.includes("sick") ||
    value.includes("medical") ||
    value.includes("medic") ||
    value.includes("enfermedad") ||
    value.includes("reposo")
  ) {
    return "enfermedad"
  }
  if (value.includes("sanction") || value.includes("sancion")) return "sancion"
  if (value.includes("holiday") || value.includes("feriado")) return "feriado"
  return "licencia"
}

export type RangoGuardResult = { ok: true } | { ok: false; reason: string }

/** Días inclusivos entre dos fechas ISO (`YYYY-MM-DD`). */
export function rangoDias(desde: string, hasta: string): number {
  const a = Date.parse(`${desde}T00:00:00Z`)
  const b = Date.parse(`${hasta}T00:00:00Z`)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.NaN
  return Math.round((b - a) / 86_400_000) + 1
}

/**
 * Validación del rango, aplicable a CUALQUIER fuente (incluida PeopleForce,
 * cuyo `leave_type` viene en otro vocabulario y no pasa por el mapeo de
 * `razon`).
 */
export function validateRange(desde: string, hasta: string): RangoGuardResult {
  const dias = rangoDias(desde, hasta)
  if (!Number.isFinite(dias)) return { ok: false, reason: "fechas inválidas" }
  if (dias <= 0) return { ok: false, reason: "rango invertido" }
  if (dias > AUSENCIA_RANGO_MAXIMO_DIAS) {
    return { ok: false, reason: `rango de ${dias} días (> ${AUSENCIA_RANGO_MAXIMO_DIAS})` }
  }
  return { ok: true }
}

/**
 * Decide si una ausencia se puede publicar. Devuelve el `tipo` normalizado o
 * el motivo del rechazo (que el modo shadow escribe en el reporte).
 */
export function classifyAusencia(input: {
  razon: string
  fechaDesde: string
  fechaHasta: string
}): AusenciaGuardResult {
  const razon = normalizeRazon(input.razon)

  if (razon.length === 0) return { ok: false, reason: "razon vacía" }
  if (RAZONES_BLOQUEADAS.has(razon)) {
    return { ok: false, reason: `razon bloqueada: ${razon}` }
  }

  const tipo = TIPO_POR_RAZON[razon]
  if (!tipo) return { ok: false, reason: `razon desconocida: ${razon}` }

  const rango = validateRange(input.fechaDesde, input.fechaHasta)
  if (!rango.ok) return { ok: false, reason: rango.reason }

  return { ok: true, tipo }
}
