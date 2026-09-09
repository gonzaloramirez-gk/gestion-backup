/**
 * Pusher-protocol channel auth for the self-hosted Soketi server on the VPS.
 *
 * Soketi speaks the Pusher wire protocol, so private/presence channels are
 * authorized with an HMAC-SHA256 signature computed with the app secret:
 *
 *   private:   auth = KEY:HMAC(`${socket_id}:${channel}`)
 *   presence:  auth = KEY:HMAC(`${socket_id}:${channel}:${stringToSignSuffix}`)
 *              + channel_data JSON ({user_id, user_info}) returned separately.
 *
 * Implemented by hand (node:crypto) instead of adding a server SDK — the
 * protocol is tiny and this keeps the dependency surface flat. Extracted to
 * a pure module so tests can pin the signature.
 */
import { createHmac } from "node:crypto"

export type RealtimeAuthResult =
  | { ok: true; auth: string; channelData?: string }
  | { ok: false; error: string }

export function buildPusherAuth(input: {
  socketId: string
  channel: string
  key: string
  secret: string
  userId: string
  userInfo?: Record<string, unknown>
}): RealtimeAuthResult {
  const { socketId, channel, key, secret, userId, userInfo } = input
  if (!/^\d+\.\d+$/.test(socketId)) return { ok: false, error: "socket_id inválido" }
  if (!/^(private|presence)-[\w=@,.;._-]+$/.test(channel)) {
    return { ok: false, error: "canal no autorizado" }
  }

  let stringToSign = `${socketId}:${channel}`
  let channelData: string | undefined
  if (channel.startsWith("presence-")) {
    channelData = JSON.stringify({
      user_id: userId,
      user_info: userInfo ?? {},
    })
    stringToSign = `${stringToSign}:${channelData}`
  }

  const signature = createHmac("sha256", secret).update(stringToSign).digest("hex")
  return { ok: true, auth: `${key}:${signature}`, channelData }
}
