/**
 * Pure domain — reglas de negocio de vacaciones (VR-1..VR-5, VR-9).
 *
 * Cero dependencias de framework/DB (REQ-CC-001): importable desde server
 * (actions) y client (preview del form). El rules engine devuelve issues[]
 * con código + mensaje en español + severidad (D8); la action lo usa como
 * árbitro y el form para el preview en vivo.
 *
 * Modelo MULTI-BLOQUE (regla confirmada): UN pedido contiene 1..max_blocks
 * bloques de 7 días cada uno, CONSECUTIVOS (semanas adyacentes) o SALTEADOS
 * (distintas semanas/meses). Cada bloque se valida individualmente (feriado,
 * meses, cruce de mes) y en conjunto (cantidad máx por config, sin
 * solapamiento entre bloques del mismo pedido).
 *
 * Reglas (spec + reglas confirmadas):
 *  - Cada bloque: 7 días lun→dom; inicio lunes o día corrido por feriado.
 *  - Lunes feriado → arranca martes (termina lunes siguiente, 7 días);
 *    lunes Y martes feriados → arranca miércoles. Feriado en medio NO corre.
 *  - Máximo de bloques SOLO de la config por usuario (max_blocks, default 2;
 *    3 si el PM/supervisor lo asignó). seniority_years es INFORMATIVO: no
 *    gatea ni habilita bloques.
 *  - Meses habilitados 2026-10/12 + 2027-01..08 (excl. nov-2026, may-2027):
 *    la semana vale si TOCA un mes habilitado (por inicio O por fin) — el
 *    último lunes de un mes excluido (30/11/2026, 31/05/2027) termina en el
 *    mes habilitado siguiente y es válido. Mes diferido libre (regla usuario).
 *  - Sin solapamiento de célula (pre-check UX; la DB es el árbitro final) y
 *    sin solapamiento entre bloques del MISMO pedido.
 *  - Semana consecutiva INMEDIATA: si un ancla es EXACTAMENTE la semana
 *    siguiente del ancla previo (anchor = prevAnchor + 7), el bloque se
 *    planifica como semana COMPLETA del ancla SIN corrimiento por feriado —
 *    la persona ya está de vacaciones desde la semana anterior, el feriado
 *    cae dentro de sus vacaciones continuas y no hay nada que correr (p.ej.
 *    carnaval 08-09/02/2027 con anclas 01/02 y 08/02 → bloques 1..7 y 8..14,
 *    no 1..7 y 10..16). La corrección por feriado solo aplica a un ancla que
 *    NO es la semana siguiente del ancla previo (bloque suelto o salteado).
 *  - Continuación consecutiva: si el plan de un ancla lunes se superpone con el
 *    rango REAL del bloque anterior (p.ej. el anterior se corrió por feriado y
 *    el ancla siguiente cae dentro de su semana), el bloque CONTINÚA el día
 *    después de que termina el anterior (start = prev.end + 1, end = start + 6)
 *    con `continuation.previousEndDate` — nunca se solapan días reales.
 */
import { addDays, isoDate, todayISO } from "./date"

/** Meses habilitados para INICIAR (o terminar) un bloque. */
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

/** Meses excluidos: la semana debe tocar algún mes habilitado (30/11 y 31/05 valen). */
export const EXCLUDED_MONTHS = ["2026-11", "2027-05"] as const

/** Antelación mínima para pedir/editar/cancelar vacaciones (días corridos). */
export const NOTICE_DAYS = 30

/**
 * Fecha límite del autoservicio de vacaciones de los MIEMBROS: se puede pedir
 * hasta el 31 de octubre de 2026 INCLUSIVE (ART). Desde el 1 de noviembre el
 * pedido queda cerrado — las vacaciones se gestionan por supervisor/PM.
 */
export const VACATION_REQUEST_DEADLINE = "2026-10-31"

/** Mensaje del plazo vencido — error del service y cartel del planner (estado c). */
export const VACATION_REQUEST_DEADLINE_MESSAGE =
  "El plazo para pedir vacaciones venció el 31 de octubre de 2026."

