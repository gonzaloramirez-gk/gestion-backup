/**
 * Fusión de members duplicados por typo de nombre (BD vieja vs xlsx).
 *
 * Regla: el canónico es el que tiene datos (historial). El duplicado del
 * seed (vacío) se borra SOLO si no tiene filas en ninguna tabla. El
 * canónico se renombra al nombre correcto del xlsx y su person_id se
 * actualiza al canonical correcto (el del miembro borrado).
 *
 * Pares definidos tras verificación manual (misma persona física):
 *   gonza:    Juan Moncho(juan.moncho)     → Juan Real Moncho (juan.real.moncho)
 *   gonza:    Santiago Salians(salians)    → Santiago Salinas (santiago.salinas)  [785 rows — crítico]
 *   gonza:    Tomas Mutis(tomas.mutis)     → Tomas Muttis (tomas.muttis)
 *   antonella: Aldana Belen Acuña (canónico, ya correcto) ← borrar Aldana Acuña
 *   eliana:   Guillermo Salcedo            → Guillermo Damian Salcedo  [1286 rows — crítico]
 *   eliana:   Juan Cruz Revay(juan.cruz.revay) → Juan Revay (juan.revay)
 *
 * Uso: npx tsx scripts/fix-member-dups.ts [--apply]
 */
import { getDb } from "../lib/db/connection"

type Pair = {
  celula: string
  keepId: string
  keepName: string // nombre actual del canónico
  dropId: string
  dropName: string // nombre actual del duplicado a borrar
  finalName: string // nombre correcto (xlsx)
  finalPersonId: string // canonical correcto (xlsx)
}

const PAIRS: Pair[] = [
  { celula: "gonza", keepId: "5644da04-e3da-4828-a672-deed12ff87a9", keepName: "Juan Moncho", dropId: "da4f5d8f", dropName: "Juan Real Moncho", finalName: "Juan Real Moncho", finalPersonId: "juan.real.moncho" },
  { celula: "gonza", keepId: "57ed7d59-2cd6-4a99-bfc1-f6a3cd670833", keepName: "Santiago Salians ", dropId: "3559de2e", dropName: "Santiago Salinas", finalName: "Santiago Salinas", finalPersonId: "santiago.salinas" },
  { celula: "gonza", keepId: "3dde4ae6-8d20-4ddc-9605-58fd49d015bd", keepName: "Tomas Mutis", dropId: "c089480c", dropName: "Tomas Muttis", finalName: "Tomas Muttis", finalPersonId: "tomas.muttis" },
  { celula: "antonella", keepId: "a13d5060-b60f-44ea-989b-27a55dcf58f1", keepName: "Aldana Belen Acuña", dropId: "0ae31719-26c3-4c7c-af11-0861247dccc9", dropName: "Aldana Acuña", finalName: "Aldana Belen Acuña", finalPersonId: "aldana.belen.acuna" },
  { celula: "eliana", keepId: "30d96d29-be75-48f4-b833-1b890be9c024", keepName: "Guillermo Salcedo", dropId: "e3a047ff", dropName: "Guillermo Damian Salcedo", finalName: "Guillermo Damian Salcedo", finalPersonId: "guillermo.damian.salcedo" },
  { celula: "eliana", keepId: "9b2f9d5a-b057-49e5-942b-65ca0d317e02", keepName: "Juan Cruz Revay", dropId: "0795a662", dropName: "Juan Revay", finalName: "Juan Revay", finalPersonId: "juan.revay" },
]

const TABLES: Array<[string, string]> = [
  ["task_sheet_rows", "member_id"],
  ["task_daily_stats", "member_id"],
  ["task_sheet_members", "member_id"],
  ["task_day_first_rows", "member_id"],
  ["attendance", "member_id"],
  ["tracking_records", "member_id"],
  ["time_off", "member_id"],
  ["check_ins", "member_id"],
  ["feedback", "member_id"],
]

async function countFor(db: Awaited<ReturnType<typeof getDb>>, memberId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const [table, col] of TABLES) {
    const r = await db.execute(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`, [memberId])
    out[table] = Number((r.rows[0] as unknown as { n: number }).n)
  }
  return out
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply")
  const db = await getDb()

  for (const pair of PAIRS) {
    // Resolver IDs incompletos (dropId corto) contra la BD real.
    let dropId = pair.dropId
    const dropFull = await db.execute("SELECT id FROM members WHERE id LIKE ?", [`${pair.dropId}%`])
    if (dropFull.rows.length === 1) dropId = (dropFull.rows[0] as unknown as { id: string }).id

    const keep = await db.execute("SELECT id, name, person_id, user_id FROM members WHERE id = ?", [pair.keepId])
    const drop = await db.execute("SELECT id, name, person_id, user_id FROM members WHERE id = ?", [dropId])
    if (keep.rows.length !== 1 || drop.rows.length !== 1) {
      console.log(`SKIP ${pair.celula}: ${pair.keepName} (${pair.keepId}) / ${pair.dropName} (${dropId}) — faltan members`)
      continue
    }
    const k = keep.rows[0] as unknown as { id: string; name: string; person_id: string | null; user_id: string }
    const d = drop.rows[0] as unknown as { id: string; name: string; person_id: string | null; user_id: string }
    if (k.user_id !== d.user_id) {
      console.log(`SKIP ${pair.celula}: ${k.name} y ${d.name} pertenecen a células distintas — no fusionar`)
      continue
    }

    const keepCounts = await countFor(db, k.id)
    const dropCounts = await countFor(db, d.id)
    const dropTotal = Object.values(dropCounts).reduce((a, b) => a + b, 0)
    const keepTotal = Object.values(keepCounts).reduce((a, b) => a + b, 0)

    console.log(`\n[${pair.celula}] KEEP "${k.name}" (${k.id.slice(0, 8)}, data=${keepTotal}) vs DROP "${d.name}" (${d.id.slice(0, 8)}, data=${dropTotal})`)
    if (dropTotal !== 0) {
      console.log(`  ⚠️ DROP tiene ${dropTotal} filas — NO se borra, revisión manual requerida`)
      continue
    }
    console.log(`  → renombrar KEEP a "${pair.finalName}" (person_id → ${pair.finalPersonId}) y borrar DROP`)

    if (apply) {
      // 1. Borrar el duplicado vacío PRIMERO — libera el (person_id, user_id)
      //    del canonical correcto antes de renombrar el canónico.
      await db.execute("DELETE FROM members WHERE id = ?", [d.id])
      // 2. Renombrar canónico + actualizar person_id (el canonical correcto).
      await db.execute("UPDATE members SET name = ?, person_id = ? WHERE id = ?", [pair.finalName, pair.finalPersonId, k.id])
      // 3. Asegurar people row del canonical final.
      await db.execute(
        "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (canonical_name) DO NOTHING",
        [pair.finalPersonId, pair.finalPersonId, pair.finalName, new Date().toISOString()],
      )
      console.log(`  ✓ fusionado`)
    }
  }

  if (!apply) console.log("\n[dry-run] Nada se escribió. Corré con --apply para ejecutar.")
  await db.close()
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1) })
