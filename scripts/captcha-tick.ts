/**
 * Tick manual de captcha (forzar desde la VPS sin esperar los 10 min).
 *
 * Uso en el contenedor del worker (ya tiene TURSO_* y el resto del env):
 *   npx tsx scripts/captcha-tick.ts
 *
 * Lee los cookies del día guardados en /profile, trae el JSON y hace upsert
 * solo de ids nuevos. Imprime el resultado y sale.
 */
import { getDb } from "../lib/db/connection";
import { runCaptchaTick } from "../lib/services/captcha-sync";

async function main(): Promise<void> {
  if (!process.env.TURSO_DATABASE_URL) {
    console.error("[captcha-tick] Falta TURSO_DATABASE_URL en el entorno.");
    process.exit(1);
  }
  await getDb();
  const result = await runCaptchaTick();
  console.log("[captcha-tick]", JSON.stringify(result));
  process.exit(0);
}

main().catch((error) => {
  console.error("[captcha-tick] fatal:", error instanceof Error ? error.message : error);
  process.exit(1);
});
