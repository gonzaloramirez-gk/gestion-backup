/**
 * Drain del outbox de cargas manuales → hoja `Events`.
 *
 * Corre en el seeder del worker con TIMER PROPIO y SIN ventana laboral, igual
 * que el drain de ingesta. La razón es concreta: la carga se hace al
 * terminar el día (~18:00 ART), que es exactamente cuando `isWorkTime` se
 * cierra. Colgarlo del tick de 5 minutos dejaría la carga pendiente hasta las
 * 09:00 del día siguiente, en silencio.
 *
 * Best-effort: un fallo de Google se marca en la fila y se reintenta; el
 * drain NUNCA lanza.
 */
import { getPersonById } from "@/lib/db/repos/people"
import {
  claimNextPendingSync,
  countPendingSyncs,
  markLoadSyncError,
  markLoadSynced,
  reclaimStaleSyncs,
} from "@/lib/db/repos/manual-loads"
import {
  sheetConfig,
  pushLoadToSheet,
  type SheetConfig,
  type SheetsTransport,
} from "@/lib/services/manual-loads-sheet"

/** Filas por tick: acotado para no bloquear el seeder si Google va lento. */
export const MANUAL_LOADS_DRAIN_BATCH = 10

export type ManualLoadsDrainSummary = {
  claimed: number
  sent: number
  failed: number
  pendingAfter: number
  error?: string
}

export type DrainManualLoadsOptions = {
  transport?: SheetsTransport
  /** Inyectable para tests; si no viene, sale del env del worker. */
  config?: SheetConfig
  batch?: number
}

/**
 * Vacía la cola de pendientes. Si la configuración falta (deploy sin env), NO
 * reclama ninguna fila: devuelve el error y deja los pendientes intactos en
 * vez de quemarles los reintentos.
 */
export async function drainManualLoadsSync(
  options: DrainManualLoadsOptions = {},
): Promise<ManualLoadsDrainSummary> {
  const summary: ManualLoadsDrainSummary = { claimed: 0, sent: 0, failed: 0, pendingAfter: 0 }

  let config: SheetConfig
  try {
    config = options.config ?? sheetConfig()
  } catch (error) {
    summary.error = error instanceof Error ? error.message : String(error)
    // No reclamamos nada: informamos la cola real, sin quemar reintentos.
    summary.pendingAfter = await countPendingSyncs()
    return summary
  }

  await reclaimStaleSyncs()

  const batch = options.batch ?? MANUAL_LOADS_DRAIN_BATCH
  const attempted: string[] = []
  for (let index = 0; index < batch; index += 1) {
    const load = await claimNextPendingSync(attempted)
    if (!load) break
    attempted.push(load.id)
    summary.claimed += 1

    try {
      const person = await getPersonById(load.personId)
      const email = person?.googleEmail?.trim() ?? ""
      if (!email) {
        throw new Error("La persona no tiene email de Google vinculado.")
      }
      const sheetRow = await pushLoadToSheet(load, email, options.transport, config)
      await markLoadSynced(load.id, sheetRow)
      summary.sent += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(
        `[manual-loads] push ${load.id.slice(0, 8)} (${load.bu}/${load.track}/${load.activity}) falló: ${message}`,
      )
      // Si el mark falla, la fila queda en `syncing` y el próximo reclaim la
      // devuelve a pending: la reubicación por UUID evita el duplicado.
      await markLoadSyncError(load.id, message).catch(() => undefined)
      summary.failed += 1
    }
  }

  summary.pendingAfter = await countPendingSyncs()
  if (summary.claimed > 0) {
    console.log(
      `[manual-loads] drain: ${summary.sent} enviadas, ${summary.failed} con error, ${summary.pendingAfter} pendientes`,
    )
  }
  return summary
}
