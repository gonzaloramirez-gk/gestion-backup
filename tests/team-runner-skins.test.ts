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

it("narrows each regular collision to the opaque pixels of its own sprite", async () => {
  const sharp = (await import("sharp")).default
  const entries = [
    ["drone.png", HAZARDS["drone-high"].create(0, 260)],
    ["arm.png", HAZARDS.arm.create(0, 260)],
    ["banned.png", HAZARDS.banned.create(0, 260)],
    ["package.png", HAZARDS.package.create(0, 260)],
    ["stack.png", HAZARDS.stack.create(0, 260)],
    ["cart.png", HAZARDS.cart.create(0, 260)],
    ...(["tree.webp", "santa.webp", "gift.webp"] as const).map(name => [name, HAZARDS.stack.create(0, 260, name)] as const),
    ...(["reindeer.webp", "presents.webp", "feast.webp"] as const).map(name => [name, HAZARDS.cart.create(0, 260, name)] as const),
  ] as const
  for (const [name, hazard] of entries) {
    const alpha = await sharp(`public/team-runner/obstacles/${name}`)
      .resize(32, 32, { fit: "fill" }).extractChannel("alpha").raw().toBuffer()
    for (let row = 0; row < 32; row++) {
      for (let col = 0; col < 32; col++) {
        // After lateral forgiveness, this probe fits inside exactly one cell.
        const probe = {
          x: hazard.x + (col + 0.25) * hazard.w / 32 - 16,
          y: hazard.y + (row + 0.25) * hazard.h / 32,
          w: 32 + hazard.w / 64,
          h: hazard.h / 64,
        }
        assert.equal(hazard.hits(probe), alpha[row * 32 + col] >= 128, `${name} cell ${col},${row}`)
      }
    }
  }
})

it("allows a close shave under empty corners, but still requires ducking under each overhead", () => {
  for (const key of ["drone-high", "arm", "banned"] as const) {
    for (const ground of [140, 260]) {
      const hazard = HAZARDS[key].create(100, ground)
      const centered = { x: hazard.x + hazard.w / 2 - 26, y: ground - 64, w: 52, h: 64 }
      assert.equal(hazard.hits(centered), true, key)
      assert.equal(hazard.hits({ ...centered, y: ground - 38, h: 38 }), false, key)
      assert.equal(hazard.hits({ ...centered, x: hazard.x + hazard.w - 17 }), false, key)
    }
  }
})

it("cannot skip an overhead between ticks at maximum speed", () => {
  const player = { x: 60, y: 196, w: 52, h: 64 }
  const speed = 36
  for (const key of ["drone-high", "arm", "banned"] as const) {
    const hazard = HAZARDS[key].create(0, 260)
    for (let phase = 0; phase < speed * 10; phase++) {
      let hit = false
      for (hazard.x = 144 + phase / 10; hazard.x > -hazard.w; hazard.x -= speed) {
        hit ||= hazard.hits(player, speed)
        assert.equal(hazard.hits({ ...player, y: 222, h: 38 }, speed), false)
      }
      assert.equal(hit, true, `${key}, phase ${phase}`)
    }
  }
})
