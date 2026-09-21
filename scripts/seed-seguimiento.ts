/**
 * Seed DEV/MANUAL de seguimiento de supervisores (nunca auto-ejecutado en boot).
 *
 * Imita la forma de la RPC get_initiative_task_times para 2 iniciativas × 4
 * usuarios estilo `juan.munoz`, con los casos borde:
 *   (a) una tarea con 2 intentos (mismo task_id, attempt 1 y 2);
 *   (b) un usuario con bache largo intradía entre dos tareas (maría);
 *   (c) un usuario RPC sin match local ("fantasma.perez" → bucket sin vincular);
 *   (d) un miembro del roster SIN entregas ese día (lucía);
 *   (e) un feriado REAL (2026-10-12, Día del Respeto a la Diversidad Cultural,
 *       del FALLBACK_DATASET de lib/domain/holidays.ts) que cae dentro del
 *       bache multi-día de carlos (vie 10-09 → mar 10-13); se inserta en la
 *       tabla holidays para que el reporte lo exponga.
 *
 * Idempotente: borra SOLO las filas de su propio scope (IDs `seg-*`,
 * event_ids 900001–900099, sus schema_ids) y las reinserta. No toca ningún
 * otro dato del dev.
 *
 * Rango de event_id de TEST reservado por este seed: 900001–900099 (los
 * event_id reales de la RPC son ~6 dígitos bajos, p. ej. 132331 — este rango
 * alto no colisiona y la limpieza borra solo dentro de él).
 *
 * Técnica de seed de users/members/people: misma que tests/task-groups.test.ts
 * (SQL directo con id = canonical_name en people).
 *
 * Uso (solo local):
 *   npx tsx scripts/seed-seguimiento.ts
 * Se niega a correr contra Turso remoto.
 */
import { getDb } from "../lib/db/connection"
import { hashPassword } from "../lib/auth-password"
import { normalizePersonName } from "../lib/domain/person"
import { toArgDate } from "../lib/domain/date"
import { recomputeDeliveryDaily, upsertDelivery, upsertInitiative } from "../lib/db/repos/initiatives"
import { upsertHolidays } from "../lib/db/repos/holidays"

const SUPERVISOR_ID = "user-seg-sup"
const SUPERVISOR_EMAIL = "supervisor.seguimiento@grupokelsoft.com"

const SCHEMA_A = "5d92f441-f9fd-48ec-b681-22b04b98cbf9"
const SCHEMA_B = "7a31c882-1b4e-4d2a-9e55-03c17f6a21dd"

/** Workers con match local: rpc username → email corporativo + persona. */
const WORKERS = [
  { rpc: "juan.munoz", full: "Juan Patricio Muñoz", email: "juan.munoz@grupokelsoft.com" },
  { rpc: "maria.gomez", full: "María Gómez", email: "maria.gomez@grupokelsoft.com" },
  { rpc: "carlos.diaz", full: "Carlos Díaz", email: "carlos.diaz@grupokelsoft.com" },
  // (d) lucía: roster SIN entregas ese día.
  { rpc: "lucia.fernandez", full: "Lucía Fernández", email: "lucia.fernandez@grupokelsoft.com" },
] as const

type RpcRow = {
  eventId: number
  schemaId: string
  taskId: string
  rpcUserId: string
  rpcUsername: string
  rpcFullName: string
  submittedAt: string
  duration: string
  attempt: number
}

/**
 * Horarios en ART comentados; submitted_at va en UTC (ART = UTC-3).
 * Día principal: vie 2026-10-09. Carlos cruza el finde + feriado lun 10-12.
 */
