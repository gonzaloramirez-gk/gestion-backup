/**
 * Limpieza de people huérfanas tras la fusión de members duplicados.
 *
 * La fusión borró members duplicados pero dejó sus filas people con
 * refs=0 — y algunas retienen el google_email del OAuth (ej: juan.moncho
 * tiene juan.real@grupokelsoft.com, la viva juan.real.moncho no tiene
 * nada). Eso hace que asignar el email a la persona viva choque con el
 * UNIQUE people.google_email.
 *
 * Regla: por cada par (huérfana refs=0 → viva refs=1) del mismo grupo:
 *   1. si la huérfana tiene google_email y la viva no → migrarlo
 *   2. borrar la huérfana
 *
 * Uso: npx tsx scripts/cleanup-orphan-people.ts [--apply]
 */
import { getDb } from "../lib/db/connection"

/** Pares: huérfana (id people) → viva (id people) — verificados en prod. */
const PAIRS: Array<[string, string]> = [
  ["juan.moncho", "juan.real.moncho"],
  ["santiago.salians", "santiago.salinas"],
  ["tomas.mutis", "tomas.muttis"],
  ["aldana.acuna", "aldana.belen.acuna"],
  ["guillermo.salcedo", "guillermo.damian.salcedo"],
  ["juan.cruz.revay", "juan.revay"],
]

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply")
  const db = await getDb()

  for (const [orphanId, liveId] of PAIRS) {
    const orphan = await db.execute("SELECT id, google_email FROM people WHERE id = ?", [orphanId])
    const live = await db.execute("SELECT id, google_email FROM people WHERE id = ?", [liveId])
    if (orphan.rows.length === 0) {
      console.log(`SKIP ${orphanId}: no existe`)
      continue
    }
    if (live.rows.length === 0) {
      console.log(`SKIP ${orphanId}→${liveId}: la viva no existe`)
      continue
    }
    const o = orphan.rows[0] as unknown as { id: string; google_email: string | null }
    const l = live.rows[0] as unknown as { id: string; google_email: string | null }
    const orphanRefs = await db.execute("SELECT COUNT(*) n FROM members WHERE person_id = ?", [orphanId])
    const n = Number((orphanRefs.rows[0] as unknown as { n: number }).n)
    if (n !== 0) {
      console.log(`SKIP ${orphanId}: todavía tiene ${n} members — no es huérfana`)
      continue
    }

    console.log(`[${orphanId}→${liveId}] huérfana email=${o.google_email ?? "—"} | viva email=${l.google_email ?? "—"}`)
    if (o.google_email && !l.google_email) {
      console.log(`  → migrar email ${o.google_email} a la viva`)
      if (apply) {
        // Orden crítico: liberar el UNIQUE primero (huérfana → NULL),
        // después setear el email en la viva, después borrar la huérfana.
        await db.execute("UPDATE people SET google_email = NULL WHERE id = ?", [orphanId])
        await db.execute("UPDATE people SET google_email = ? WHERE id = ?", [o.google_email, liveId])
        await db.execute("DELETE FROM people WHERE id = ?", [orphanId])
        console.log(`  ✓ email migrado y huérfana eliminada`)
        continue
      }
    } else if (o.google_email && l.google_email) {
      console.log(`  ⚠️ AMBAS tienen email (${o.google_email} vs ${l.google_email}) — no tocar, revisión manual`)
      continue
    }
    if (apply) {
      await db.execute("DELETE FROM people WHERE id = ?", [orphanId])
      console.log(`  ✓ huérfana ${orphanId} eliminada`)
    }
  }

  if (!apply) console.log("\n[dry-run] Nada se escribió. Corré con --apply para ejecutar.")
  await db.close()
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1) })
