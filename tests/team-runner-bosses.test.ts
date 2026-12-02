import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { BOSS_LEVELS } from "@/components/feature/team-runner/game/config"
import { BossManager } from "@/components/feature/team-runner/game/BossManager"
import type { ParticleSystem } from "@/components/feature/team-runner/game/ParticleSystem"

const particles = {
  bossBurst: () => undefined,
  powerUpCollect: () => undefined,
} as unknown as ParticleSystem

describe("team runner bosses", () => {
  it("has distinct, progressively longer scripts, faster windups, and larger rewards", () => {
    assert.deepEqual(BOSS_LEVELS.map(({ level }) => level), [1, 2, 3, 4])
    assert.equal(new Set(BOSS_LEVELS.map(({ attacks }) => attacks.join(","))).size, BOSS_LEVELS.length)
    for (let i = 1; i < BOSS_LEVELS.length; i++) {
      const previous = BOSS_LEVELS[i - 1]
      const current = BOSS_LEVELS[i]
      assert.ok(current.bonus > previous.bonus)
      assert.ok(current.attacks.length > previous.attacks.length)
      assert.ok(current.windup < previous.windup)
    }
  })

  it("rewards each boss once, after the final attack passes and the boss exits", () => {
    for (const level of BOSS_LEVELS) {
      const canvas = { width: 800, height: 300 } as HTMLCanvasElement
      const boss = new BossManager(canvas, particles)
      const rewards: number[] = []
      boss.onBossDefeat = (bonus) => rewards.push(bonus)
      boss.startBoss(level)

      const phases = new Set<string>()
      let attackCount = 0
      for (let i = 0; boss.isActive && i < 4000; i++) {
        const state = boss.currentBoss!
        phases.add(state.phase)
        attackCount = Math.max(attackCount, state.nextAttack)
        if (state.phase === "entry") assert.equal(boss.activeHazards.length, 0)
        if (state.phase === "exit") assert.equal(state.cleared, level.attacks.length)
        assert.deepEqual(rewards, [])
        boss.update({ speed: 10, score: 800, timeScale: 0.5 })
      }

      assert.deepEqual([...phases], ["entry", "windup", "drain", "exit"])
      assert.equal(attackCount, level.attacks.length)
      assert.equal(boss.isActive, false)
      boss.update({ speed: 10, score: 800, timeScale: 1 })
      assert.deepEqual(rewards, [level.bonus])
      assert.deepEqual(boss.activeHazards, [])
    }
  })
})
