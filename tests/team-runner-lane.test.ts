import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { BossManager } from "@/components/feature/team-runner/game/BossManager"
import { Dino } from "@/components/feature/team-runner/game/Dino"
import { ObstacleManager } from "@/components/feature/team-runner/game/ObstacleManager"
import type { ParticleSystem } from "@/components/feature/team-runner/game/ParticleSystem"
import { BOSS_LEVELS, DEFAULT_CONFIG, RUNNER_TUNING, type Difficulty } from "@/components/feature/team-runner/game/config"
import { HAZARDS } from "@/components/feature/team-runner/game/hazards"
import { RUNNER_BODY, hitsRunner, trackSpeed, type TrackStep } from "@/components/feature/team-runner/game/lane"
import type { Obstacle } from "@/components/feature/team-runner/game/obstacles/Obstacle"
import { createRng } from "@/components/feature/team-runner/game/rng"
import type { Bounds } from "@/components/feature/team-runner/game/utils"

function recordWindows(
  width: number,
  startingScore: number,
  update: (step: TrackStep) => Obstacle[],
  frameCount: number,
) {
  const contactPlane = { x: RUNNER_BODY.x, w: RUNNER_BODY.w, y: -1000, h: 2000 }
  const windows = new Map<Obstacle, { start: number; visible: number; bounds: Bounds[] }>()
  const seen = new WeakMap<Obstacle, number>()
  const timeScales: number[] = []
  let score = startingScore
  for (let frame = 0; frame < frameCount; frame++) {
    // Exercise both activating and expiring slow motion during a jump.
    const timeScale = frame % 200 < 55 ? 0.5 : 1
    const step = { score, speed: trackSpeed(score, width), timeScale }
    score += 2 * RUNNER_TUNING.scorePerFrame
    timeScales.push(timeScale)
    for (const obstacle of update(step)) {
      const bounds = obstacle.getBounds()
      if (bounds.x < width && !seen.has(obstacle)) seen.set(obstacle, frame)
      if (!hitsRunner(contactPlane, bounds)) continue
      const window = windows.get(obstacle) ?? { start: frame, visible: seen.get(obstacle)!, bounds: [] }
      window.bounds.push(bounds)
      windows.set(obstacle, window)
    }
  }
  return { windows: [...windows.values()], timeScales }
}

function assertPlayable(
  timeline: ReturnType<typeof recordWindows>,
  groundY: number,
  difficulty: Difficulty,
  context: string,
) {
  const config = { current: { ...DEFAULT_CONFIG, difficulty } }
  const groups: { start: number; end: number; visible: number; overhead: boolean; byFrame: Bounds[][] }[] = []
  for (const { start, visible, bounds } of timeline.windows) {
    const end = start + bounds.length - 1
    const overhead = bounds[0].y + bounds[0].h === groundY - 62
    const previous = groups.at(-1)
    if (previous && start <= previous.end + 1) {
      assert.equal(previous.overhead, overhead, `${context}: opposing obstacles overlap`)
      previous.end = Math.max(previous.end, end)
      previous.visible = Math.max(previous.visible, visible)
      bounds.forEach((bound, i) => (previous.byFrame[start - previous.start + i] ??= []).push(bound))
    } else {
      groups.push({ start, end, visible, overhead, byFrame: bounds.map((bound) => [bound]) })
    }
  }
  let nextAction = 0
  let previous = ""
  for (const { start, end, visible, overhead, byFrame } of groups) {
    if (end + 98 >= timeline.timeScales.length) continue // allow the full slow-motion landing tail
    assert.ok(start >= nextAction, `${context}: overlapping actions at frame ${start}`)

    // Duck with feet on the floor. Jump by finding a real launch frame whose
    // discrete trajectory clears the whole horizontal contact window.
    if (overhead) {
      const dino = new Dino(groundY, config)
      dino.setCrouching(true)
      assert.ok(byFrame.flat().every((bound) => !hitsRunner(dino.getBounds(), bound)), context)
      nextAction = end + 1
      previous = `duck at ${start}-${end}`
      continue
    }

    let landing: number | undefined
    for (let launch = Math.max(nextAction, visible); launch <= start; launch++) {
      const dino = new Dino(groundY, config)
      assert.equal(dino.jump(), true)
      for (let frame = launch; frame < timeline.timeScales.length; frame++) {
        dino.update(timeline.timeScales[frame])
        if (frame >= start && frame <= end
          && byFrame[frame - start].some((bound) => hitsRunner(dino.getBounds(), bound))) break
        if (frame >= end && dino.grounded) {
          landing = frame
          break
        }
      }
      if (landing !== undefined) break
    }
    assert.ok(landing !== undefined, `${context}: no safe jump for ${JSON.stringify(byFrame[0])} at ${start}-${end}; ready ${nextAction}; prev ${previous}`)
    nextAction = landing + 1
    previous = `jump at ${start}-${end}; landing ${landing}`
  }
}

