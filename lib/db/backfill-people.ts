/**
 * Global people backfill — links every member to a `people` row by
 * normalized name. Runs at boot (right after migrate()) and on demand.
 *
 * Two-pass algorithm, idempotent:
 *   1. Group members with person_id IS NULL by (user_id, canonical name).
 *   2. Clusters of size 1 → upsert person (ON CONFLICT DO NOTHING keeps the
 *      first display_name) → link the member. Clusters > 1 (same-celula
 *      homonyms) stay NULL and are logged for manual resolution.
 *
 * Guard: once `people` has rows the backfill is considered converged and
 * skips — new members are linked by `reclusterCelula` on insert/update,
 * same rule, self-healing.
 */
import type { Client } from "@libsql/client"

import { normalizePersonName } from "@/lib/domain/person"

export type BackfillResult = {
  /** Members linked to a person (or relinked). */
  linked: number
  /** Same-celula homonym clusters left NULL (need manual resolution). */
  duplicates: number
  /** Members whose name does not normalize (empty/email-only). */
  skipped: number
  /** True when the run was skipped (people table already converged). */
  skippedRun: boolean
}

export async function backfillPeople(client: Client): Promise<BackfillResult> {
  const peopleCount = await client.execute("SELECT COUNT(*) AS n FROM people")
  const n = Number((peopleCount.rows[0] as unknown as { n: number }).n)
  if (n > 0) {
    return { linked: 0, duplicates: 0, skipped: 0, skippedRun: true }
  }

  const membersResult = await client.execute(
    "SELECT id, user_id, name FROM members WHERE person_id IS NULL",
  )
  const members = membersResult.rows as unknown as Array<{
    id: string
    user_id: string
    name: string
  }>

  // Pass 1: group by (celula, canonical).
  const clusters = new Map<string, Array<{ id: string; name: string }>>()
  let skipped = 0
  for (const member of members) {
    const canonical = normalizePersonName(member.name)
    if (!canonical) {
      skipped += 1
      continue
    }
    const key = `${member.user_id}\u0000${canonical}`
    const cluster = clusters.get(key)
    if (cluster) {
      cluster.push({ id: member.id, name: member.name })
    } else {
      clusters.set(key, [{ id: member.id, name: member.name }])
    }
  }

  // Pass 2: link size-1 clusters, NULL + log the rest.
  let linked = 0
  let duplicates = 0
  const now = new Date().toISOString()
  for (const [key, cluster] of clusters) {
    if (cluster.length > 1) {
      duplicates += 1
      console.warn(
        `[tracker] backfill: ${cluster.length} miembros con el mismo nombre en la misma célula quedan SIN persona (resolución manual): ${cluster
          .map((member) => member.name)
          .join(", ")}`,
      )
      continue
    }
    const member = cluster[0]
    const canonical = key.split("\u0000")[1]
    // ON CONFLICT DO NOTHING: a person created by another celula in this
    // same run keeps its first display_name; the member links to it anyway.
    await client.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (canonical_name) DO NOTHING",
      args: [canonical, canonical, member.name, now],
    })
    await client.execute({
      sql: "UPDATE members SET person_id = ? WHERE id = ?",
      args: [canonical, member.id],
    })
    linked += 1
  }

  console.log(
    `[tracker] Backfill de personas: ${linked} vinculadas, ${duplicates} duplicadas (NULL), ${skipped} omitidas`,
  )
  return { linked, duplicates, skipped, skippedRun: false }
}
