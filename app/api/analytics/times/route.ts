import { formatSecondsOfDayHm, type InitiativeTimeTotals } from "@/lib/domain/initiative-times"
import {
  analyticsError,
  authorizeAnalyticsApi,
  optionalCelulaParam,
  resolveAnalyticsRange,
} from "@/lib/services/analytics-api"
import {
  getInitiativeTimes,
  getUserTimes,
  type InitiativeTimesDayPoint,
  type InitiativeTimesSource,
} from "@/lib/services/initiative-times"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * GET /api/analytics/times — tiempos de actividad de SOLO LECTURA, espejo de
 * /analytics: por iniciativa (filas por usuario) o por usuario (filas por
 * iniciativa), con Inicio/Fin/Días/Bruto/Bache/Exceso/Justificado/Neto +
 * totales y serie diaria. Mismo motor y misma fuente de la verdad que la
 * página (`initiative-times`), sin doble conteo (uniones efectivas del
 * agregado 106).
 *
 * Auth: token de API de la casa (mismo sistema que /api/feedback) —
 * `Authorization: Bearer <token>` o `x-api-token`. Rate limit por IP + token.
 * Contrato completo, ejemplos y códigos de error: docs/api-analytics.md.
 */
export async function GET(request: Request): Promise<Response> {
  try {
    // El auth va DENTRO del try: una falla de BD en el lookup del token cae
    // en el envelope 500 (con no-store), no en el error crudo del framework.
    const auth = await authorizeAnalyticsApi(request)
    if (!auth.ok) return auth.response

    const params = new URL(request.url).searchParams
    const rangeResult = resolveAnalyticsRange(params)
    if (!rangeResult.ok) return rangeResult.response
    const { range } = rangeResult

    const celulaResult = optionalCelulaParam(params)
    if (!celulaResult.ok) return celulaResult.response
    const { celula } = celulaResult

    const schema = params.get("schema")?.trim() || null
    const task = params.get("task")?.trim() || null
    const usuario = params.get("usuario")?.trim() || null

    const focoParam = params.get("foco")?.trim().toLowerCase() || null
    if (focoParam && focoParam !== "iniciativa" && focoParam !== "usuario") {
      return analyticsError(400, "Parámetro `foco` inválido: usá `iniciativa` o `usuario`.")
    }
    // Inferencia de DX: si viene `usuario` sin ancla de iniciativa, el foco es
    // usuario aunque no lo expliciten (foco explícito siempre gana).
    const foco = focoParam ?? (usuario && !schema && !task ? "usuario" : "iniciativa")

    if (foco === "usuario") {
      if (!usuario) {
        return analyticsError(400, "Falta `usuario` (memberId) para el foco por usuario.")
      }
      // Estricto: los params que no aplican al foco elegido NUNCA se ignoran
      // en silencio con 200 — un caller con filtros mezclados recibiría un
      // SUPERSET de lo que pidió.
      if (schema || task) {
        return analyticsError(400, "`schema`/`task` no aplican al foco por usuario: quitá el foco o el ancla.")
      }
      if (celula) {
        return analyticsError(400, "`celula` no aplica al foco por usuario.")
      }
      const times = await getUserTimes({ memberId: usuario, range })
      if (!times) {
        return analyticsError(404, "Usuario no encontrado.")
      }
      return Response.json(
        {
          ok: true,
          foco: "usuario",
          usuario: { memberId: times.memberId, nombre: times.displayName, celula: times.celula },
          rango: times.range,
          totales: {
            ...totalsJson(times.totals, false),
            brutoSumaSegundos: times.brutoSumSeconds,
            solapadoSegundos: times.overlapSeconds,
          },
          filas: times.rows.map((row) => ({
            iniciativa: row.name,
            iniciativaId: row.initiativeId,
            fuente: fuenteLabel(row.source),
            inicio: hm(row.startSeconds),
            fin: hm(row.endSeconds),
            dias: row.days,
            brutoSegundos: row.brutoSeconds,
            solapadoSegundos: row.solapadoSeconds,
            bacheSegundos: row.bacheSeconds,
            excesoSegundos: row.excesoSeconds,
            excesoPorPeriodo: excesoPorPeriodo(row.excesoByPeriod),
            justificadoSegundos: row.justSeconds,
            pendienteSegundos: row.pendienteSeconds,
            netoSegundos: row.netoSeconds,
          })),
          serie: serieJson(times.series, false),
        },
        { headers: { "Cache-Control": "no-store" } },
      )
    }

    if (usuario) {
      return analyticsError(400, "`usuario` solo va con el foco por usuario (`foco=usuario`).")
    }
    if (schema && task) {
      return analyticsError(400, "Elegí `schema` (plataforma) o `task` (planilla), no ambos.")
    }
    if (!schema && !task) {
      return analyticsError(400, "Falta `schema` (plataforma) o `task` (planilla).")
    }

    const times = await getInitiativeTimes({
      source: schema ? "supabase" : "sheet",
      schemaId: schema,
      taskId: task,
      celula,
      range,
    })
    if (!times) {
      // Defensivo: la rama no se alcanza con ancla válida (null = falta ancla).
      return analyticsError(400, "Parámetros insuficientes para resolver la iniciativa.")
    }

    return Response.json(
      {
        ok: true,
        foco: "iniciativa",
        fuente: fuenteLabel(times.source),
        iniciativa: times.initiativeId,
        rango: times.range,
        celula,
        totales: totalsJson(times.totals),
        filas: times.users.map((row) => ({
          usuario: row.displayName,
          usuarioKey: row.userKey,
          celula: row.celula,
          memberId: row.memberId || null,
          personId: row.personId,
          inicio: hm(row.startSeconds),
          fin: hm(row.endSeconds),
          dias: row.days,
          brutoSegundos: row.brutoSeconds,
          pausasSegundos: row.pausasSeconds,
          bacheSegundos: row.bacheSeconds,
          excesoSegundos: row.excesoSeconds,
          excesoPorPeriodo: excesoPorPeriodo(row.excesoByPeriod),
          justificadoSegundos: row.justSeconds,
          pendienteSegundos: row.pendienteSeconds,
          netoSegundos: row.netoSeconds,
        })),
        serie: serieJson(times.series),
      },
      { headers: { "Cache-Control": "no-store" } },
    )
  } catch (error) {
    // Detalle solo al server log — jamás el token ni un stack al caller.
    console.error("[analytics-api] /times falló:", error instanceof Error ? error.message : String(error))
    return analyticsError(500, "Error interno.")
  }
}

