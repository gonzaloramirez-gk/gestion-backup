import assert from "node:assert/strict"
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"

import { getRunnerRanking } from "@/lib/team-runner/ranking"
import { testDb } from "./helpers/db"

const DATE = "2026-12-01"

it("also returns the top 20 when development falls back to JSON", async (t) => {
  // helpers/db abre una base libsql temporal por prueba; sólo se invalida
  // esa tabla de prueba para recorrer el fallback real.
  const db = await testDb()
  await db.execute("DROP TABLE team_runner_runs")
  const dir = await mkdtemp(join(tmpdir(), "team-runner-test-"))
  const file = join(dir, "ranking.json")
  const oldFile = process.env.TEAM_RUNNER_RANKING_FILE
  const oldFallback = process.env.TEAM_RUNNER_RANKING_NO_FALLBACK
  t.after(async () => {
    if (oldFile === undefined) delete process.env.TEAM_RUNNER_RANKING_FILE
    else process.env.TEAM_RUNNER_RANKING_FILE = oldFile
    if (oldFallback === undefined) delete process.env.TEAM_RUNNER_RANKING_NO_FALLBACK
    else process.env.TEAM_RUNNER_RANKING_NO_FALLBACK = oldFallback
    await unlink(file)
    await rmdir(dir)
  })
  process.env.TEAM_RUNNER_RANKING_FILE = file
  process.env.TEAM_RUNNER_RANKING_NO_FALLBACK = "0"
  await writeFile(file, JSON.stringify({
    scores: Array.from({ length: 22 }, (_, i) => ({
      player: `Jugador ${i + 1}`, key: `jugador ${i + 1}`, score: 199 - i, date: DATE, createdAt: DATE,
    })),
  }))
  const ranking = await getRunnerRanking("Jugador 22")
  assert.equal(ranking.top.length, 20)
  assert.equal(ranking.top.at(-1)?.rank, 20)
  assert.equal(ranking.me?.rank, 22)
  assert.equal(ranking.total, 22)
})
