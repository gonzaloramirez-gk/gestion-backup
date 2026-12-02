import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"

import { SoundManager } from "@/components/feature/team-runner/game/SoundManager"

function audioHarness(t: TestContext) {
  class Param {
    value = 1
    events: [string, number, number][] = []
    setValueAtTime(value: number, at: number) { this.events.push(["set", value, at]) }
    linearRampToValueAtTime(value: number, at: number) { this.events.push(["ramp", value, at]) }
    setTargetAtTime(value: number, at: number) { this.events.push(["target", value, at]) }
  }

  class Gain {
    gain = new Param()
    output: unknown
    connect(output: unknown) { this.output = output }
    disconnect() { this.output = undefined }
  }

  class Oscillator {
    type = "sine"
    started = 0
    stopped = 0
    frequency = new Param()
    output?: Gain
    connect(output: Gain) { this.output = output }
    disconnect() { this.output = undefined }
    start(at: number) { this.started = at }
    stop(at: number) { this.stopped = at }
  }

  const contexts: Context[] = []
  class Context {
    currentTime = 12
    state = "suspended"
    destination = {}
    tones: Oscillator[] = []
    gains: Gain[] = []
    constructor() { contexts.push(this) }
    createGain() { const gain = new Gain(); this.gains.push(gain); return gain }
    createOscillator() { const note = new Oscillator(); this.tones.push(note); return note }
    async resume() { this.state = "running" }
    async close() { this.state = "closed" }
  }

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "AudioContext")
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: Context })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "AudioContext", descriptor)
    else Reflect.deleteProperty(globalThis, "AudioContext")
  })
  return contexts
}

describe("team runner sound design", () => {
  it("starts input cues immediately with a soft attack and a quiet mix", (t) => {
    const contexts = audioHarness(t)
    const sound = new SoundManager()
    sound.prime()
    sound.jump()
    sound.land()
    const [audio] = contexts
    const [jump, land] = audio.tones
    assert.equal(contexts.length, 1)
    assert.equal(audio.state, "running")
    assert.equal(jump.started, audio.currentTime)
    assert.equal(land.started, audio.currentTime)
    assert.ok(jump.stopped - jump.started > 0.12)
    assert.ok(land.stopped - land.started > 0.08)
    assert.ok(audio.gains[0].gain.value <= 0.3)
    assert.equal(jump.output?.output, audio.gains[0])
    const envelope = jump.output!.gain.events
    assert.deepEqual(envelope[0], ["set", 0, audio.currentTime])
    assert.equal(envelope[1][0], "ramp")
    assert.ok(envelope[1][2] - audio.currentTime <= 0.02)
    assert.deepEqual(envelope[2], ["ramp", 0, jump.stopped])
  })

  it("keeps slow cues mellow, handles mute on the bus and closes the context", (t) => {
    const contexts = audioHarness(t)
    const sound = new SoundManager()
    sound.setMuted(true)
    sound.prime()
    sound.jump()
    assert.equal(contexts.length, 0)

    sound.setMuted(false)
    sound.gameOver()
    sound.bossArrive()
    sound.milestone()
    sound.bossDefeat()
    const [audio] = contexts
    assert.ok(audio.tones.length > 0)
    assert.ok(audio.tones.every((tone) => tone.type === "sine" || tone.type === "triangle"))
    assert.ok(audio.tones.at(-1)!.started - audio.currentTime >= 0.38)
    const before = audio.tones.length
    sound.setMuted(true)
    assert.deepEqual(audio.gains[0].gain.events.at(-1), ["target", 0, audio.currentTime])
    sound.land()
    assert.equal(audio.tones.length, before)
    sound.destroy()
    assert.equal(audio.state, "closed")
  })
})
