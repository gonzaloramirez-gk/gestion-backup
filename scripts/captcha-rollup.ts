/**
 * Roll-up manual de captcha (dev/producción).
 *
 * Uso:
 *   npx tsx scripts/captcha-rollup.ts                 # últimos 21 días hasta hoy
 *   npx tsx scripts/captcha-rollup.ts --from=2026-11-16 --to=2026-11-20
 *   npx tsx scripts/captcha-rollup.ts --prune         # además purga el crudo
 *
 * Contra producción hay que exportar `DB_DRIVER=supabase` y la URL de la base
 * (la misma que usa la app). El script imprime el driver activo para que no
 * haya dudas de dónde escribió.
 *
 * Es idempotente: correrlo dos veces deja exactamente las mismas filas.
 */
import { addDays, toArgDate } from "../lib/domain/date";
import { getDbDriver } from "../lib/db/driver";
import {
  CAPTCHA_RAW_RETENTION_DAYS,
  pruneCaptchaRaw,
  rollupCaptchaDays,
} from "../lib/services/captcha-rollup";

function flag(name: string): string | null {
  const prefix = `--${name}=`;
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

/** Fallback posicional: `npm run captcha:rollup 2026-10-07 2026-11-15`
 * (npm en Windows se come los `--flag=...`, los posicionales sí pasan). */
function positional(index: number): string | null {
  const arg = process.argv[2 + index];
  return arg && /^\d{4}-\d{2}-\d{2}$/.test(arg) ? arg : null;
}

async function main(): Promise<void> {
  const today = toArgDate(new Date().toISOString());
  const from = flag("from") ?? positional(0);
  const to = flag("to") ?? positional(1) ?? today;
  const shouldPrune = process.argv.includes("--prune");

  console.log(`[captcha-rollup] driver=${getDbDriver()} rango=${from ?? "(21 días)"}..${to}`);

  const result = await rollupCaptchaDays(to, from ? { from } : undefined);
  console.log(
    `[captcha-rollup] ${result.days} días, ${result.rows} filas (${result.from}..${result.to})`,
  );

  if (shouldPrune) {
    const pruned = await pruneCaptchaRaw();
    console.log(
      `[captcha-rollup] purge < ${pruned.cutoff} (retención ${CAPTCHA_RAW_RETENTION_DAYS}d): ${pruned.deleted} filas`,
    );
  } else {
    console.log(
      `[captcha-rollup] purge omitido. Corte teórico: ${addDays(to, -CAPTCHA_RAW_RETENTION_DAYS)} (usar --prune)`,
    );
  }
}

main().catch((error) => {
  console.error("[captcha-rollup] fatal:", error instanceof Error ? error.message : error);
  process.exit(1);
});
