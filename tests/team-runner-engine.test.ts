import assert from "node:assert/strict"
import { describe, it } from "node:test"

import type { Dino } from "@/components/feature/team-runner/game/Dino"
import { Game } from "@/components/feature/team-runner/game/Game"
import type { ObstacleManager } from "@/components/feature/team-runner/game/ObstacleManager"
import { DEFAULT_CONFIG, RUNNER_TUNING, type BossLevel } from "@/components/feature/team-runner/game/config"
import { RUNNER_BODY } from "@/components/feature/team-runner/game/lane"
import { SmallCactus } from "@/components/feature/team-runner/game/obstacles/CactusObstacle"

function withGame(
  run: (game: Game, engine: {
    dino: Dino
    obstacleManager: ObstacleManager
    update(): void
    draw(substep?: number): void
    checkCollisions(): void
  }, frame: FrameRequestCallback) => void,
  onBossLevel?: (level: BossLevel | null) => void,
  reducedMotion = true,
) {
  let tick: FrameRequestCallback = () => {}
  const overrides = {
    document: new EventTarget(),
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => { tick = callback; return 1 },
    cancelAnimationFrame: () => {},
  }
  const oldGlobals = Object.keys(overrides).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }

  try {
    const canvas = { width: 800, height: 300, offsetWidth: 800, getContext: () => ctx }
    const ctx = new Proxy({ canvas, createLinearGradient: () => ({ addColorStop() {} }) }, {
      get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
    })
    const game = new Game(
      canvas as unknown as HTMLCanvasElement,
      { current: DEFAULT_CONFIG },
      () => {},
      () => {},
      { muted: true, reducedMotion, onBossLevel },
    )
    try {
      game.start()
      game.begin()
      run(game, game as unknown as Parameters<typeof run>[1], (timestamp) => tick(timestamp))
    } finally {
      game.destroy()
    }
  } finally {
    for (const [key, descriptor] of oldGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}

describe("team runner engine transitions", () => {
  it("presents each refresh through 144 Hz while keeping simulation at 60 Hz", () => {
    for (const hz of [60, 75, 90, 120, 144, 165, 180, 240]) {
      withGame((game, engine, frame) => {
        const positions: number[] = []
        // El score en este test funciona como reloj: no sumar bonus al pasar obstáculos.
        engine.obstacleManager.onClear = undefined
        engine.draw = (fraction = 0) => positions.push(game.score / RUNNER_TUNING.scorePerFrame + fraction)
        engine.checkCollisions = () => {}
        for (let i = 0; i <= 2 * hz; i++) frame(i * 1000 / hz)
        const paints = hz > 144 ? hz : 2 * hz
        assert.equal(positions.length, paints + 1)
        for (let i = 0; i <= paints; i++) {
          assert.ok(Math.abs(positions[i] - i * 120 / paints) < 1e-8, `${hz} Hz: paint ${i}`)
        }
        assert.ok(Math.abs(game.score - 120 * RUNNER_TUNING.scorePerFrame) < 1e-9)
      }, undefined, false)
    }
  })

  it("moves the same obstacle continuously across fractional render steps", () => {
    for (const hz of [60, 75, 90, 120, 144, 165, 180, 240]) {
      withGame((_game, engine, frame) => {
        const obstacle = new SmallCactus(750, engine.dino.y + engine.dino.h)
        const samples: number[] = []
        obstacle.draw = (_ctx, ahead = 0) => { samples.push(obstacle.x - ahead) }
        engine.obstacleManager.obstacles.push(obstacle)
        for (let i = 0; i <= hz / 2; i++) frame(1000 * i / hz)
        const expected = RUNNER_TUNING.startSpeed * 60 / hz * (hz > 144 ? 2 : 1)
        assert.ok(samples.length > 15)
        for (let i = 1; i < samples.length; i++) {
          const distance = samples[i - 1] - samples[i]
          assert.ok(Math.abs(distance - expected) < 0.1, `${hz} Hz: ${distance} px`)
        }
      }, undefined, false)
    }
  })

  it("does not rewind the scene or fast-forward gameplay after a browser stall", () => {
    withGame((game, engine, frame) => {
      const poses: number[] = []
      engine.draw = (fraction = 0) => poses.push(fraction)
      frame(0)
      frame(1000 / 120)
      frame(2000)
      assert.equal(game.score, 0)
      assert.deepEqual(poses, [0, 0.5, 0.5])
      frame(2000 + 1000 / 120)
      assert.equal(game.score, RUNNER_TUNING.scorePerFrame)
    }, undefined, false)
  })

  it("simulates at 60 Hz and renders no more than 60 FPS with reduced motion", () => {
    for (const hz of [24, 30, 60, 90, 120, 144, 240]) {
      withGame((game, engine, frame) => {
        let paints = 0
        engine.draw = () => { paints++ }
        frame(0)
        paints = 0
        for (let index = 1; index <= hz; index++) frame(index * 1000 / hz)
        assert.ok(Math.abs(game.score - 60 * RUNNER_TUNING.scorePerFrame) < 1e-9)
        assert.equal(paints, Math.min(60, hz), `${hz} Hz`)
      })
    }
  })

  it("passes the fractional simulation remainder to paints on uneven refresh slots", () => {
    withGame((game, engine, frame) => {
      const drawn: number[] = []
      engine.draw = (substep = 0) => drawn.push(substep)
      for (let i = 0; i <= 3; i++) frame(i * 1000 / 144)
      assert.equal(game.score, RUNNER_TUNING.scorePerFrame)
      assert.equal(drawn.length, 2)
      assert.ok(Math.abs(drawn[1] - 0.25) < 1e-9)
    })
  })

  it("accepts one jump within six steps of landing, never a midair double jump", () => {
    withGame((_game, engine) => {
      engine.checkCollisions = () => {}
      const press = () => document.dispatchEvent(Object.assign(new Event("keydown"), { code: "Space" }))
      press()
      for (let i = 0; i < 31; i++) engine.update()
      press()
      assert.ok(engine.dino.vy > 0)
      for (let i = 0; i < 6; i++) engine.update()
      assert.equal(engine.dino.grounded, false)
      assert.ok(engine.dino.vy < 0)
      for (let i = 0; i < 37; i++) engine.update()
      assert.equal(engine.dino.grounded, true)
    })
  })

  it("discards expired, repeated, paused or crouch-cancelled jump requests", () => {
    for (const reason of ["expired", "repeat", "pause", "crouch"]) {
      withGame((game, engine) => {
        const key = (code: string, repeat = false) =>
          document.dispatchEvent(Object.assign(new Event("keydown"), { code, repeat }))
        key("Space")
        const elapsed = reason === "expired" ? 30 : 34
        for (let i = 0; i < elapsed; i++) engine.update()
        key("ArrowUp", reason === "repeat")
        if (reason === "pause") {
          game.pause()
          game.resume()
        } else if (reason === "crouch") {
          key("ArrowDown")
          document.dispatchEvent(Object.assign(new Event("keyup"), { code: "ArrowDown" }))
        }
        for (let i = elapsed; i < 38; i++) engine.update()
        assert.equal(engine.dino.grounded, true, reason)
      })
    }
  })

  it("kills the player on the first collision (no shield)", () => {
    withGame((game, engine) => {
      const groundY = engine.dino.y + engine.dino.h
      const parcel = new SmallCactus(0, groundY)
      parcel.x = RUNNER_BODY.x - parcel.w + 3
      engine.obstacleManager.obstacles.push(parcel)
      engine.update()
      const passive = RUNNER_TUNING.scorePerFrame
      assert.equal(game.score, passive + RUNNER_TUNING.obstacleClearBonus)

      const collision = new SmallCactus(RUNNER_BODY.x, groundY)
      engine.obstacleManager.obstacles.push(collision)
      engine.update()
      assert.equal(game.state, "gameover")
    })
  })

  it("drains the ordinary lane first, then offers four bosses once with a breather", () => {
    let frame = 0
    const transitions: Array<{ frame: number; level: number | null }> = []
    withGame((game, engine) => {
      const gameState = () => game.state
      // The lane simulator exercises collisions; this test advances the actual
      // Game orchestration independently of player inputs.
      engine.checkCollisions = () => {}
      engine.obstacleManager.obstacles.push(new SmallCactus(500, engine.dino.y + engine.dino.h))
      game.score = RUNNER_TUNING.bossEvery - 0.1
      engine.update()
      assert.equal(gameState(), "running")
      assert.equal(transitions.length, 0)

      for (frame = 1; frame < 70; frame++) {
        engine.update()
        if (gameState() === "boss") break
      }
      assert.equal(game.state, "boss")
      assert.equal(engine.obstacleManager.hasPendingHazards, false)

      game.pause()
      assert.equal(game.state, "paused")
      game.resume()
      assert.equal(game.state, "boss")

      game.score = 3000
      for (; frame < 5000; frame++) engine.update()
      assert.deepEqual(transitions.map(({ level }) => level), [1, null, 2, null, 3, null, 4, null])
      for (let i = 2; i < transitions.length; i += 2) {
        assert.ok(transitions[i].frame - transitions[i - 1].frame >= 180)
      }
      assert.equal(game.state, "running")
    }, (level) => transitions.push({ frame, level: level?.level ?? null }))
  })
})