const DELIVERIES: RpcRow[] = [
  // (a) juan: misma tarea con 2 intentos → cuenta 1 tarea, 1 reintento.
  { eventId: 900001, schemaId: SCHEMA_A, taskId: "2ad973a0-aaaa-4b1e-9c00-0000000000a1", rpcUserId: "184b68d5-0000-4000-8000-0000000000a1", rpcUsername: "juan.munoz", rpcFullName: "Juan Patricio Muñoz", submittedAt: "2026-10-09T12:14:06.729Z", duration: "246.586120", attempt: 1 },
  { eventId: 900002, schemaId: SCHEMA_A, taskId: "2ad973a0-aaaa-4b1e-9c00-0000000000a1", rpcUserId: "184b68d5-0000-4000-8000-0000000000a1", rpcUsername: "juan.munoz", rpcFullName: "Juan Patricio Muñoz", submittedAt: "2026-10-09T12:20:00.000Z", duration: "189.200000", attempt: 2 },
  { eventId: 900003, schemaId: SCHEMA_A, taskId: "2ad973a0-aaaa-4b1e-9c00-0000000000a2", rpcUserId: "184b68d5-0000-4000-8000-0000000000a1", rpcUsername: "juan.munoz", rpcFullName: "Juan Patricio Muñoz", submittedAt: "2026-10-09T12:45:00.000Z", duration: "320.500000", attempt: 1 },
  // juan también entrega en la iniciativa B (las 2 iniciativas quedan activas el 10-09).
  { eventId: 900004, schemaId: SCHEMA_B, taskId: "9f31bc20-bbbb-4c2a-8d11-0000000000b1", rpcUserId: "184b68d5-0000-4000-8000-0000000000a1", rpcUsername: "juan.munoz", rpcFullName: "Juan Patricio Muñoz", submittedAt: "2026-10-09T13:05:00.000Z", duration: "410.000000", attempt: 1 },
  // (b) maría: bache largo intradía 09:10 → 15:40 ART (~6.4 h).
  { eventId: 900005, schemaId: SCHEMA_A, taskId: "3be884b1-cccc-4d3b-7e22-0000000000c1", rpcUserId: "284b68d5-0000-4000-8000-0000000000b2", rpcUsername: "maria.gomez", rpcFullName: "María Gómez", submittedAt: "2026-10-09T12:10:00.000Z", duration: "200.000000", attempt: 1 },
  { eventId: 900006, schemaId: SCHEMA_A, taskId: "3be884b1-cccc-4d3b-7e22-0000000000c2", rpcUserId: "284b68d5-0000-4000-8000-0000000000b2", rpcUsername: "maria.gomez", rpcFullName: "María Gómez", submittedAt: "2026-10-09T18:40:00.000Z", duration: "150.000000", attempt: 1 },
  // (e) carlos: vie 16:50 ART → mar 09:10 ART; el lun 10-12 (feriado) cae en el bache.
  { eventId: 900007, schemaId: SCHEMA_B, taskId: "4cf995c2-dddd-4e4c-6f33-0000000000d1", rpcUserId: "384b68d5-0000-4000-8000-0000000000c3", rpcUsername: "carlos.diaz", rpcFullName: "Carlos Díaz", submittedAt: "2026-10-09T19:50:00.000Z", duration: "300.000000", attempt: 1 },
  { eventId: 900008, schemaId: SCHEMA_B, taskId: "4cf995c2-dddd-4e4c-6f33-0000000000d2", rpcUserId: "384b68d5-0000-4000-8000-0000000000c3", rpcUsername: "carlos.diaz", rpcFullName: "Carlos Díaz", submittedAt: "2026-10-13T12:10:00.000Z", duration: "210.000000", attempt: 1 },
  // (c) fantasma: sin match local → bucket "sin vincular".
  { eventId: 900009, schemaId: SCHEMA_A, taskId: "5dg006d3-eeee-4f5d-5a44-0000000000e1", rpcUserId: "484b68d5-0000-4000-8000-0000000000d4", rpcUsername: "fantasma.perez", rpcFullName: "Fantasma Pérez", submittedAt: "2026-10-09T13:00:00.000Z", duration: "100.000000", attempt: 1 },
]

