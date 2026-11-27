"use server"

/**
 * Backing de la zona roja: detalle de baches por persona e iniciativa.
 *
 * La lógica vive en `pm-dashboard-core.ts` (testeable sin contexto de Next);
 * acá solo está el wrapper "use server". Carga on-demand: el modal consulta
 * al abrirse, nunca en el render del dashboard. El wrapper resuelve el
 * viewer desde la sesión para los flags canJustify/canVoid (PM = lectura).
 * Sheets ancla por memberId; Supabase por personId ("supabase:<schemaId>").
 */
import { getCurrentUserId } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users-switch"
import { getBacheWindowsCore, type BacheViewer, type BacheWindowsResult } from "./pm-dashboard-core"

export type {
  BacheWindow,
  JustifiedBacheWindow,
  BacheViewer,
  BacheMeetingWindow,
  BacheSwitchWindow,
  BacheExcessWindow,
  BacheExcessJustification,
  BacheAuditGapPiece,
  OrphanBacheJustification,
} from "./pm-dashboard-core"

export async function getBacheWindowsAction(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
  personId?: string | null,
): Promise<BacheWindowsResult> {
  let viewer: BacheViewer = null
  try {
    const userId = await getCurrentUserId()
    if (userId) {
      const user = await getUserById(userId)
      if (user) viewer = { userId, role: user.role }
    }
  } catch {
    viewer = null
  }
  return getBacheWindowsCore(taskId, memberId, desde, hasta, viewer, personId ?? null)
}
