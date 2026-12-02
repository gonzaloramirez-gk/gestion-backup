import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { RUNNER_TUNING, difficultyAt } from "@/components/feature/team-runner/game/config"
import { RUNNER_BODY, trackSpeed } from "@/components/feature/team-runner/game/lane"

describe("team runner difficulty curve", () => {
  it("starts at the base speed and reaches the cap at the tuning score", () => {
    const start = difficultyAt(0)
    const cap = difficultyAt(RUNNER_TUNING.difficultyScore)
    assert.equal(start.speed, RUNNER_TUNING.startSpeed)
    assert.equal(cap.speed, RUNNER_TUNING.maxSpeed)
    assert.equal(start.spawnMin, RUNNER_TUNING.startSpawnMin)
    assert.equal(start.spawnMax, RUNNER_TUNING.startSpawnMax)
    assert.equal(cap.spawnMin, RUNNER_TUNING.endSpawnMin)
    assert.equal(cap.spawnMax, RUNNER_TUNING.endSpawnMax)
    assert.equal(start.pairChance, RUNNER_TUNING.startPairChance)
    assert.equal(cap.pairChance, RUNNER_TUNING.endPairChance)
  })

  it("never goes backwards and clamps above the cap", () => {
    const scores = [0, 100, 250, 400, 550, 700, 1200]
    let previousSpeed = 0
    let previousSpawn = Number.POSITIVE_INFINITY
    let previousPairChance = 0
    for (const score of scores) {
      const curve = difficultyAt(score)
      assert.ok(curve.speed >= previousSpeed)
      assert.ok(curve.spawnMin <= previousSpawn)
      assert.ok(curve.pairChance >= previousPairChance)
      previousSpeed = curve.speed
      previousSpawn = curve.spawnMin
      previousPairChance = curve.pairChance
    }
    assert.deepEqual(difficultyAt(4000), difficultyAt(RUNNER_TUNING.difficultyScore))
  })

  it("keeps runs short: boss every 800 points and 0.35 points per frame", () => {
    assert.equal(RUNNER_TUNING.bossEvery, 800)
    assert.equal(RUNNER_TUNING.scorePerFrame, 0.35)
    assert.equal(RUNNER_TUNING.obstacleClearBonus, 1)
  })

  it("reserves 18 visible frames at the speed cap on a narrow track", () => {
    const width = 320
    const visible = width - RUNNER_BODY.x - RUNNER_BODY.w
    assert.ok(visible / trackSpeed(4000, width) >= 18)
    assert.equal(trackSpeed(4000, 800), RUNNER_TUNING.maxSpeed)
  })
})