async function main(): Promise<void> {
  if (process.env.NODE_ENV === "production") {
    throw new Error("seed-seguimiento es solo local: NODE_ENV=production detectado, abortado.")
  }
  const remote = process.env.TURSO_DATABASE_URL ?? ""
  if (remote && !remote.startsWith("file:")) {
    throw new Error("seed-seguimiento es solo local: TURSO_DATABASE_URL remoto detectado, abortado.")
  }

  const db = await getDb()
  const now = new Date().toISOString()

  // 1. Limpieza idempotente (solo scope del seed).
  // PRE-IMAGE: capture the (schema_id, art_date) partitions of the seed scope
  // BEFORE the raw DELETE, so the delivery-day aggregate is recomputed for
  // them afterwards (those deliveries are gone, so their aggregate rows must
  // go too).
  const seededPartitions = await db.execute({
    sql: "SELECT DISTINCT schema_id, art_date FROM initiative_deliveries WHERE event_id BETWEEN 900001 AND 900099",
    args: [],
  })
  await db.execute({ sql: "DELETE FROM initiative_deliveries WHERE event_id BETWEEN 900001 AND 900099", args: [] })
  const partitionsBySchema = new Map<string, string[]>()
  for (const row of seededPartitions.rows as unknown as { schema_id: string; art_date: string }[]) {
    const dates = partitionsBySchema.get(row.schema_id)
    if (dates) dates.push(row.art_date)
    else partitionsBySchema.set(row.schema_id, [row.art_date])
  }
  for (const [schemaId, artDates] of partitionsBySchema) await recomputeDeliveryDaily(schemaId, artDates)
  await db.execute({ sql: "DELETE FROM initiatives WHERE schema_id IN (?, ?)", args: [SCHEMA_A, SCHEMA_B] })
  await db.execute({ sql: "DELETE FROM members WHERE user_id = ?", args: [SUPERVISOR_ID] })
  await db.execute({ sql: "DELETE FROM users WHERE id = ?", args: [SUPERVISOR_ID] })
  for (const worker of WORKERS) {
    await db.execute({ sql: "DELETE FROM users WHERE username = ?", args: [worker.email] })
    const canonical = normalizePersonName(worker.full)
    if (canonical) await db.execute({ sql: "DELETE FROM people WHERE canonical_name = ?", args: [canonical] })
  }

  // 2. Supervisor + workers (users con emails corporativos).
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', 'Seguimiento', ?)",
    args: [SUPERVISOR_ID, SUPERVISOR_EMAIL, hashPassword("dev-seed"), now],
  })
  for (const worker of WORKERS) {
    const canonical = normalizePersonName(worker.full)
    if (!canonical) throw new Error(`Sin canonical para ${worker.full}`)
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
      args: [`user-seg-${worker.rpc}`, worker.email, hashPassword("dev-seed"), now],
    })
    // people: id = canonical (convención del backfill/recluster) + email para match (1).
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: [canonical, canonical, worker.full, now, worker.email],
    })
    await db.execute({
      sql: `INSERT INTO members
            (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
            VALUES (?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?, ?)`,
      args: [`member-seg-${worker.rpc}`, SUPERVISOR_ID, worker.full, now, now, canonical],
    })
  }

  // 3. Catálogo: la segunda escritura de A trae otro track — first-wins lo ignora.
  await upsertInitiative({ schemaId: SCHEMA_A, name: "Search 1P Legacy", teamOwner: "CI - 1P", bu: "1P", track: "Priority" })
  await upsertInitiative({ schemaId: SCHEMA_B, name: "Catalog 3P Fresh", teamOwner: "CI - 3P", bu: "3P", track: "Backlog" })
  await upsertInitiative({ schemaId: SCHEMA_A, name: "Search 1P Legacy", teamOwner: "OTRO", bu: "OTRO", track: "OTRO" })

  // 4. Entregas vía repo (parsea duration STRING y deriva art_date en el borde).
  for (const row of DELIVERIES) {
    await upsertDelivery({
      eventId: row.eventId,
      schemaId: row.schemaId,
      taskId: row.taskId,
      rpcUserId: row.rpcUserId,
      rpcUsername: row.rpcUsername,
      rpcFullName: row.rpcFullName,
      taskType: "SEARCH",
      submittedAt: row.submittedAt,
      durationSeconds: row.duration,
      attemptNumber: row.attempt,
      teamOwner: row.schemaId === SCHEMA_A ? "CI - 1P" : "CI - 3P",
      bu: row.schemaId === SCHEMA_A ? "1P" : "3P",
      track: row.schemaId === SCHEMA_A ? "Priority" : "Backlog",
      activity: "regular_search",
    })
  }

  // 5. Feriado real dentro del bache de carlos: solo si está ausente (el seed
  // NO pisa un feriado que la PM haya editado o cancelado en esa fecha).
  const existing = await db.execute({ sql: "SELECT date FROM holidays WHERE date = ?", args: ["2026-10-12"] })
  if (existing.rows.length === 0) {
    await upsertHolidays([
      { date: "2026-10-12", name: "Día del Respeto a la Diversidad Cultural", type: "trasladable", source: "fallback" },
    ])
  }

  // 6. Verificación: art_date derivado (submitted_date RPC ignorado) + conteos.
  const artDates = await db.execute({
    sql: "SELECT DISTINCT art_date FROM initiative_deliveries WHERE event_id BETWEEN 900001 AND 900099 ORDER BY art_date",
    args: [],
  })
  console.log(`art_dates derivadas: ${artDates.rows.map((r) => (r as unknown as { art_date: string }).art_date).join(", ")}`)
  for (const row of DELIVERIES) {
    const expected = toArgDate(row.submittedAt)
    console.log(`  event ${row.eventId}: submitted_at ${row.submittedAt} → art_date ${expected}`)
  }

  const counts: Record<string, number> = {}
  for (const table of ["initiatives", "initiative_deliveries", "users", "members", "people", "holidays"]) {
    const result = await db.execute(`SELECT COUNT(*) AS n FROM ${table}`)
    counts[table] = Number((result.rows[0] as unknown as { n: number }).n)
  }
  const seedDeliveries = await db.execute({
    sql: "SELECT COUNT(*) AS n FROM initiative_deliveries WHERE event_id BETWEEN 900001 AND 900099",
    args: [],
  })
  console.log(`\nSeed OK — entregas del seed: ${(seedDeliveries.rows[0] as unknown as { n: number }).n}/${DELIVERIES.length}`)
  console.log(`Conteos globales: ${Object.entries(counts).map(([t, n]) => `${t}=${n}`).join(" ")}`)
  console.log("Casos: (a) juan task …a1 ×2 intentos · (b) maría bache ~6.4h · (c) fantasma.perez sin match · (d) lucía sin entregas · (e) feriado 2026-10-12 en bache de carlos")
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