/**
 * ¿El autoservicio de vacaciones está abierto para la fecha ART dada? Abierto
 * hasta VACATION_REQUEST_DEADLINE INCLUSIVE (la comparación lexicográfica de
 * ISO YYYY-MM-DD es segura por el zero-padding). `today` inyectable para
 * tests; default: hoy en ART vía todayISO.
 */
export function vacationRequestsOpen(today: string = todayISO()): boolean {
  return today <= VACATION_REQUEST_DEADLINE
}

/**
 * Excepción de octubre (regla confirmada): durante OCTUBRE no se exige la
 * antelación de 30 días — es el mes de planificación del año siguiente.
 * Aplica a pedidos NUEVOS, edición de fechas y cancelación por igual.
 */
export function noticeWaived(today: string): boolean {
  return today.slice(5, 7) === "10"
}

/**
 * ¿La antelación de 30 días BLOQUEA este inicio? Única fuente de verdad para
 * el engine y para la UI (calendario deshabilita, preview muestra el issue):
 * false solo cuando el mes de hoy es octubre (excepción) o faltan ≥ 30 días.
 */
export function noticeBlocked(today: string, startDate: string): boolean {
  return !noticeWaived(today) && !canEditOrCancel(today, startDate)
}

export type VacationIssueCode =
  | "not-monday"
  | "holiday-correction"
  | "excluded-month"
  | "not-enabled-month"
  | "too-many-blocks"
  | "block-overlap"
  | "cell-overlap"
  | "notice-too-short"
  | "start-in-past"

export type VacationIssue = {
  code: VacationIssueCode
  message: string
  severity: "error" | "warning"
  /** Índice 0-based del bloque al que pertenece el issue (per-bloque). */
  blockIndex?: number
}

export type VacationPlan = {
  /** Primer día del bloque (lunes, o martes/miércoles si hubo corrección). */
  startDate: string
  /** Último día del bloque (start + 6). */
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
  /**
   * Presente cuando el bloque CONTINÚA tras el bloque anterior: el plan del
   * ancla se superponía con el rango REAL del anterior (p.ej. corrió por
   * feriado) y este bloque arranca el día después de que termina el anterior.
   * NO es una corrección por feriado.
   */
  continuation?: {
    /** Fin REAL del bloque anterior (este bloque arranca el día siguiente). */
    previousEndDate: string
  }
}

/** Un bloque pedido: el lunes ancla (o día corrido por feriado, server-side). */
export type VacationBlockInput = { startDate: string }

export type VacationValidation = {
  ok: boolean
  /** Un plan por bloque, en el orden del input (corregido por feriado). */
  plans: VacationPlan[]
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
  "2027-09": "septiembre 2027",
}

function monthLabel(month: string): string {
  return MONTH_LABELS[month] ?? month
}

