import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { getRunnerRanking, submitRunnerScore } from "@/lib/team-runner/ranking"
import { resetDb, testDb } from "./helpers/db"

const DATE = "2026-12-01"
process.env.TEAM_RUNNER_RANKING_NO_FALLBACK = "1"

beforeEach(async () => {
  await resetDb()
  await testDb()
})

describe("team runner global ranking of runs", () => {
  it("orders all runs globally and returns the player's best position", async () => {
    await submitRunnerScore({ player: "Gonzalo", score: 120, date: DATE })
    await submitRunnerScore({ player: "Martin", score: 150, date: DATE })
    await submitRunnerScore({ player: "Ana", score: 200, date: DATE })

    const ranking = await getRunnerRanking("Gonzalo")
    assert.deepEqual(
      ranking.top.map((entry) => [entry.rank, entry.player, entry.score]),
      [
        [1, "Ana", 200],
        [2, "Martin", 150],
        [3, "Gonzalo", 120],
      ],
    )
    assert.deepEqual(ranking.me, {
      rank: 3,
      player: "Gonzalo",
      score: 120,
      date: DATE,
    })
    assert.equal(ranking.total, 3)
  })

  it("keeps every run, not only the best, and me is the player's best", async () => {
    await submitRunnerScore({ player: "Gonzalo", score: 120, date: DATE })
    await submitRunnerScore({ player: "Gonzalo", score: 80, date: DATE })
    await submitRunnerScore({ player: "Gonzalo", score: 180, date: DATE })

    const ranking = await getRunnerRanking("Gonzalo")
    assert.equal(ranking.total, 3)
    assert.equal(ranking.top.length, 3)
    assert.equal(ranking.me?.score, 180)
    assert.equal(ranking.me?.rank, 1)
  })

  it("shows the current player outside the top 10 by position", async () => {
    for (let i = 1; i <= 12; i += 1) {
      await submitRunnerScore({ player: `Jugador ${i}`, score: 200 - i, date: DATE })
    }
    const ranking = await getRunnerRanking("Jugador 12")
    assert.equal(ranking.top.length, 10)
    assert.equal(ranking.me?.rank, 12)
    assert.equal(ranking.me?.score, 188)
  })

  it("is global across dates", async () => {
    await submitRunnerScore({ player: "Gonzalo", score: 120, date: "2026-12-01" })
    await submitRunnerScore({ player: "Martin", score: 150, date: "2026-12-02" })
    const ranking = await getRunnerRanking("Gonzalo")
    assert.equal(ranking.total, 2)
    assert.equal(ranking.top[0].player, "Martin")
    assert.equal(ranking.me?.rank, 2)
  })

  it("deduplicates the same run key (StrictMode double submit)", async () => {
    const input = { player: "Gonzalo", score: 120, date: DATE, runKey: "run-1" }
    await submitRunnerScore(input)
    await submitRunnerScore(input)
    const ranking = await getRunnerRanking("Gonzalo")
    assert.equal(ranking.total, 1)
  })
})
