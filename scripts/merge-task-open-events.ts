/**
 * Completa el core merge cuando el copy choca con las unique constraints:
 *   - task_assignments: inserta las asignaciones source-only que falten y
 *     mapea las que ya existen por (task_id, person_id, assign_date).
 *   - task_open_events: inserta los eventos source-only usando el id de la
 *     asignación DEL TARGET (o la nueva), no el id del source.
 *   - attendance: NO inserta las 64 filas source-only porque son duplicados
 *     por (member_id, date); el target ya tiene una fila única por clave.
 */
import { createClient } from "@libsql/client"
import { sql } from "drizzle-orm"

import { getDrizzleDb, closeDrizzle } from "../lib/db/drizzle"
import { taskAssignments, taskOpenEvents } from "../lib/db/drizzle-schema"
import { TRACKER_SCHEMA_SQL } from "../lib/db/env"

type Row = Record<string, unknown>
const APPLY = process.argv.includes("--apply")

function key3(taskId: unknown, personId: unknown, date: unknown): string {
  return `${String(taskId ?? "")}\u0000${String(personId ?? "")}\u0000${String(date ?? "")}`
}

async function main(): Promise<void> {
  const source = createClient({
    url: process.env.TURSO_DATABASE_URL!,
    authToken: process.env.TURSO_AUTH_TOKEN,
  })
  const db = getDrizzleDb()

  const sourceAssignments = (await source.execute(
    "select id, task_id, person_id, assign_date, assigned_by, link_snapshot, created_at, position from task_assignments",
  )).rows as Row[]
  const targetAssignments = await db.select().from(taskAssignments)
  const targetById = new Map(targetAssignments.map((row) => [row.id, row]))
  const targetByUnique = new Map(
    targetAssignments.map((row) => [key3(row.taskId, row.personId, row.assignDate), row]),
  )

  const sourceAssignmentById = new Map(sourceAssignments.map((row) => [String(row.id), row]))
  const mapSourceToTarget = new Map<string, string>()
  const newAssignments: Array<typeof taskAssignments.$inferInsert> = []

  for (const row of sourceAssignments) {
    const sourceId = String(row.id)
    if (targetById.has(sourceId)) {
      mapSourceToTarget.set(sourceId, sourceId)
      continue
    }
    const unique = key3(row.task_id, row.person_id, row.assign_date)
    const existing = targetByUnique.get(unique)
    if (existing) {
      mapSourceToTarget.set(sourceId, existing.id)
      continue
    }
    newAssignments.push({
      id: sourceId,
      taskId: String(row.task_id),
      personId: String(row.person_id),
      assignDate: String(row.assign_date),
      assignedBy: String(row.assigned_by),
      linkSnapshot: String(row.link_snapshot),
      createdAt: String(row.created_at),
      position: Number(row.position ?? 0),
    })
    mapSourceToTarget.set(sourceId, sourceId)
  }

  console.log(`task_assignments: source=${sourceAssignments.length} target=${targetAssignments.length} new=${newAssignments.length}`)

  const sourceEvents = (await source.execute(
    "select id, assignment_id, opened_at, ip, user_agent from task_open_events",
  )).rows as Row[]
  const targetEvents = await db.select().from(taskOpenEvents)
  const targetEventIds = new Set(targetEvents.map((row) => row.id))
  const eventsToInsert: Array<typeof taskOpenEvents.$inferInsert> = []
  let unmapped = 0

  for (const row of sourceEvents) {
    const eventId = String(row.id)
    if (targetEventIds.has(eventId)) continue
    const sourceAssignmentId = String(row.assignment_id)
    if (!sourceAssignmentById.has(sourceAssignmentId)) {
      unmapped += 1
      continue
    }
    const targetAssignmentId = mapSourceToTarget.get(sourceAssignmentId)
    if (!targetAssignmentId) {
      unmapped += 1
      continue
    }
    eventsToInsert.push({
      id: eventId,
      assignmentId: targetAssignmentId,
      openedAt: String(row.opened_at),
      ip: row.ip === null ? null : String(row.ip),
      userAgent: row.user_agent === null ? null : String(row.user_agent),
    })
  }

  console.log(
    `task_open_events: source=${sourceEvents.length} target=${targetEvents.length} to-insert=${eventsToInsert.length} unmapped=${unmapped}`,
  )

  if (!APPLY) {
    console.log("DRY RUN — nada escrito. Repetí con --apply.")
    await source.close()
    await closeDrizzle()
    return
  }

  if (newAssignments.length > 0) {
    const CHUNK = 500
    for (let i = 0; i < newAssignments.length; i += CHUNK) {
      await db.insert(taskAssignments).values(newAssignments.slice(i, i + CHUNK)).onConflictDoNothing()
    }
  }
  if (eventsToInsert.length > 0) {
    const CHUNK = 1000
    for (let i = 0; i < eventsToInsert.length; i += CHUNK) {
      await db.insert(taskOpenEvents).values(eventsToInsert.slice(i, i + CHUNK)).onConflictDoNothing()
    }
  }

  const afterAssignments = (await db.execute(
    sql.raw(`select count(*)::int as n from ${TRACKER_SCHEMA_SQL}."task_assignments"`),
  )) as unknown as Array<{ n: number }>
  const afterEvents = (await db.execute(
    sql.raw(`select count(*)::int as n from ${TRACKER_SCHEMA_SQL}."task_open_events"`),
  )) as unknown as Array<{ n: number }>
  console.log(
    `AFTER — task_assignments=${afterAssignments[0]?.n ?? -1} task_open_events=${afterEvents[0]?.n ?? -1}`,
  )

  await source.close()
  await closeDrizzle()
}

main().catch(async (error) => {
  console.error("FAIL —", error instanceof Error ? error.message : error)
  await closeDrizzle().catch(() => undefined)
  process.exitCode = 1
})
