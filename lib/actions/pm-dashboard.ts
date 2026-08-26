"use server"

/**
 * Backing de la zona roja: detalle de baches por persona e iniciativa.
 *
 * La lógica vive en `pm-dashboard-core.ts` (testeable sin contexto de Next);
 * acá solo está el wrapper "use server". Carga on-demand: el modal consulta
 * al abrirse, nunca en el render del dashboard.
 */
import { getBacheWindowsCore, type BacheWindowsResult } from "./pm-dashboard-core"

export type { BacheWindow } from "./pm-dashboard-core"

export async function getBacheWindowsAction(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
): Promise<BacheWindowsResult> {
  return getBacheWindowsCore(taskId, memberId, desde, hasta)
}