/** Fecha corta "5 oct" (es-AR) para los mensajes per-bloque. */
export function shortDate(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short" })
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
export function mondayOf(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  const date = new Date(y, m - 1, d)
  const offset = (date.getDay() + 6) % 7 // 0 = lunes
  date.setDate(date.getDate() - offset)
  return isoDate(date)
}

/**
 * Día hasta donde un bloque BLOQUEA a la célula (excl_end): el corrimiento por
 * feriado mueve el bloque N días adelante y agrega N días al final — esos días
 * "prestados" NO bloquean al siguiente usuario (regla del usuario: el lunes
 * siguiente se puede pedir aunque se comparta el día del corrimiento).
 * Sin corrección → el bloque bloquea hasta su endDate.
 */
export function blockConflictEnd(plan: VacationPlan): string {
  const shiftDays = plan.correction?.holidayDates.length ?? 0
  return shiftDays === 0 ? plan.endDate : addDays(plan.endDate, -shiftDays)
}

/**
 * ¿La semana de este lunes TOCA un mes habilitado (por inicio O por fin) Y
 * termina DENTRO del ciclo? Regla de meses actual: nov-2026 y may-2027 son
 * excluidos, pero sus últimos lunes (30/11, 31/05) terminan en el mes
 * habilitado siguiente y valen. Además, la semana NO puede terminar DESPUÉS
 * del último mes del ciclo: el último lunes de agosto 2027 (30/08) termina en
 * septiembre — fuera del ciclo — y no se puede pedir (regla del usuario).
 */
export function isWeekEnabled(monday: string, holidays: ReadonlySet<string> = new Set()): boolean {
  const plan = planVacationBlock(monday, holidays)
  const startMonth = plan.startDate.slice(0, 7)
  const endMonth = plan.endDate.slice(0, 7)
  const lastEnabledMonth = ENABLED_MONTHS[ENABLED_MONTHS.length - 1]
  return (
    (ENABLED_MONTHS.includes(startMonth as (typeof ENABLED_MONTHS)[number]) ||
      ENABLED_MONTHS.includes(endMonth as (typeof ENABLED_MONTHS)[number])) &&
    endMonth <= lastEnabledMonth
  )
}

/**
 * Planifica UN bloque de 7 días a partir de un lunes ancla. Corrección por
 * feriado: si el lunes es feriado arranca martes; si lunes Y martes son
 * feriados, arranca miércoles (máx 2 correcciones). El feriado NO consume
 * días: el bloque siempre dura 7 días corridos.
 */
export function planVacationBlock(monday: string, holidays: ReadonlySet<string>): VacationPlan {
  let start = monday
  const holidayDates: string[] = []
  // Solo el lunes y el martes pueden correr el inicio (regla lun→mar→mié).
  while (holidays.has(start) && start <= addDays(monday, 1)) {
    holidayDates.push(start)
    start = addDays(start, 1)
  }
  const end = addDays(start, 6)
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

/**
 * Planifica la semana COMPLETA de un ancla que es la semana INMEDIATAMENTE
 * siguiente al ancla previo (anchor === prevAnchor + 7): la persona ya está
 * de vacaciones desde la semana anterior, así que un feriado en el lunes (o
 * lunes+martes) de ESTA semana cae dentro de sus vacaciones continuas y NO
 * corre el inicio. Por eso el plan sale SIN `correction` (el inicio REAL es
 * el ancla mismo).
 */
function planConsecutiveWeek(anchor: string): VacationPlan {
  const end = addDays(anchor, 6)
  return {
    startDate: anchor,
    endDate: end,
    reintegrationDate: addDays(end, 1),
  }
}

/**
 * Planifica N bloques en orden (anclas lunes). Continuación consecutiva:
 * si el plan de un ancla SE SOLAPA de verdad con el rango REAL del bloque
 * anterior (overlap en ambos sentidos — p.ej. el anterior se corrió por
 * feriado y el ancla siguiente cae dentro), el bloque arranca el día después
 * de que termina el anterior (start = prev.end + 1, end = start + 6) y lleva
 * `continuation.previousEndDate`. Sin superposición, cada bloque es
 * planVacationBlock(anchor) puro. Una semana ANTERIOR a la del bloque previo
 * NO se corre: pedir primero el lunes 30/08 y después el lunes 23/08 deja los
 * dos pedidos como fueron elegidos (el one-sided check los apilaba en
 * septiembre).
 *
 * Semana consecutiva INMEDIATA (anchor === prevAnchor + 7): el bloque se
 * planifica como semana COMPLETA del ancla sin corrimiento por feriado
 * (planConsecutiveWeek) — el feriado cae dentro de vacaciones ya empezadas.
 * La continuación por superposición corre DESPUÉS sobre ese plan limpio: si
 * el previo se corrió por feriado y el ancla consecutivo cae dentro de su
 * rango REAL (p.ej. ancla 08/02 corrido a 10..16 + ancla 15/02 → 17..23),
 * la continuación existente sigue ajustando como siempre.
 */
export function planVacationBlocks(anchors: string[], holidays: ReadonlySet<string>): VacationPlan[] {
  const plans: VacationPlan[] = []
  anchors.forEach((anchor, index) => {
    const consecutiveWeek = index > 0 && anchor === addDays(anchors[index - 1], 7)
    const plan = consecutiveWeek ? planConsecutiveWeek(anchor) : planVacationBlock(anchor, holidays)
    const prev = plans[index - 1]
    // Un MISMO lunes repetido no es intención consecutiva: es la misma semana
    // (el check de block-overlap la rechaza, como siempre). La continuación
    // aplica a un ancla NUEVO cuya semana SOLAPA el rango REAL del bloque
    // anterior — overlap bilateral, no basta con "arranca antes del fin del
    // anterior" (eso apilaba semanas anteriores al bloque previo).
    if (prev && anchor !== anchors[index - 1] && plan.startDate <= prev.endDate && prev.startDate <= plan.endDate) {
      const startDate = addDays(prev.endDate, 1)
      const endDate = addDays(startDate, 6)
      plans.push({
        startDate,
        endDate,
        reintegrationDate: addDays(endDate, 1),
        continuation: { previousEndDate: prev.endDate },
      })
    } else {
      plans.push(plan)
    }
  })
  return plans
}

function error(code: VacationIssueCode, message: string): VacationIssue {
  return { code, message, severity: "error" }
}

/** Envuelve un issue con el prefijo del bloque (para mensajes per-bloque). */
function blockIssue(index: number, anchor: string, issue: VacationIssue): VacationIssue {
  return {
    ...issue,
    blockIndex: index,
    message: `Bloque ${index + 1} (${shortDate(anchor)}): ${issue.message}`,
  }
}

/**
 * Reglas de UN bloque individual: ancla, feriado, mes de inicio. El plan
 * FINAL (ya corrido por feriado o por continuación consecutiva) llega como
 * parámetro: los checks de mes y célula corren sobre el rango REAL del bloque.
 */
function validateSingleBlock(
  index: number,
  input: VacationBlockInput,
  plan: VacationPlan,
  today: string,
  holidays: ReadonlySet<string>,
  cellRanges: VacationRange[],
): VacationIssue[] {
  const issues: VacationIssue[] = []

  // 1. Inicio en el pasado.
  if (input.startDate < today) {
    issues.push(blockIssue(index, input.startDate, error("start-in-past", "La fecha de inicio no puede ser anterior a hoy.")))
  }

  // 1b. Antelación de 30 días (regla confirmada): el inicio REAL del plan
  //     tiene que estar ≥ 30 días corridos desde hoy, salvo excepción de
  //     octubre (noticeWaived). Aplica a pedidos nuevos y a fechas nuevas de
  //     una edición — el mismo guard que edit/cancel (VR-9) pero sobre lo
  //     que se está pidiendo ahora.
  if (noticeBlocked(today, plan.startDate)) {
    issues.push(
      blockIssue(
        index,
        input.startDate,
        error("notice-too-short", "Debe empezar con al menos 30 días de anticipación."),
      ),
    )
  }

  // 2. El inicio tiene que ser un lunes (ancla) o un día corrido por feriado.
  //    - Lunes ancla: siempre válido; si el lunes (o martes) es feriado el
  //      plan se corre solo (VR-2) y se emite un warning de corrección — SOLO
  //      si el plan FINAL quedó corrido (plan.correction): un bloque
  //      consecutivo inmediato (semana completa del ancla) o una continuación
  //      NO se corren aunque el lunes ancla sea feriado, y no avisan.
  //    - No-lunes: solo válido si ES el día corrido del plan del ancla
  //      (anchorPlan — la semana del ancla, independiente del plan final).
  const anchorPlan = planVacationBlock(mondayOf(input.startDate), holidays)
  if (isMonday(input.startDate)) {
    if (plan.correction) {
      issues.push(
        blockIssue(
          index,
          input.startDate,
          {
            code: "holiday-correction",
            message:
              plan.correction.holidayDates.length > 1
                ? "El lunes y el martes son feriados: el bloque arranca el miércoles."
                : "El lunes es feriado: el bloque arranca el martes.",
            severity: "warning",
          },
        ),
      )
    }
  } else if (anchorPlan.startDate !== input.startDate) {
    issues.push(
      blockIssue(
        index,
        input.startDate,
        error(
          "not-monday",
          "El bloque tiene que empezar un lunes (o el martes/miércoles siguiente si el lunes es feriado).",
        ),
      ),
    )
  }

  // 3. La semana tiene que tocar ALGÚN mes habilitado (por inicio O por fin):
//    un bloque que arranca en el último lunes de un mes excluido (30/11/2026,
//    31/05/2027) termina en el mes habilitado siguiente y es válido. El mes
//    diferido queda libre (regla del usuario). Se valida sobre el plan FINAL:
//    un bloque corrido (feriado o continuación) valida su mes REAL. Además,
//    la semana NO puede TERMINAR después del último mes del ciclo: el último
//    lunes de agosto 2027 (30/08) termina en septiembre — fuera del ciclo —
//    y se rechaza aunque su inicio toque agosto (regla del usuario).
  const startMonth = plan.startDate.slice(0, 7)
  const endMonth = plan.endDate.slice(0, 7)
  const startEnabled = ENABLED_MONTHS.includes(startMonth as (typeof ENABLED_MONTHS)[number])
  const endEnabled = ENABLED_MONTHS.includes(endMonth as (typeof ENABLED_MONTHS)[number])
  const lastEnabledMonth = ENABLED_MONTHS[ENABLED_MONTHS.length - 1]
  const endsBeyondCycle = endMonth > lastEnabledMonth
  if ((!startEnabled && !endEnabled) || endsBeyondCycle) {
    const excluded = (EXCLUDED_MONTHS as readonly string[]).includes(startMonth)
    issues.push(
      blockIssue(
        index,
        input.startDate,
        endsBeyondCycle
          ? error("not-enabled-month", `El mes ${monthLabel(endMonth)} no está habilitado para vacaciones.`)
          : excluded
            ? error("excluded-month", `El mes ${monthLabel(startMonth)} está excluido para vacaciones.`)
            : error("not-enabled-month", `El mes ${monthLabel(startMonth)} no está habilitado para vacaciones.`),
      ),
    )
  }

  // 4. Solapamiento de célula (pre-check de UX — la DB es el árbitro final).
  //    Corre sobre el rango REAL del plan final (corrido o continuado) PERO
  //    con el mismo criterio exclEnd de los pedidos existentes: un bloque
  //    corrido por feriado NO bloquea sus días prestados (salvedad — p.ej.
  //    carnaval 08/02: el bloque 10..16 deja libres 15 y 16 aunque toquen la
  //    semana de otro).
  const overlap = cellRanges.some(
    (range) => range.start <= blockConflictEnd(plan) && range.end >= plan.startDate,
  )
  if (overlap) {
    issues.push(
      blockIssue(
        index,
        input.startDate,
        error("cell-overlap", "Alguien de tu célula ya tiene vacaciones en ese período."),
      ),
    )
  }

  return issues
}

/**
 * Valida una solicitud de vacaciones multi-bloque (nueva o editada). El
 * input es puro: la fecha de hoy se pasa explícitamente para tests
 * deterministas. Cada bloque se valida individualmente y en conjunto; los
 * planes FINALES salen del planificador secuencial (planVacationBlocks):
 * corrección por feriado + continuación consecutiva cuando un ancla lunes
 * cae dentro del rango REAL del bloque anterior.
 */
export function validateVacationRequest(input: {
  blocks: VacationBlockInput[]
  config: VacationConfig
  cellRanges: VacationRange[]
  holidays: ReadonlySet<string>
  today?: string
  /** Bloques ya pedidos (activos, no cancelados) por el member — límite ACUMULADO. */
  usedBlocks?: number
}): VacationValidation {
  const today = input.today ?? todayISO()
  const usedBlocks = input.usedBlocks ?? 0
  const issues: VacationIssue[] = []

  // 0. Cantidad de bloques ACUMULADA: pedidos + ya usados <= maxBlocks (regla
  //    confirmada — maxBlocks es el TOTAL de semanas del member, no por
  //    pedido). SOLO config; seniority no gatea.
  if (input.blocks.length === 0) {
    issues.push(error("too-many-blocks", "Elegí al menos un bloque de 7 días."))
  } else if (input.blocks.length + usedBlocks > input.config.maxBlocks) {
    issues.push(
      error(
        "too-many-blocks",
        usedBlocks > 0
          ? `Ya tenés ${usedBlocks} ${usedBlocks === 1 ? "semana pedida" : "semanas pedidas"}; el máximo para tu configuración es ${input.config.maxBlocks} (cada semana son 7 días).`
          : `El máximo de bloques para tu configuración es ${input.config.maxBlocks} (cada bloque son 7 días).`,
      ),
    )
  }

  // 1. Validación individual de cada bloque. Los planes FINALES (corridos por
  //    feriado o continuados tras el bloque anterior) salen del planificador
  //    secuencial — la misma fuente que el preview del form — y cada bloque se
  //    valida contra su rango REAL.
  const plans = planVacationBlocks(
    input.blocks.map((block) => block.startDate),
    input.holidays,
  )
  input.blocks.forEach((block, index) => {
    issues.push(...validateSingleBlock(index, block, plans[index], today, input.holidays, input.cellRanges))
  })

  // 2. Sin solapamiento entre bloques del MISMO pedido. Vale la misma regla
  //    del corrimiento: cada bloque solo "ocupa" (para el choque) hasta su
  //    blockConflictEnd — el día prestado por feriado se puede compartir con
  //    el bloque siguiente (ej. lun 12/10 feriado → 13..19 + 19..25 = OK).
  for (let i = 0; i < plans.length; i++) {
    for (let j = i + 1; j < plans.length; j++) {
      if (
        plans[i].startDate <= blockConflictEnd(plans[j]) &&
        plans[j].startDate <= blockConflictEnd(plans[i])
      ) {
        issues.push(
          error(
            "block-overlap",
            `Los bloques ${i + 1} y ${j + 1} se superponen: cada bloque tiene que ser una semana distinta.`,
          ),
        )
        break
      }
    }
  }

  return { ok: issues.every((issue) => issue.severity !== "error"), plans, issues }
}

/**
 * Estado derivado del pedido (D3): cancelled → rejected (cualquier columna) →
 * approved (ambas) → pending.
 */
export type VacationDerivedStatus = "cancelled" | "rejected" | "approved" | "pending"

/**
 * Etiqueta en español del estado derivado. `VACATION_STATUS_META` (componente)
 * mantiene el color; acá vive solo el texto, para que las vistas de solo
 * lectura no repitan el mapa ni impriman la clave cruda.
 */
export const VACATION_STATUS_LABEL: Record<VacationDerivedStatus, string> = {
  pending: "En revisión",
  approved: "Aprobadas",
  rejected: "Rechazadas",
  cancelled: "Canceladas",
}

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
 * Regla de 30 días (VR-9, per-bloque): un bloque se puede editar/cancelar si
 * faltan ≥ 30 días corridos a su inicio (cálculo con fechas ART, nunca
 * new Date local).
 */
export function canEditOrCancel(today: string, startDate: string): boolean {
  return daysBetween(today, startDate) >= NOTICE_DAYS
}

export function noticeIssue(today: string, startDate: string): VacationIssue | null {
  if (noticeWaived(today) || canEditOrCancel(today, startDate)) return null
  return {
    code: "notice-too-short",
    message: "Solo podés editar o cancelar con al menos 30 días de anticipación al inicio.",
    severity: "error",
  }
}

/**
 * Regla de 30 días sobre TODOS los bloques de un pedido: la cancelación (y
 * la edición del pedido completo) requiere que TODOS los bloques estén ≥ 30
 * días out. Devuelve el primer bloque que no cumple (mensaje per-bloque).
 * En octubre (noticeWaived) la antelación no se exige.
 */
export function blocksNoticeIssue(today: string, blocks: Array<{ startDate: string; endDate: string }>): VacationIssue | null {
  if (noticeWaived(today)) return null
  for (const block of blocks) {
    if (!canEditOrCancel(today, block.startDate)) {
      return {
        code: "notice-too-short",
        blockIndex: 0,
        message: `El bloque del ${shortDate(block.startDate)} está a menos de 30 días: solo podés editar o cancelar con al menos 30 días de anticipación.`,
        severity: "error",
      }
    }
  }
  return null
}