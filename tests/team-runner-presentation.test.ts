import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { DayNightCycle } from "@/components/feature/team-runner/game/DayNightCycle"
import { Dino } from "@/components/feature/team-runner/game/Dino"
import { Ground } from "@/components/feature/team-runner/game/Ground"
import { ParticleSystem } from "@/components/feature/team-runner/game/ParticleSystem"
import { DEFAULT_CONFIG, RUNNER_TUNING } from "@/components/feature/team-runner/game/config"

describe("team runner presentation", () => {
  it("keeps the track marks moving with the lane across a wrap and fractional paint", () => {
    const ground = new Ground({ width: 800, height: 256 } as HTMLCanvasElement)
    const context = {
      lineDashOffset: 0, pattern: [] as number[],
      fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
      setLineDash(dash: number[]) { if (dash.length) this.pattern = dash },
    }
    const ctx = context as unknown as CanvasRenderingContext2D
    ground.draw(ctx)
    const period = context.pattern.reduce((a, b) => a + b, 0)
    assert.ok(period > RUNNER_TUNING.maxSpeed * 2.5 * 2)
    for (let i = 1; i <= 60; i++) {
      ground.update(RUNNER_TUNING.maxSpeed)
      ground.draw(ctx, RUNNER_TUNING.maxSpeed / 2)
      assert.equal(context.lineDashOffset || 0, -(((i + 0.5) * RUNNER_TUNING.maxSpeed) % period) || 0)
    }
  })

  it("projects the jump paint forward without changing the simulated hitbox", () => {
    const dino = new Dino(216, { current: DEFAULT_CONFIG })
    const shifts: number[][] = []
    const ctx = new Proxy({ translate: (x: number, y: number) => shifts.push([x, y]) }, {
      get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
    }) as unknown as CanvasRenderingContext2D
    assert.equal(dino.jump(), true)
    const before = dino.getBounds()
    dino.draw(ctx, 0.5)
    assert.deepEqual(dino.getBounds(), before)
    dino.update(0.5)
    assert.ok(Math.abs(shifts[0][1] - (dino.y - before.y)) < 1e-9)
    assert.ok(shifts[0][1] < 0)
  })

  it("cycles the preloaded running poses at roughly 12 to 20 per second", (t) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Image")
    class ReadyImage {
      src = ""
      complete = true
      naturalWidth = 300
      naturalHeight = 425
    }
    Object.defineProperty(globalThis, "Image", { configurable: true, value: ReadyImage })
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, "Image", descriptor)
      else Reflect.deleteProperty(globalThis, "Image")
    })
    const countChanges = (speed: number) => {
      const painted: string[] = []
      const ctx = { drawImage: (image: ReadyImage) => painted.push(image.src) } as unknown as CanvasRenderingContext2D
      const dino = new Dino(216, { current: DEFAULT_CONFIG })
      dino.draw(ctx)
      for (let i = 0; i < 60; i++) {
        dino.update(1, speed)
        dino.draw(ctx)
      }
      return painted.slice(1).filter((src, i) => src !== painted[i]).length
    }
    assert.ok([11, 12].includes(countChanges(RUNNER_TUNING.startSpeed)))
    assert.ok([19, 20].includes(countChanges(RUNNER_TUNING.maxSpeed)))
  })

  it("reuses the sky gradient in a stable phase and invalidates it on transition and resize", () => {
    const sky = new DayNightCycle({ width: 800, height: 256 } as HTMLCanvasElement)
    let gradients = 0
    const ctx = {
      createLinearGradient: () => { gradients++; return { addColorStop() {} } },
      fillRect() {},
    } as unknown as CanvasRenderingContext2D
    for (let i = 0; i < 700; i++) {
      sky.drawBackground(ctx)
      sky.update()
    }
    assert.equal(gradients, 1)
    assert.equal(sky.nightAmount, 0)
    sky.update()
    sky.drawBackground(ctx)
    assert.equal(gradients, 2)
    sky.resize()
    sky.drawBackground(ctx)
    assert.equal(gradients, 3)
  })

  it("does not accumulate invisible particles in reduced-motion mode", () => {
    const particles = new ParticleSystem(false)
    particles.dustPuff(0, 0)
    particles.bossBurst(1, 1)
    assert.equal(particles.count, 0)
  })
})
