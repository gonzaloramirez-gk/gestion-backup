import { NextResponse, type NextRequest } from "next/server"

import { getCurrentUserId } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users-switch"
import { buildPusherAuth } from "@/lib/realtime/pusher-auth"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * POST /api/guardias/realtime-auth — channel authorization endpoint for the
 * self-hosted Soketi server (Pusher protocol). pusher-js posts here with
 * socket_id + channel_name; we sign only for authenticated supervisor/PM
 * sessions and only for private/presence guardias channels.
 *
 * Env (server-only): GUARDEN_REALTIME_KEY + GUARDEN_REALTIME_SECRET.
 * Missing envs → 503: the board degrades to polling, never crashes.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const key = process.env.GUARDEN_REALTIME_KEY
  const secret = process.env.GUARDEN_REALTIME_SECRET
  if (!key || !secret) {
    return NextResponse.json({ error: "realtime no configurado" }, { status: 503 })
  }

  const userId = await getCurrentUserId()
  const user = userId ? await getUserById(userId) : null
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) {
    return NextResponse.json({ error: "No autorizado" }, { status: 403 })
  }

  let socketId = ""
  let channel = ""
  try {
    const form = await request.formData()
    socketId = String(form.get("socket_id") ?? "")
    channel = String(form.get("channel_name") ?? "")
  } catch {
    return NextResponse.json({ error: "payload inválido" }, { status: 400 })
  }

  // Solo canales de guardias — nada más de la app puede firmarse acá.
  // Compat una versión: se acepta el canal viejo `guaridas` para no romper
  // tabs vivos durante el deploy (luego se angosta solo a `guardias`).
  if (
    !/^presence-guardias-[\w-]+$/.test(channel) &&
    !/^private-guardias-[\w-]+$/.test(channel) &&
    !/^presence-guaridas-[\w-]+$/.test(channel) &&
    !/^private-guaridas-[\w-]+$/.test(channel)
  ) {
    return NextResponse.json({ error: "canal no autorizado" }, { status: 403 })
  }

  const result = buildPusherAuth({
    socketId,
    channel,
    key,
    secret,
    userId: user.id,
    userInfo: { name: user.username, role: user.role },
  })
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 })
  }

  const payload: { auth: string; channel_data?: string } = { auth: result.auth }
  if (result.channelData) payload.channel_data = result.channelData
  return NextResponse.json(payload)
}
