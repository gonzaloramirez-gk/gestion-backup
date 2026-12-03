import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { getRunnerRanking, submitRunnerScore } from "@/lib/team-runner/ranking"
import { RUNNER_RANKING_LIMIT } from "@/lib/team-runner/limits"
import { resetDb, testDb } from "./helpers/db"

const DATE = "2026-12-01"
process.env.TEAM_RUNNER_RANKING_NO_FALLBACK = "1"

beforeEach(async () => {
  await resetDb()
  await testDb()
})

describe("team runner global ranking of runs", () => {
  it("orders all runs globally and returns the player's best position", async () => {
    await submitRunnerScore({ playerKey: "gonzalo", player: "Gonzalo", score: 120, date: DATE })
    await submitRunnerScore({ playerKey: "martin", player: "Martin", score: 150, date: DATE })
    await submitRunnerScore({ playerKey: "ana", player: "Ana", score: 200, date: DATE })

    const ranking = await getRunnerRanking("gonzalo")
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

  it("keeps only the player's best run in the ranking", async () => {
    await submitRunnerScore({ playerKey: "gonzalo", player: "Gonzalo", score: 120, date: DATE })
    await submitRunnerScore({ playerKey: "gonzalo", player: "Gonzalo", score: 80, date: DATE })
    await submitRunnerScore({ playerKey: "gonzalo", player: "Gonzalo", score: 180, date: DATE })

    const ranking = await getRunnerRanking("gonzalo")
    assert.equal(ranking.total, 1)
    assert.equal(ranking.top.length, 1)
    assert.equal(ranking.top[0].score, 180)
    assert.equal(ranking.me?.score, 180)
    assert.equal(ranking.me?.rank, 1)
  })

  it("formats an email-style player name in the ranking", async () => {
    await submitRunnerScore({
      playerKey: "person:gonzalo",
      player: "gonzalo.ramirez@grupokelsoft",
      score: 321,
      date: DATE,
    })
    const ranking = await getRunnerRanking("person:gonzalo")
    assert.equal(ranking.top[0].player, "Gonzalo Ramirez")
    assert.equal(ranking.me?.player, "Gonzalo Ramirez")
  })

  it("returns the top 20 and preserves the current player below the cutoff", async () => {
    for (let i = 1; i <= 22; i += 1) {
      await submitRunnerScore({ playerKey: `jugador-${i}`, player: `Jugador ${i}`, score: 200 - i, date: DATE })
    }
    const ranking = await getRunnerRanking("jugador-22")
    assert.equal(RUNNER_RANKING_LIMIT, 20)
    assert.equal(ranking.top.length, 20)
    assert.equal(ranking.top.at(-1)?.rank, 20)
    assert.equal(ranking.me?.rank, 22)
    assert.equal(ranking.me?.score, 178)
    assert.equal(ranking.total, 22)
  })

  it("is global across dates", async () => {
    await submitRunnerScore({ playerKey: "gonzalo", player: "Gonzalo", score: 120, date: "2026-12-01" })
    await submitRunnerScore({ playerKey: "martin", player: "Martin", score: 150, date: "2026-12-02" })
    const ranking = await getRunnerRanking("gonzalo")
    assert.equal(ranking.total, 2)
    assert.equal(ranking.top[0].player, "Martin")
    assert.equal(ranking.me?.rank, 2)
  })

  it("deduplicates the same run key (StrictMode double submit)", async () => {
    const input = { playerKey: "gonzalo", player: "Gonzalo", score: 120, date: DATE, runKey: "run-1" }
    await submitRunnerScore(input)
    await submitRunnerScore(input)
    const ranking = await getRunnerRanking("gonzalo")
    assert.equal(ranking.total, 1)
  })
})
