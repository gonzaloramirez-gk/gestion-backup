import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import {
  finishRunnerAttempt,
  getRunnerDayState,
  getRunnerRanking,
  startRunnerAttempt,
} from "@/lib/team-runner/ranking"
import { RUNNER_MAX_ATTEMPTS } from "@/lib/team-runner/limits"
import { resetDb, testDb } from "./helpers/db"

const DATE = "2026-12-01"
process.env.TEAM_RUNNER_RANKING_NO_FALLBACK = "1"

beforeEach(async () => {
  await resetDb()
  await testDb()
})

describe("team runner server-side attempts", () => {
  it("reserves two attempts per day and blocks the third", async () => {
    assert.equal(RUNNER_MAX_ATTEMPTS, 2)
    const first = await startRunnerAttempt({ playerKey: "user:1", player: "Gonzalo", playDate: DATE, runKey: "run-1" })
    const second = await startRunnerAttempt({ playerKey: "user:1", player: "Gonzalo", playDate: DATE, runKey: "run-2" })
    const third = await startRunnerAttempt({ playerKey: "user:1", player: "Gonzalo", playDate: DATE, runKey: "run-3" })
    assert.equal(first.allowed, true)
    assert.equal(first.used, 1)
    assert.equal(second.allowed, true)
    assert.equal(second.used, 2)
    assert.equal(third.allowed, false)
    assert.equal(third.used, 2)
  })

  it("counts abandoned reservations as used attempts", async () => {
    await startRunnerAttempt({ playerKey: "user:1", player: "Gonzalo", playDate: DATE, runKey: "run-1" })
    // Sin finish: el intento queda reservado (score 0) y cuenta.
    const state = await getRunnerDayState("user:1", DATE)
    assert.equal(state.used, 1)
    assert.equal(state.best, 0)
  })

  it("finishes a reserved attempt with the score and updates the ranking", async () => {
    await startRunnerAttempt({ playerKey: "user:1", player: "gonzalo.ramirez@grupokelsoft", playDate: DATE, runKey: "run-1" })
    const ranking = await finishRunnerAttempt({
      playerKey: "user:1",
      player: "gonzalo.ramirez@grupokelsoft",
      playDate: DATE,
      runKey: "run-1",
      score: 321,
    })
    assert.equal(ranking.top[0].player, "Gonzalo Ramirez")
    assert.equal(ranking.top[0].score, 321)
    const state = await getRunnerDayState("user:1", DATE)
    assert.equal(state.used, 1)
    assert.equal(state.best, 321)
  })

  it("does not put 0-score reservations in the ranking", async () => {
    await startRunnerAttempt({ playerKey: "user:1", player: "Gonzalo", playDate: DATE, runKey: "run-1" })
    const ranking = await getRunnerRanking("user:1")
    assert.equal(ranking.top.length, 0)
    assert.equal(ranking.total, 0)
    assert.equal(ranking.me, null)
  })
})
