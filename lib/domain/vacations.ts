/**
 * Pure domain — reglas de negocio de vacaciones (VR-1..VR-5, VR-9).
 *
 * Cero dependencias de framework/DB (REQ-CC-001): importable desde server
 * (actions) y client (preview del form). El rules engine devuelve issues[]
 * con código + mensaje en español + severidad (D8); la action lo usa como
 * árbitro y el form para el preview en vivo.
 *
 * Reglas (spec + reglas confirmadas):
 *  - Bloques de 7 días lun→dom; inicio lunes o día corrido por feriado.
 *  - Lunes feriado → arranca martes (termina lunes siguiente, 7 días);
 *    lunes Y martes feriados → arranca miércoles. Feriado en medio NO corre.
 *  - Duración default 2 bloques (14 días); máx 3 configurable; 3 bloques
 *    requiere antigüedad ≥ 2 años (interpretación documentada en
 *    apply-progress: el escenario "Default" del spec exige 2 bloques válidos
 *    con configuración default, así que la antigüedad gatea solo el 3er bloque).
 *  - Meses habilitados 2026-10/12 + 2027-01..08 (excl. nov-2026, may-2027);
 *    spill al mes siguiente ≤ 3 días corridos; meses excluidos/no habilitados
 *    SIEMPRE inválidos aunque el spill sea ≤ 3.
 *  - Sin solapamiento de célula (pre-check UX; la DB es el árbitro final).
 */
import { addDays, isoDate, todayISO } from "./date"

/** Meses habilitados para INICIAR (y recibir spill ≤ 3) un bloque. */
export const ENABLED_MONTHS = [
  "2026-10",
  "2026-12",
  "2027-01",
  "2027-02",
  "2027-03",
  "2027-04",
  "2027-06",
  "2027-07",
  "2027-08",
] as const

/** Meses excluidos: siempre inválidos, aun con spill ≤ 3 (mensaje propio). */
export const EXCLUDED_MONTHS = ["2026-11", "2027-05"] as const

export type VacationIssueCode =
  | "not-monday"
  | "holiday-correction"
  | "excluded-month"
  | "not-enabled-month"
  | "month-spill"
  | "too-many-blocks"
  | "long-block-seniority"
  | "cell-overlap"
  | "notice-too-short"
  | "start-in-past"

export type VacationIssue = {
  code: VacationIssueCode
  message: string
  severity: "error" | "warning"
}

export type VacationPlan = {
  /** Primer día del bloque (lunes, o martes/miércoles si hubo corrección). */
  startDate: string
  /** Último día del bloque (start + blocks*7 - 1). */
  endDate: string
  /** Día de reincorporación (end + 1). */
  reintegrationDate: string
  /** Presente cuando el lunes (o lunes+martes) era feriado. */
  correction?: {
    /** Lunes ancla elegido por el usuario. */
    monday: string
    /** Fechas feriadas que corrieron el inicio. */
    holidayDates: string[]
  }
}

export type VacationValidation = {
  ok: boolean
  plan: VacationPlan | null
  issues: VacationIssue[]
}

export type VacationConfig = {
  seniorityYears: number
  maxBlocks: number
}

export type VacationRange = { start: string; end: string }

const MONTH_LABELS: Record<string, string> = {
  "2026-10": "octubre 2026",
  "2026-11": "noviembre 2026",
  "2026-12": "diciembre 2026",
  "2027-01": "enero 2027",
  "2027-02": "febrero 2027",
  "2027-03": "marzo 2027",
  "2027-04": "abril 2027",
  "2027-05": "mayo 2027",
  "2027-06": "junio 2027",
  "2027-07": "julio 2027",
  "2027-08": "agosto 2027",
}

function monthLabel(month: string): string {
  return MONTH_LABELS[month] ?? month
}

/** 0 = domingo … 6 = sábado (getDay), 1 = lunes. */
function weekdayOf(dateISO: string): number {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).getDay()
}

