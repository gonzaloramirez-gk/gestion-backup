import { NextResponse } from "next/server"

import { getCurrentUserId } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users-switch"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * GET /api/guardias/realtime-config — configuración de Soketi para el
 * browser, RESUELTA EN RUNTIME (sin envs horneadas en el build): así
 * Dokploy cambia host/key sin re-buildear la imagen. Solo supervisor/PM.
 *
 * Server envs: GUARDEN_REALTIME_KEY, GUARDEN_REALTIME_HOST,
 * GUARDEN_REALTIME_PORT, GUARDEN_REALTIME_SECURE.
 */
export async function GET(): Promise<Response> {
  const userId = await getCurrentUserId()
  const user = userId ? await getUserById(userId) : null
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) {
    return NextResponse.json({ enabled: false }, { status: 403 })
  }

  const key = process.env.GUARDEN_REALTIME_KEY
  const host = process.env.GUARDEN_REALTIME_HOST
  if (!key || !host) {
    return NextResponse.json({ enabled: false })
  }

  return NextResponse.json({
    enabled: true,
    key,
    host,
    port: Number(process.env.GUARDEN_REALTIME_PORT ?? "443"),
    secure: process.env.GUARDEN_REALTIME_SECURE !== "0",
  })
}
