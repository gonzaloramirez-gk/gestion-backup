import assert from "node:assert/strict"
import { it } from "node:test"

import { ObstacleManager } from "@/components/feature/team-runner/game/ObstacleManager"
import { DEFAULT_CONFIG } from "@/components/feature/team-runner/game/config"
import { HAZARDS } from "@/components/feature/team-runner/game/hazards"
import type { Obstacle } from "@/components/feature/team-runner/game/obstacles/Obstacle"
import { createRng } from "@/components/feature/team-runner/game/rng"

it("rotates Christmas art per spawn, not per frame or boss attack", (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "Image")
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "Image", original)
    else Reflect.deleteProperty(globalThis, "Image")
  })
  class ReadyImage {
    complete = true
    naturalWidth = 100
    src = ""
  }
  Object.defineProperty(globalThis, "Image", { configurable: true, value: ReadyImage })
  const manager = new ObstacleManager({ width: 900, height: 300 }, { current: DEFAULT_CONFIG }, createRng(123))
  let sprite = ""
  const ctx = {
    drawImage(image: ReadyImage) { sprite = image.src.split("/").at(-1)! },
  } as unknown as CanvasRenderingContext2D
  const seen = new Map<Obstacle, string>()
  const wide: string[] = []
  const tall: string[] = []
  for (let frame = 0; frame < 15000 && (wide.length < 4 || tall.length < 4); frame++) {
    manager.update({ speed: 15, timeScale: 1, score: 500 })
    for (const obstacle of manager.obstacles) {
      obstacle.draw(ctx)
      if (seen.has(obstacle)) {
        assert.equal(sprite, seen.get(obstacle))
      } else {
        seen.set(obstacle, sprite)
        if (obstacle.w === 76 && obstacle.h === 44) wide.push(sprite)
        if (obstacle.w === 52 && obstacle.h === 72) tall.push(sprite)
      }
    }
  }
  assert.deepEqual(wide.slice(0, 4), ["reindeer.webp", "presents.webp", "feast.webp", "reindeer.webp"])
  assert.deepEqual(tall.slice(0, 4), ["santa.webp", "tree.webp", "gift.webp", "santa.webp"])
  for (const kind of ["cart", "stack", "banned", "package"] as const) {
    HAZARDS[kind].create(0, 260).draw(ctx)
    assert.equal(sprite, `${kind}.png`)
  }
})
