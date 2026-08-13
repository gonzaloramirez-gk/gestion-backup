/**
 * Seed idempotente de equipo desde data/USUARIOS.xlsx.
 *
 * Lee la planilla "Celula N | Nombre | Email" y:
 *   - crea los users de supervisores que falten (mismos IDs/emails que
 *     prod-seed; ignacio.valerio es nuevo y se agrega)
 *   - completa la celula de los users supervisores (NULL → "Celula N")
 *   - para cada miembro: busca member existente por (user_id, person_id)
 *     — si existe, omite; si no, inserta con name/role/color por defecto
 *   - NO borra members que no estén en el xlsx (otras planillas los usan)
 *
 * Regla de dedupe: canonical exacto o prefijo/sufijo completo de tokens
 * dentro de la misma celula (ej: "Franco Medina" vs "Franco Medina
 * Santangelo" → misma persona, se omite y se reporta).
 *
 * Modo seguro: sin --apply NO escribe nada (dry-run con reporte).
 *
 * Uso:
 *   npx tsx scripts/seed-team-xlsx.ts          # dry-run (local)
 *   npx tsx scripts/seed-team-xlsx.ts --apply  # ejecuta (local)
 *   $env:TURSO_DATABASE_URL=... $env:TURSO_AUTH_TOKEN=... npx tsx scripts/seed-team-xlsx.ts --apply
 */
import { randomUUID } from "node:crypto"
import ExcelJS from "exceljs"

import { getDb } from "../lib/db/connection"
import { hashPassword } from "../lib/auth-password"
import { normalizePersonName } from "../lib/domain/person"

const XLSX_PATH = "data/USUARIOS.xlsx"

/** Mapeo "Celula N" → user_id del supervisor (IDs estables de prod-seed). */
const CELULA_TO_USER: Record<string, string> = {
  "Celula 1": "user-antonella-rossi",
  "Celula 2": "user-martin-costa",
  "Celula 3": "user-iara-aguilar",
  "Celula 4": "user-diego-martin-ortino",
  "Celula 5": "user-gonza",
  "Celula 6": "user-sofia-lobello",
  "Celula 7": "user-eliana-loza",
}

/** Supervisores listados en la hoja "super": id, email, celula (si aplica). */
const SUPERVISORS: Array<{ id: string; email: string; celula: string | null }> = [
  { id: "user-antonella-rossi", email: "antonella.rossi@grupokelsoft.com", celula: "Celula 1" },
  { id: "user-martin-costa", email: "martin.costa@grupokelsoft.com", celula: "Celula 2" },
  { id: "user-iara-aguilar", email: "iara.aguilar@grupokelsoft.com", celula: "Celula 3" },
  { id: "user-diego-martin-ortino", email: "diego.martin.ortino@grupokelsoft.com", celula: "Celula 4" },
  { id: "user-gonza", email: "gonzalo.ramirez@grupokelsoft.com", celula: "Celula 5" },
  { id: "user-sofia-lobello", email: "sofia.lobello@grupokelsoft.com", celula: "Celula 6" },
  { id: "user-eliana-loza", email: "eliana.loza@grupokelsoft.com", celula: "Celula 7" },
  { id: "user-ignacio-valerio", email: "ignacio.valerio@grupokelsoft.com", celula: null },
]

type XlsxMember = { name: string; email: string }

/** Tokens del canonical (sin acentos, en minúscula, con puntos). */
function tokens(canonical: string): string[] {
  return canonical.split(".").filter(Boolean)
}