/** "plataforma" | "planilla" — el vocabulario de la página, no el del dominio. */
function fuenteLabel(source: InitiativeTimesSource): "plataforma" | "planilla" {
  return source === "supabase" ? "plataforma" : "planilla"
}

/** Segundos del día → "HH:MM" ART; null se mantiene null (sin "—" en JSON). */
function hm(seconds: number | null): string | null {
  return seconds === null ? null : formatSecondsOfDayHm(seconds)
}

/** Exceso por período en llaves estables (siempre ambas, 0 por defecto). */
function excesoPorPeriodo(
  breakdown: Array<{ period: "morning" | "afternoon"; seconds: number }>,
): { manana: number; tarde: number } {
  const out = { manana: 0, tarde: 0 }
  for (const entry of breakdown) {
    if (entry.period === "morning") out.manana += entry.seconds
    else out.tarde += entry.seconds
  }
  return out
}

function totalsJson(
  totals: InitiativeTimeTotals,
  includePausas = true,
): {
  brutoSegundos: number
  pausasSegundos?: number
  bacheSegundos: number
  excesoSegundos: number
  justificadoSegundos: number
  pendienteSegundos: number
  netoSegundos: number
} {
  return {
    brutoSegundos: totals.brutoSeconds,
    ...(includePausas ? { pausasSegundos: totals.pausasSeconds } : null),
    bacheSegundos: totals.bacheSeconds,
    excesoSegundos: totals.excesoSeconds,
    justificadoSegundos: totals.justSeconds,
    pendienteSegundos: totals.pendienteSeconds,
    netoSegundos: totals.netoSeconds,
  }
}

function serieJson(
  series: InitiativeTimesDayPoint[],
  includePausas = true,
): Array<{
  fecha: string
  brutoSegundos: number
  pausasSegundos?: number
  bacheSegundos: number
  justificadoSegundos: number
  pendienteSegundos: number
  netoSegundos: number
}> {
  return series.map((point) => ({
    fecha: point.date,
    brutoSegundos: point.brutoSeconds,
    ...(includePausas ? { pausasSegundos: point.pausasSeconds } : null),
    bacheSegundos: point.bacheSeconds,
    justificadoSegundos: point.justSeconds,
    pendienteSegundos: point.pendienteSeconds,
    netoSegundos: point.netoSeconds,
  }))
}
