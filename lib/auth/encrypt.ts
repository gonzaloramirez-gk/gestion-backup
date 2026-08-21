/**
 * Cifrado en reposo para el refresh token de Google Calendar (Fase 1
 * google-calendar-meetings). AES-256-GCM con una clave derivada (SHA-256) de
 * `MEETINGS_ENC_KEY` — buena práctica de Google: los tokens de refresh son
 * credenciales y nunca deben guardarse en claro.
 *
 * Formato del payload: `ivBase64.tagBase64.ciphertextBase64` — el IV y el tag
 * GCM viajan junto al texto cifrado (no requieren almacenamiento aparte).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"

/** Clave AES-256 (32 bytes) derivada de MEETINGS_ENC_KEY. */
function getKey(): Buffer {
  const secret = process.env.MEETINGS_ENC_KEY
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("MEETINGS_ENC_KEY must be set in production to store Google Calendar tokens.")
    }
    // Fallback solo de desarrollo — nunca usar en producción.
    return createHash("sha256").update("tracker-dev-meetings-key").digest()
  }
  return createHash("sha256").update(secret).digest()
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv)
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return [iv.toString("base64"), tag.toString("base64"), encrypted.toString("base64")].join(".")
}

export function decryptSecret(payload: string): string {
  const [ivB64, tagB64, dataB64] = payload.split(".")
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("Malformed encrypted payload.")
  const decipher = createDecipheriv("aes-256-gcm", getKey(), Buffer.from(ivB64, "base64"))
  decipher.setAuthTag(Buffer.from(tagB64, "base64"))
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8")
}