/** ¿b es prefijo o sufijo completo de a en límites de token? */
function isTokenPrefixOrSuffix(a: string, b: string): boolean {
  if (a === b) return true
  const ta = tokens(a)
  const tb = tokens(b)
  if (tb.length === 0) return false
  if (tb.length > ta.length) return isTokenPrefixOrSuffix(b, a)
  const prefix = ta.slice(0, tb.length).join(".") === b
  const suffix = ta.slice(-tb.length).join(".") === b
  return prefix || suffix
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const apply = args.includes("--apply")

  const wb = new ExcelJS.Workbook()
  await wb.xlsx.readFile(XLSX_PATH)
  const ws = wb.worksheets[0]

  // 1. Agrupar filas por celula (primera columna no vacía).
  const byCelula = new Map<string, XlsxMember[]>()
  for (let r = 2; r <= ws.rowCount; r++) {
    const celula = String(ws.getRow(r).getCell(1).value ?? "").trim()
    const name = String(ws.getRow(r).getCell(2).value ?? "").trim()
    const email = String(ws.getRow(r).getCell(3).value ?? "").trim()
    if (!name && !email) continue
    const list = byCelula.get(celula) ?? []
    list.push({ name, email })
    byCelula.set(celula, list)
  }
  const memberCells = [...byCelula.entries()].filter(([c]) => CELULA_TO_USER[c])
  const totalInXlsx = memberCells.reduce((acc, [, list]) => acc + list.length, 0)
  console.log(`XLSX: ${totalInXlsx} miembros en ${memberCells.length} células.`)

  const db = await getDb()
  const stats = { usersCreated: 0, celulasSet: 0, membersInserted: 0, membersSkipped: 0, duplicatesSkipped: 0 }
  const reports: string[] = []

  // 2. Users de supervisores: crear faltantes (solo en modo apply).
  for (const sup of SUPERVISORS) {
    const existing = await db.execute("SELECT id, celula FROM users WHERE id = ?", [sup.id])
    if (existing.rows.length === 0) {
      stats.usersCreated += 1
      reports.push(`[user] ${sup.email} no existe → se crea (id ${sup.id})`)
      if (apply) {
        await db.execute(
          "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
          [sup.id, sup.email, hashPassword("123456"), sup.celula, new Date().toISOString()],
        )
      }
    } else if (sup.celula) {
      const current = (existing.rows[0] as unknown as { celula: string | null }).celula
      if (!current) {
        stats.celulasSet += 1
        reports.push(`[user] ${sup.email} celula NULL → "${sup.celula}"`)
        if (apply) await db.execute("UPDATE users SET celula = ? WHERE id = ?", [sup.celula, sup.id])
      }
    }
  }

  // 3. Members por celula.
  for (const [celula, members] of memberCells) {
    const userId = CELULA_TO_USER[celula]
    const existingMembers = await db.execute("SELECT id, name, person_id FROM members WHERE user_id = ?", [userId])
    const byPerson = new Map<string, string>()
    for (const row of existingMembers.rows) {
      const m = row as unknown as { id: string; person_id: string | null }
      if (m.person_id) byPerson.set(m.person_id, m.id)
    }

    for (const m of members) {
      const canonical = normalizePersonName(m.name)
      if (!canonical) {
        reports.push(`[${celula}] "${m.name}" sin canonical → se omite`)
        continue
      }
      const direct = byPerson.get(canonical)
      if (direct) {
        stats.membersSkipped += 1
        continue // ya existe, idéntico → omite
      }
      // Posible duplicado por prefijo/sufijo de tokens (misma persona).
      const fuzzy = [...byPerson.keys()].find((p) => p !== canonical && isTokenPrefixOrSuffix(p, canonical))
      if (fuzzy) {
        stats.duplicatesSkipped += 1
        reports.push(`[${celula}] "${m.name}" (${canonical}) ≈ existente ${fuzzy} → se omite`)
        continue
      }
      stats.membersInserted += 1
      reports.push(`[${celula}] + ${m.name} (${canonical})`)
      if (apply) {
        const id = randomUUID()
        // people upsert ANTES del member (FK members.person_id → people.id).
        await db.execute(
          "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (canonical_name) DO NOTHING",
          [canonical, canonical, m.name, new Date().toISOString()],
        )
        await db.execute(
          `INSERT INTO members (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
           VALUES (?, ?, ?, '', '#8e8e93', 'active', ?, NULL, 30, NULL, ?, ?)`,
          [id, userId, m.name, new Date().toISOString(), new Date().toISOString(), canonical],
        )
      }
    }
  }

  console.log(`\nResumen: users=${stats.usersCreated} celulas=${stats.celulasSet} insertados=${stats.membersInserted} omitidos(iguales)=${stats.membersSkipped} omitidos(posible dup)=${stats.duplicatesSkipped}`)
  if (reports.length > 0) {
    console.log("\nDetalle:")
    for (const r of reports) console.log(`  ${r}`)
  }
  if (!apply) {
    console.log("\n[dry-run] Nada se escribió. Corré con --apply para ejecutar.")
  }
  await db.close()
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1) })
