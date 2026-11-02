/**
 * Motor puro del contrato de TIEMPOS EXCLUSIVOS (IRM Matcheador) — la
 * matemática testeable detrás de `GET /api/analytics/daily` (ver
 * `odd/tasks/tiempos-exclusivos.md` y `docs/api-analytics-daily.md`).
 *
 * Reglas (contrato S2/S3/S4/S9):
 * - Intervalos SEMIABIERTOS `[inicio, fin)` en segundos del día ART: dos
 *   tramos que se tocan en un extremo no se solapan.
 * - Solapes DENTRO de una iniciativa: unión (un segundo cuenta una vez).
 * - Solapes ENTRE iniciativas: sin evidencia para elegir una → segundos
 *   AMBIGUOS → `sinAtribuirSeconds` (no se dividen ni se asignan; contrato
 *   "No dividir por partes iguales, asignar a la primera/última arbitrariamente").
 * - Los HUECOS no son "sin atribuir": ninguna iniciativa los reclamó.
 * - `pendienteAplicado = min(pendienteCalculado, atribuido)` y
 *   `neto = atribuido − aplicado` (contrato S4); el exceso queda como
 *   diagnóstico (`excesoNoAplicadoSeconds`).
 *
 * Puro y sin BD: el servicio arma la entrada desde los agregados persistidos
 * y este módulo queda 100% testeable con datos ficticios.
 */

/** Tramo del día en segundos ART (0..86399), semiabierto `[start, end)`. */
export type DaySegment = { start: number; end: number }

export type InitiativeDaySegments = {
  /** `plataforma:<schema_id>` o `planilla:<taskId>` (formato del contrato). */
  initiativeId: string
  /** Tramos del día (se normalizan y fusionan defensivamente acá). */
  segments: ReadonlyArray<DaySegment>
}

export type ExclusiveAttribution = {
  /** Segundos atribuidos EN EXCLUSIVA por iniciativa. */
  attributedByInitiative: Map<string, number>
  /** Segundos reclamados por ≥2 iniciativas del mismo usuario/día (ambiguos). */
  sinAtribuirSeconds: number
  /** Unión total de la línea de tiempo: Σ atribuido + ambiguos. */
  unionSeconds: number
}

/** Versiones del contrato (metadatos de la respuesta diaria). */
export const EXCLUSIVE_VERSION_CONTRATO = "1"
export const EXCLUSIVE_VERSION_CALCULO = "tiempos-exclusivos-v1"
export const EXCLUSIVE_ZONA_HORARIA = "America/Argentina/Buenos_Aires"

/** Motivos de calidad (contrato S7). */
export const MOTIVO_IDENTIDAD_SIN_RESOLVER = "identidad_sin_resolver"
export const MOTIVO_SOLAPE_ENTRE_INICIATIVAS = "solape_entre_iniciativas"

export type ExclusiveEstadoCalidad = "confirmado" | "inconsistente"

/** Inconsistente ⇔ hay motivos de resolución; sin motivos es confirmado. */
export function exclusiveQualityState(motivos: ReadonlyArray<string>): ExclusiveEstadoCalidad {
  return motivos.length > 0 ? "inconsistente" : "confirmado"
}

/** Normaliza (filtra vacíos/invertidos) y fusiona tramos; orden ascendente. */
export function mergeDaySegments(segments: ReadonlyArray<DaySegment>): DaySegment[] {
  const ordered = segments
    .map((segment) => ({
      start: Math.max(0, Math.trunc(segment.start)),
      end: Math.max(0, Math.trunc(segment.end)),
    }))
    .filter((segment) => segment.end > segment.start)
    .sort((a, b) => a.start - b.start)
  if (ordered.length === 0) return []
  const merged: DaySegment[] = [{ ...ordered[0] }]
  for (let i = 1; i < ordered.length; i += 1) {
    const last = merged[merged.length - 1]
    const item = ordered[i]
    if (item.start > last.end) merged.push({ ...item })
    else if (item.end > last.end) last.end = item.end
  }
  return merged
}

/**
 * Atribución exclusiva del día de UN usuario sobre TODAS sus iniciativas
 * (la línea de tiempo completa; los filtros del API recortan la salida, nunca
 * la competencia entre iniciativas — un solape ambiguo no puede "desaparecer"
 * porque un filtro esconda a la otra iniciativa).
 *
 * Barrido por eventos sobre los tramos ya fusionados por iniciativa
 * (semiabierto: los tramos que se tocan no se solapan).
 */
export function attributeExclusiveSegments(
  initiatives: ReadonlyArray<InitiativeDaySegments>,
): ExclusiveAttribution {
  type Edge = { at: number; delta: 1 | -1; initiativeId: string }
  const edges: Edge[] = []
  const attributedByInitiative = new Map<string, number>()

  for (const initiative of initiatives) {
    const merged = mergeDaySegments(initiative.segments)
    if (merged.length > 0 && !attributedByInitiative.has(initiative.initiativeId)) {
      attributedByInitiative.set(initiative.initiativeId, 0)
    }
    for (const segment of merged) {
      edges.push({ at: segment.start, delta: 1, initiativeId: initiative.initiativeId })
      edges.push({ at: segment.end, delta: -1, initiativeId: initiative.initiativeId })
    }
  }

  edges.sort((a, b) => a.at - b.at)

  const active = new Set<string>()
  let sinAtribuirSeconds = 0
  let unionSeconds = 0
  let previous: number | null = null
  let cursor = 0
  while (cursor < edges.length) {
    const position = edges[cursor].at
    if (previous !== null && position > previous) {
      const span = position - previous
      if (active.size === 1) {
        const only = active.values().next().value as string
        attributedByInitiative.set(only, (attributedByInitiative.get(only) ?? 0) + span)
        unionSeconds += span
      } else if (active.size > 1) {
        sinAtribuirSeconds += span
        unionSeconds += span
      }
    }
    while (cursor < edges.length && edges[cursor].at === position) {
      const edge = edges[cursor]
      if (edge.delta === 1) active.add(edge.initiativeId)
      else active.delete(edge.initiativeId)
      cursor += 1
    }
    previous = position
  }

  return { attributedByInitiative, sinAtribuirSeconds, unionSeconds }
}