function isMonday(dateISO: string): boolean {
  return weekdayOf(dateISO) === 1
}

/** Lunes de la semana que contiene la fecha dada. */
function mondayOf(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  const date = new Date(y, m - 1, d)
  const offset = (date.getDay() + 6) % 7 // 0 = lunes
  date.setDate(date.getDate() - offset)
  return isoDate(date)
}

/**
 * Planifica un bloque de `blocks` semanas a partir de un lunes ancla.
 * Corrección por feriado: si el lunes es feriado arranca martes; si lunes Y
 * martes son feriados, arranca miércoles (máx 2 correcciones). El feriado NO
 * consume días: el bloque siempre dura blocks*7 días corridos.
 */
export function planVacationBlock(monday: string, blocks: number, holidays: ReadonlySet<string>): VacationPlan {
  let start = monday
  const holidayDates: string[] = []
  // Solo el lunes y el martes pueden correr el inicio (regla lun→mar→mié).
  while (holidays.has(start) && start <= addDays(monday, 1)) {
    holidayDates.push(start)
    start = addDays(start, 1)
  }
  const end = addDays(start, blocks * 7 - 1)
  const plan: VacationPlan = {
    startDate: start,
    endDate: end,
    reintegrationDate: addDays(end, 1),
  }
  if (holidayDates.length > 0) {
    plan.correction = { monday, holidayDates }
  }
  return plan
}

function error(code: VacationIssueCode, message: string): VacationIssue {
  return { code, message, severity: "error" }
}

/**
 * Valida una solicitud de vacaciones (nueva o editada). El input es puro:
 * la fecha de hoy se pasa explícitamente para tests deterministas.
 */
