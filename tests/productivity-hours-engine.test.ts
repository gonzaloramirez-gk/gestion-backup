/**
 * buildNetGaps + productivity windows — the engine contract (T3).
 *
 * Pinned here:
 * 1. a declared window suppresses the gap it covers (no bache, no net change);
 * 2. a partial cover keeps only the real remainder;
 * 3. meeting + productivity overlapping do NOT subtract the same second twice;
 * 4. absent productivity is byte-identical to the historical behaviour.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { buildNetGaps, type NetGapInput } from "@/lib/domain/seguimiento"

const BASE = Date.UTC(2026, 10, 18, 12, 0, 0) // 2026-11-18 09:00 ART
const MIN = 60_000

/** Two 4-min work blocks with a 30-min gap between them (12:04 → 12:34 UTC). */
function fixture(): NetGapInput[] {
  return [
    { startMs: BASE, endMs: BASE + 4 * MIN },
    { startMs: BASE + 34 * MIN, endMs: BASE + 38 * MIN },
  ]
}

const gapStart = BASE + 4 * MIN
const gapEnd = BASE + 34 * MIN

describe("buildNetGaps — productivity windows", () => {
  it("fully suppresses a gap covered by a declared window", () => {
    const net = buildNetGaps(fixture(), {
      productivity: [{ fromMs: gapStart, toMs: gapEnd }],
    })
    assert.equal(net.counted.length, 0)
    assert.equal(net.netSeconds, 0)
    assert.equal(net.productivityWindows.length, 1)
    assert.equal(net.productivityWindows[0].seconds, 30 * 60)
  })

  it("keeps only the remainder of a partially covered gap", () => {
    const net = buildNetGaps(fixture(), {
      productivity: [{ fromMs: gapStart, toMs: gapStart + 10 * MIN }],
    })
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].seconds, 20 * 60)
    // Meeting parity: the engine reduces SECONDS on the same window instead of
    // reshaping its bounds (that is exactly what `busy` does). The precise
    // sub-ranges live in lib/domain/productivity-hours for callers that need them.
    assert.equal(net.counted[0].fromMs, gapStart)
    assert.equal(net.counted[0].toMs, gapEnd)
  })

  it("does not subtract a second twice when a meeting and a declared window overlap", () => {
    const busy = [{ fromMs: gapStart, toMs: gapStart + 10 * MIN }]
    const productivity = [{ fromMs: gapStart, toMs: gapStart + 10 * MIN }]
    const net = buildNetGaps(fixture(), { busy, productivity })
    // 30 min gap − 10 min excluded once = 20 min, not 10.
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].seconds, 20 * 60)
    assert.equal(net.meetingWindows.length, 1)
    assert.equal(net.productivityWindows.length, 1)
  })

  it("is unchanged when productivity is absent or empty", () => {
    const plain = buildNetGaps(fixture())
    const empty = buildNetGaps(fixture(), { productivity: [] })
    assert.deepEqual(empty.counted, plain.counted)
    assert.deepEqual(empty.netSeconds, plain.netSeconds)
    assert.equal(empty.productivityWindows.length, 0)
  })
})