describe("team runner hazard lane", () => {
  it("keeps the impact pose and freezes interpolation when a jump or crouch hits", () => {
    for (const pose of ["jump", "crouch"] as const) {
      const dino = new Dino(260, { current: DEFAULT_CONFIG })
      const sprite = { complete: true, naturalWidth: 300, naturalHeight: 425 }
      Object.assign(dino, { sprites: { [pose]: sprite } })
      if (pose === "jump") dino.jump()
      else dino.setCrouching(true)
      dino.update()
      const draws: unknown[][] = []
      const ctx = { drawImage: (...args: unknown[]) => draws.push(args) } as unknown as CanvasRenderingContext2D
      dino.draw(ctx)
      dino.state = "hit"
      dino.draw(ctx, 0.9)
      assert.equal(draws[0][0], sprite)
      assert.deepEqual(draws[1], draws[0])
    }
  })

  it("ducks the fallback drawing to the same grounded height before sprites load", () => {
    const dino = new Dino(260, { current: DEFAULT_CONFIG })
    dino.setCrouching(true)
    const scales: number[] = []
    const ctx = new Proxy({ scale: (_x: number, y: number) => scales.push(y) }, {
      get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
    }) as unknown as CanvasRenderingContext2D
    dino.draw(ctx)
    assert.deepEqual(scales, [dino.getBounds().h / dino.h])
  })

  it("checks the actual small overhead overlap without compromising duck clearance", () => {
    for (const groundY of [140, 260]) {
      const dino = new Dino(groundY, { current: DEFAULT_CONFIG })
      for (const key of ["arm", "banned", "drone-high"] as const) {
        const obstacle = HAZARDS[key].create(RUNNER_BODY.x, groundY)
        assert.ok(obstacle.y >= 0)
        assert.equal(hitsRunner(dino.getBounds(), obstacle.getBounds()), true)
        dino.setCrouching(true)
        assert.equal(hitsRunner(dino.getBounds(), obstacle.getBounds()), false)
        dino.setCrouching(false)
      }
    }
  })

  it("keeps jump motion identical over equal traveled time during slow motion", () => {
    const config = { current: DEFAULT_CONFIG }
    const normal = new Dino(260, config)
    const slow = new Dino(260, config)
    normal.jump()
    slow.jump()
    for (let frame = 0; frame < 40; frame++) {
      normal.update()
      slow.update(0.5)
      slow.update(0.5)
      assert.ok(Math.abs(normal.y - slow.y) < 1e-9)
      assert.equal(normal.grounded, slow.grounded)
    }
  })

  it("starts pressure early and produces more encounters as the score climbs", () => {
    const width = 800
    const canvas = { width, height: 256 } as HTMLCanvasElement
    const counts = [0, 850, 2400].map((startingScore) => {
      const manager = new ObstacleManager(canvas, { current: DEFAULT_CONFIG }, createRng(173))
      let cleared = 0
      let firstSpawn: number | undefined
      manager.onClear = () => { cleared++ }
      for (let frame = 1; frame <= 3600; frame++) {
        const score = startingScore + frame * RUNNER_TUNING.scorePerFrame + cleared * RUNNER_TUNING.obstacleClearBonus
        manager.update({ score, speed: trackSpeed(score, width), timeScale: 1 })
        if (manager.obstacles.length > 0) firstSpawn ??= frame
      }
      assert.ok(firstSpawn !== undefined && firstSpawn <= RUNNER_TUNING.firstSpawnMax)
      return cleared
    })
    assert.ok(counts[0] >= 65, `opening obstacle density: ${counts[0]}/min`)
    assert.ok(counts[0] < counts[1] && counts[1] < counts[2], `density by score: ${counts}`)
  })

  it("leaves real escape paths for sampled seeded tracks across scores, widths and physics", () => {
    for (const width of [320, 375, 800, 1600]) {
      const canvas = { width, height: Math.max(180, Math.floor(width * 0.32)) } as HTMLCanvasElement
      for (const score of [0, 850, 2200, 4000]) {
        for (const seed of [1, 2, 17, 131, 421, 798]) {
          const manager = new ObstacleManager(canvas, { current: DEFAULT_CONFIG }, createRng(seed))
          const timeline = recordWindows(width, score, (step) => {
            manager.update(step)
            return manager.obstacles
          }, 3000)
          assert.ok(timeline.windows.length > 12)
          for (const difficulty of ["easy", "medium", "hard"] as const) {
            assertPlayable(timeline, canvas.height - 40, difficulty, `normal: ${width}/${score}/${seed}/${difficulty}`)
          }
        }
      }
    }
  })

  it("leaves real escape paths in every boss script on narrow and wide tracks", () => {
    const particles = { bossBurst: () => {}, powerUpCollect: () => {} } as unknown as ParticleSystem
    for (const width of [320, 800, 1600]) {
      const canvas = { width, height: Math.max(180, Math.floor(width * 0.32)) } as HTMLCanvasElement
      for (const level of BOSS_LEVELS) {
        const manager = new BossManager(canvas, particles)
        manager.startBoss(level)
        const timeline = recordWindows(width, level.level * RUNNER_TUNING.bossEvery, (step) => {
          manager.update(step)
          return manager.activeHazards
        }, 1400)
        assert.equal(timeline.windows.length, level.attacks.length)
        for (const difficulty of ["easy", "medium", "hard"] as const) {
          assertPlayable(timeline, canvas.height - 40, difficulty, `boss: ${level.level}/${width}/${difficulty}`)
        }
      }
    }
  })
})