export function validateVacationRequest(input: {
  startDate: string
  blocks: number
  config: VacationConfig
  cellRanges: VacationRange[]
  holidays: ReadonlySet<string>
  today?: string
}): VacationValidation {
  const today = input.today ?? todayISO()
  const issues: VacationIssue[] = []

  // 1. Inicio en el pasado.
  if (input.startDate < today) {
    issues.push(error("start-in-past", "La fecha de inicio no puede ser anterior a hoy."))
  }

  // 2. El inicio tiene que ser un lunes (ancla) o un día corrido por feriado.
  //    - Lunes ancla: siempre válido; si el lunes (o martes) es feriado el
  //      plan se corre solo (VR-2) y se emite un warning de corrección.
  //    - No-lunes: solo válido si ES el día corrido del plan (el lunes de su
  //      semana era feriado y el plan arranca exactamente en la fecha pedida).
  const monday = mondayOf(input.startDate)
  const plan = planVacationBlock(monday, input.blocks, input.holidays)
  if (isMonday(input.startDate)) {
    if (plan.correction) {
      issues.push({
        code: "holiday-correction",
        message:
          plan.correction.holidayDates.length > 1
            ? "El lunes y el martes son feriados: tu bloque arranca el miércoles."
            : "El lunes es feriado: tu bloque arranca el martes.",
        severity: "warning",
      })
    }
  } else if (plan.startDate !== input.startDate) {
    issues.push(
      error(
        "not-monday",
        "Las vacaciones tienen que empezar un lunes (o el martes/miércoles siguiente si el lunes es feriado).",
      ),
    )
  }

  // 3. Bloques: 1..3 y dentro del máximo configurado.
  if (!Number.isInteger(input.blocks) || input.blocks < 1 || input.blocks > 3) {
    issues.push(error("too-many-blocks", "Cada pedido tiene que ser de 1 a 3 bloques de 7 días."))
  } else if (input.blocks > input.config.maxBlocks) {
    issues.push(
      error(
        "too-many-blocks",
        `El máximo de bloques para tu configuración es ${input.config.maxBlocks} (cada bloque son 7 días).`,
      ),
    )
  } else if (input.blocks === 3 && input.config.seniorityYears < 2) {
    issues.push(
      error(
        "long-block-seniority",
        "Para pedir 3 bloques (21 días) necesitás al menos 2 años de antigüedad en el equipo.",
      ),
    )
  }

  // 4. Meses habilitados + cruce de mes (≤ 3 días corridos en el siguiente).
  if (plan.startDate && plan.endDate) {
    const startMonth = plan.startDate.slice(0, 7)
    const endMonth = plan.endDate.slice(0, 7)
    if (!ENABLED_MONTHS.includes(startMonth as (typeof ENABLED_MONTHS)[number])) {
      const excluded = (EXCLUDED_MONTHS as readonly string[]).includes(startMonth)
      issues.push(
        excluded
          ? error("excluded-month", `El mes ${monthLabel(startMonth)} está excluido para vacaciones.`)
          : error("not-enabled-month", `El mes ${monthLabel(startMonth)} no está habilitado para vacaciones.`),
      )
    }
    if (endMonth !== startMonth) {
      if (!ENABLED_MONTHS.includes(endMonth as (typeof ENABLED_MONTHS)[number])) {
        const excluded = (EXCLUDED_MONTHS as readonly string[]).includes(endMonth)
        issues.push(
          excluded
            ? error("excluded-month", `El bloque toca ${monthLabel(endMonth)}, un mes excluido para vacaciones.`)
            : error("not-enabled-month", `El bloque toca ${monthLabel(endMonth)}, un mes no habilitado.`),
        )
      } else {
        const spillDays = Number(plan.endDate.slice(8, 10))
        if (spillDays > 3) {
          issues.push(
            error(
              "month-spill",
              `El bloque cruza de mes con ${spillDays} días en el mes siguiente; se permiten como máximo 3.`,
            ),
          )
        }
      }
    }
  }

  // 5. Solapamiento de célula (pre-check de UX — la DB es el árbitro final).
  if (plan.startDate && plan.endDate) {
    const overlap = input.cellRanges.some(
      (range) => range.start <= plan.endDate && range.end >= plan.startDate,
    )
    if (overlap) {
      issues.push(error("cell-overlap", "Alguien de tu célula ya tiene vacaciones en ese período."))
    }
  }

  return { ok: issues.every((issue) => issue.severity !== "error"), plan: plan.startDate ? plan : null, issues }
}

/**
 * Estado derivado del pedido (D3): cancelled → rejected (cualquier columna) →
 * approved (ambas) → pending.
 */
export type VacationDerivedStatus = "cancelled" | "rejected" | "approved" | "pending"

export function vacationStatus(input: {
  statusSupervisor: "pending" | "approved" | "rejected"
  statusPm: "pending" | "approved" | "rejected"
  cancelledAt: string | null
}): VacationDerivedStatus {
  if (input.cancelledAt) return "cancelled"
  if (input.statusSupervisor === "rejected" || input.statusPm === "rejected") return "rejected"
  if (input.statusSupervisor === "approved" && input.statusPm === "approved") return "approved"
  return "pending"
}

/** Días corridos entre dos fechas (b - a). */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number)
  const [by, bm, bd] = b.split("-").map(Number)
  const ms = new Date(by, bm - 1, bd).getTime() - new Date(ay, am - 1, ad).getTime()
  return Math.round(ms / 86_400_000)
}

/**
 * Regla de 30 días (VR-9): el dueño puede editar/cancelar solo si faltan
 * ≥ 30 días corridos al inicio (cálculo con fechas ART, nunca new Date local).
 */
export function canEditOrCancel(today: string, startDate: string): boolean {
  return daysBetween(today, startDate) >= 30
}

export function noticeIssue(today: string, startDate: string): VacationIssue | null {
  if (canEditOrCancel(today, startDate)) return null
  return {
    code: "notice-too-short",
    message: "Solo podés editar o cancelar con al menos 30 días de anticipación al inicio.",
    severity: "error",
  }
}