/** Períodos canónicos del exceso (buckets 082). */
export type ExclusivePeriod = "morning" | "afternoon"

/**
 * Neteo canónico del exceso por (iniciativa, usuario, día): misma regla del
 * overview de baches — por bucket, `pendiente = max(0, exceso − min(exceso,
 * justificado de exceso del período))`. El justificado NO se consume entre
 * buckets (misma semántica vigente).
 */
export function computeExcessRow(input: {
  buckets: ReadonlyArray<{ period: ExclusivePeriod; excessSeconds: number }>
  justExcessByPeriod: ReadonlyMap<ExclusivePeriod, number>
}): { excesoBrutoSeconds: number; pendienteExcesoSeconds: number } {
  let excesoBrutoSeconds = 0
  let pendienteExcesoSeconds = 0
  for (const bucket of input.buckets) {
    const excess = Math.max(0, bucket.excessSeconds)
    if (excess <= 0) continue
    const justExcess = Math.max(0, input.justExcessByPeriod.get(bucket.period) ?? 0)
    excesoBrutoSeconds += excess
    pendienteExcesoSeconds += Math.max(0, excess - Math.min(excess, justExcess))
  }
  return { excesoBrutoSeconds, pendienteExcesoSeconds }
}

export type ExclusiveDiscounts = {
  /** Bache pendiente + exceso pendiente, por usuario/día/iniciativa. */
  pendienteCalculadoSeconds: number
  /** Deducción realmente aplicada, limitada al tiempo atribuido. */
  pendienteAplicadoSeconds: number
  /** Diagnóstico: pendiente que no entra por el tope (contrato S4). */
  excesoNoAplicadoSeconds: number
  netoSegundos: number
}

/**
 * Descuentos de UNA fila (usuario/día/iniciativa): pendiente canónico
 * (bache − justificado de ventanas, clamp ≥ 0, + exceso pendiente), aplicado
 * con tope en el tiempo atribuido, y neto = atribuido − aplicado.
 */
export function computeExclusiveDiscounts(input: {
  attributedSeconds: number
  bacheSeconds: number
  justWindowSeconds: number
  pendienteExcesoSeconds: number
}): ExclusiveDiscounts {
  const atribuido = Math.max(0, input.attributedSeconds)
  const pendienteBache = Math.max(
    0,
    Math.max(0, input.bacheSeconds) - Math.max(0, input.justWindowSeconds),
  )
  const pendienteCalculadoSeconds = pendienteBache + Math.max(0, input.pendienteExcesoSeconds)
  const pendienteAplicadoSeconds = Math.min(pendienteCalculadoSeconds, atribuido)
  return {
    pendienteCalculadoSeconds,
    pendienteAplicadoSeconds,
    excesoNoAplicadoSeconds: pendienteCalculadoSeconds - pendienteAplicadoSeconds,
    netoSegundos: atribuido - pendienteAplicadoSeconds,
  }
}

export type ExclusiveUserDaySummary = {
  tiempoAtribuidoSegundos: number
  tiempoSinAtribuirSegundos: number
  pendienteCalculadoSegundos: number
  pendienteAplicadoSegundos: number
  netoSegundos: number
  estadoCalidad: ExclusiveEstadoCalidad
  motivosCalidad: string[]
}

/**
 * Resumen usuario/día (contrato S3/S9): totales = Σ filas del mismo alcance;
 * `sin atribuir` se informa por separado (solapes entre iniciativas);
 * identidad sin resolver agrega su motivo.
 */
export function summarizeExclusiveUserDay(input: {
  rows: ReadonlyArray<{
    atribuidoSeconds: number
    pendienteCalculadoSeconds: number
    pendienteAplicadoSeconds: number
    netoSegundos: number
  }>
  sinAtribuirSeconds: number
  identidadSinResolver: boolean
}): ExclusiveUserDaySummary {
  let tiempoAtribuidoSegundos = 0
  let pendienteCalculadoSegundos = 0
  let pendienteAplicadoSegundos = 0
  let netoSegundos = 0
  for (const row of input.rows) {
    tiempoAtribuidoSegundos += Math.max(0, row.atribuidoSeconds)
    pendienteCalculadoSegundos += Math.max(0, row.pendienteCalculadoSeconds)
    pendienteAplicadoSegundos += Math.max(0, row.pendienteAplicadoSeconds)
    netoSegundos += Math.max(0, row.netoSegundos)
  }
  const motivosCalidad: string[] = []
  if (input.sinAtribuirSeconds > 0) motivosCalidad.push(MOTIVO_SOLAPE_ENTRE_INICIATIVAS)
  if (input.identidadSinResolver) motivosCalidad.push(MOTIVO_IDENTIDAD_SIN_RESOLVER)
  return {
    tiempoAtribuidoSegundos,
    tiempoSinAtribuirSegundos: Math.max(0, input.sinAtribuirSeconds),
    pendienteCalculadoSegundos,
    pendienteAplicadoSegundos,
    netoSegundos,
    estadoCalidad: exclusiveQualityState(motivosCalidad),
    motivosCalidad,
  }
}
