/**
 * Productivity hours — pure interval math (T1).
 *
 * Pins the three behaviours every bache surface will depend on:
 * 1. overlap never double counts when activations overlap or touch;
 * 2. a gap straddling an activation keeps only its real remainders;
 * 3. malformed input is ignored, never thrown.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  declaredProductivitySeconds,
  normalizeProductivityWindows,
  productivityOverlapMs,
  subtractProductivityWindows,
} from "@/lib/domain/productivity-hours"

const MIN = 60_000
/** Arbitrary UTC anchor: 2026-11-18 17:35 ART (20:35 UTC). */
const BASE = Date.UTC(2026, 10, 18, 20, 35, 0)

describe("normalizeProductivityWindows", () => {
  it("orders, merges overlapping and adjacent windows", () => {
    const normalized = normalizeProductivityWindows([
      { fromMs: BASE + 40 * MIN, toMs: BASE + 50 * MIN },
      { fromMs: BASE, toMs: BASE + 15 * MIN },
      { fromMs: BASE + 10 * MIN, toMs: BASE + 30 * MIN },
      { fromMs: BASE + 30 * MIN, toMs: BASE + 40 * MIN },
    ])
    assert.deepEqual(normalized, [{ fromMs: BASE, toMs: BASE + 50 * MIN }])
  })

  it("drops invalid ranges instead of throwing", () => {
    const normalized = normalizeProductivityWindows([
      { fromMs: BASE, toMs: BASE },
      { fromMs: BASE + 10 * MIN, toMs: BASE + 5 * MIN },
      { fromMs: Number.NaN, toMs: BASE + MIN },
      { fromMs: BASE + 20 * MIN, toMs: BASE + 25 * MIN },
    ])
    assert.deepEqual(normalized, [{ fromMs: BASE + 20 * MIN, toMs: BASE + 25 * MIN }])
  })

  it("is idempotent", () => {
    const once = normalizeProductivityWindows([
      { fromMs: BASE + 5 * MIN, toMs: BASE + 12 * MIN },
      { fromMs: BASE, toMs: BASE + 8 * MIN },
    ])
    assert.deepEqual(normalizeProductivityWindows(once), once)
  })

  it("treats null and empty input as no windows", () => {
    assert.deepEqual(normalizeProductivityWindows(null), [])
    assert.deepEqual(normalizeProductivityWindows([]), [])
  })
})

describe("productivityOverlapMs", () => {
  it("clamps partial edges", () => {
    const overlaps = productivityOverlapMs(BASE, BASE + 60 * MIN, [
      { fromMs: BASE - 10 * MIN, toMs: BASE + 20 * MIN },
      { fromMs: BASE + 50 * MIN, toMs: BASE + 90 * MIN },
    ])
    assert.equal(overlaps, 30 * MIN)
  })

  it("counts each instant once when windows overlap", () => {
    const overlaps = productivityOverlapMs(BASE, BASE + 60 * MIN, [
      { fromMs: BASE + 10 * MIN, toMs: BASE + 40 * MIN },
      { fromMs: BASE + 25 * MIN, toMs: BASE + 45 * MIN },
    ])
    assert.equal(overlaps, 35 * MIN)
  })

  it("is zero when nothing overlaps or edges only touch", () => {
    assert.equal(productivityOverlapMs(BASE, BASE + 30 * MIN, []), 0)
    assert.equal(
      productivityOverlapMs(BASE, BASE + 30 * MIN, [{ fromMs: BASE + 30 * MIN, toMs: BASE + 40 * MIN }]),
      0,
    )
  })
})

describe("subtractProductivityWindows", () => {
  it("returns nothing when the range is fully covered", () => {
    assert.deepEqual(
      subtractProductivityWindows(BASE, BASE + 30 * MIN, [
        { fromMs: BASE - MIN, toMs: BASE + 40 * MIN },
      ]),
      [],
    )
  })

  it("keeps the remainders of a gap that straddles an activation", () => {
    const remainders = subtractProductivityWindows(BASE, BASE + 60 * MIN, [
      { fromMs: BASE + 20 * MIN, toMs: BASE + 35 * MIN },
    ])
    assert.deepEqual(remainders, [
      { fromMs: BASE, toMs: BASE + 20 * MIN, seconds: 20 * 60 },
      { fromMs: BASE + 35 * MIN, toMs: BASE + 60 * MIN, seconds: 25 * 60 },
    ])
  })

  it("leaves the range untouched when windows sit outside it", () => {
    const remainders = subtractProductivityWindows(BASE, BASE + 30 * MIN, [
      { fromMs: BASE + 30 * MIN, toMs: BASE + 40 * MIN },
      { fromMs: BASE - 20 * MIN, toMs: BASE },
    ])
    assert.deepEqual(remainders, [{ fromMs: BASE, toMs: BASE + 30 * MIN, seconds: 30 * 60 }])
  })

  it("handles several disjoint windows in order", () => {
    const remainders = subtractProductivityWindows(BASE, BASE + 60 * MIN, [
      { fromMs: BASE + 40 * MIN, toMs: BASE + 50 * MIN },
      { fromMs: BASE + 10 * MIN, toMs: BASE + 20 * MIN },
    ])
    assert.deepEqual(
      remainders.map((r) => [r.fromMs - BASE, r.toMs - BASE, r.seconds]),
      [
        [0, 10 * MIN, 600],
        [20 * MIN, 40 * MIN, 20 * 60],
        [50 * MIN, 60 * MIN, 10 * 60],
      ],
    )
  })
})

describe("declaredProductivitySeconds", () => {
  it("sums the union, not the raw rows", () => {
    assert.equal(
      declaredProductivitySeconds([
        { fromMs: BASE, toMs: BASE + 30 * MIN },
        { fromMs: BASE + 20 * MIN, toMs: BASE + 45 * MIN },
      ]),
      45 * 60,
    )
  })
})
