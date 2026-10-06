/**
 * Genera un token de API para un supervisor (endpoint POST /api/feedback).
 *
 *   node --import tsx scripts/create-api-token.ts <username> [label]
 *
 * El token en claro se imprime UNA sola vez: el server solo persiste su
 * sha256. Guardalo en el gestor de secretos del supervisor; no se puede
 * recuperar después.
 */
import { getDb } from "../lib/db/connection"
import { createApiTokenForUsername } from "../lib/services/api-tokens"

async function main(): Promise<void> {
  const [username, label] = process.argv.slice(2)
  if (!username) {
    console.error("Uso: node --import tsx scripts/create-api-token.ts <username> [label]")
    process.exit(1)
  }

  await getDb()

  const { token, userId, label: savedLabel } = await createApiTokenForUsername(username, label)
  console.log(
    `[create-api-token] Token creado para "${username}" (user_id=${userId}${savedLabel ? `, label=${savedLabel}` : ""}).`,
  )
  console.log("")
  console.log(token)
  console.log("")
  console.log("[create-api-token] Guardalo AHORA: no se vuelve a mostrar ni se guarda en claro.")
}

main().catch((error) => {
  console.error(`[create-api-token] ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
