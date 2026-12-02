import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { BOSS_LEVELS, bossLevelForScore } from "@/components/feature/team-runner/game/config"
import { BossManager } from "@/components/feature/team-runner/game/BossManager"
import type { ParticleSystem } from "@/components/feature/team-runner/game/ParticleSystem"
import {
  HangingBarrierObstacle,
  LaserGateObstacle,
} from "@/components/feature/team-runner/game/obstacles/CrouchObstacle"

function bossHarness() {
  const canvas = { width: 800, height: 300 } as HTMLCanvasElement
  const particles = {
    bossBurst: () => undefined,
    powerUpCollect: () => undefined,
  } as unknown as ParticleSystem
  return new BossManager(canvas, particles, () => 0.5)
}

describe("team runner bosses", () => {
  it("unlocks one boss level every 400 points up to level 4", () => {
    assert.equal(bossLevelForScore(0).level, 1)
    assert.equal(bossLevelForScore(399).level, 1)
    assert.equal(bossLevelForScore(400).level, 1)
    assert.equal(bossLevelForScore(800).level, 2)
    assert.equal(bossLevelForScore(1200).level, 3)
    assert.equal(bossLevelForScore(1600).level, 4)
    assert.equal(bossLevelForScore(2400).level, 4)
  })

  it("escalates bonus, duration and attack rate", () => {
    assert.equal(BOSS_LEVELS.length, 4)
    for (let i = 1; i < BOSS_LEVELS.length; i += 1) {
      assert.ok(BOSS_LEVELS[i].bonus > BOSS_LEVELS[i - 1].bonus)
      assert.ok(BOSS_LEVELS[i].surviveFrames > BOSS_LEVELS[i - 1].surviveFrames)
      assert.ok(BOSS_LEVELS[i].attackEvery < BOSS_LEVELS[i - 1].attackEvery)
    }
    assert.equal(BOSS_LEVELS[0].attackEvery, 150)
    assert.equal(BOSS_LEVELS[3].attackEvery, 60)
  })

  it("crouch obstacles leave a gap lower than the standing hitbox", () => {
    const groundY = 200
    const barrier = new HangingBarrierObstacle(100, groundY)
    const laser = new LaserGateObstacle(160, groundY)
    const barrierGap = groundY - (barrier.y + barrier.h)
    const laserGap = groundY - (laser.y + laser.h)
    assert.equal(barrierGap, 62)
    assert.equal(laserGap, 62)
    // El sprite agachado mide ~59.5 px y el hitbox parado 64: 62 deja pasar
    // visualmente al agachado y bloquea al parado.
    assert.ok(barrierGap > 59.5)
    assert.ok(laserGap > 59.5)
    assert.ok(barrierGap < 64)
    assert.ok(laserGap < 64)
  })

  it("summons jump/crouch hazards, faster at higher levels", () => {
    const level1 = bossHarness()
    level1.startBoss(BOSS_LEVELS[0])
    for (let i = 0; i < 30; i += 1) level1.update(10)
    for (let i = 0; i < BOSS_LEVELS[0].attackEvery + 5; i += 1) level1.update(10)
    assert.ok(level1.getHazardBounds().length >= 1)

    const level4 = bossHarness()
    level4.startBoss(BOSS_LEVELS[3])
    for (let i = 0; i < 30; i += 1) level4.update(10)
    for (let i = 0; i < BOSS_LEVELS[3].attackEvery + 5; i += 1) level4.update(10)
    assert.ok(level4.getHazardBounds().length >= 1)
    for (let i = 0; i < BOSS_LEVELS[3].attackEvery; i += 1) level4.update(10)
    assert.ok(level4.getHazardBounds().length >= 1)
  })
})
