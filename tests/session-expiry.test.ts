/**
 * Session expiry — spec 1.x "Daily 09:00 ART expiry". Pure tests of
 * isBeforeToday9am (fixed `now`) plus the HMAC sign/verify helpers that
 * back the person_session cookie and the OAuth state cookie.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { isBeforeToday9am } from "@/lib/domain/date"
import { safeEqual, sign, verify } from "@/lib/auth"

// Fixed "now": 2026-08-12 15:00 UTC = 12:00 ART. Today ART = 2026-08-12,
// boundary = 2026-08-12 12:00 UTC (09:00 ART == 12:00 UTC, no DST).
const NOW = new Date("2026-08-12T15:00:00.000Z")

describe("isBeforeToday9am (09:00 ART expiry)", () => {
  it("treats loginAt after 09:00 ART today as valid", () => {
    assert.equal(isBeforeToday9am("2026-08-12T18:00:00.000Z", NOW), false) // 15:00 ART
    assert.equal(isBeforeToday9am("2026-08-12T12:00:01.000Z", NOW), false) // 09:00:01 ART
  })

  it("treats loginAt at exactly 09:00 ART today as valid (boundary inclusive)", () => {
    assert.equal(isBeforeToday9am("2026-08-12T12:00:00.000Z", NOW), false)
  })

  it("treats an early-morning login TODAY (00:00–08:59 ART) as valid", () => {
    // A session created minutes ago must never be "expired": the daily
    // expiry boundary is YESTERDAY 09:00 ART, not today.
    assert.equal(isBeforeToday9am("2026-08-12T11:59:59.000Z", NOW), false) // 08:59:59 ART today
    assert.equal(isBeforeToday9am("2026-08-12T03:00:00.000Z", NOW), false) // 00:00 ART today
  })

  it("treats loginAt before yesterday 09:00 ART as expired", () => {
    assert.equal(isBeforeToday9am("2026-08-11T11:59:59.000Z", NOW), true) // 08:59:59 ART yesterday
    assert.equal(isBeforeToday9am("2026-01-01T12:00:00.000Z", NOW), true)
  })

  it("treats loginAt from yesterday AFTER 09:00 ART as still valid (24h window)", () => {
    assert.equal(isBeforeToday9am("2026-08-11T12:00:00.000Z", NOW), false) // 09:00 ART yesterday
    assert.equal(isBeforeToday9am("2026-08-11T23:59:59.000Z", NOW), false) // 20:59 ART yesterday
  })

  it("treats legacy/malformed loginAt values as expired (safe downgrade)", () => {
    assert.equal(isBeforeToday9am(null, NOW), true)
    assert.equal(isBeforeToday9am(undefined, NOW), true)
    assert.equal(isBeforeToday9am("", NOW), true)
    assert.equal(isBeforeToday9am("not-a-date", NOW), true)
  })
})

describe("HMAC sign/verify (session + state cookies)", () => {
  it("round-trips a payload and rejects tampering", () => {
    const token = sign("juan.perez")
    assert.equal(verify(token), "juan.perez")
    assert.equal(verify(`${token}x`), null)
    assert.equal(verify("juan.perez"), null) // no signature part
    assert.equal(verify(""), null)
    // Payload modified, signature kept (split at LAST dot — payload has dots).
    const lastDot = token.lastIndexOf(".")
    const sig = token.slice(lastDot + 1)
    assert.equal(verify(`otro.${sig}`), null)
  })

  it("rejects a payload signed with a different secret", () => {
    const previous = process.env.SESSION_SECRET
    try {
      process.env.SESSION_SECRET = "other-secret"
      const foreign = sign("juan.perez")
      delete process.env.SESSION_SECRET
      assert.equal(verify(foreign), null)
    } finally {
      if (previous === undefined) delete process.env.SESSION_SECRET
      else process.env.SESSION_SECRET = previous
    }
  })

  it("safeEqual compares constant-time without throwing on length mismatch", () => {
    assert.equal(safeEqual("abc", "abc"), true)
    assert.equal(safeEqual("abc", "abd"), false)
    assert.equal(safeEqual("abc", "abcd"), false)
    assert.equal(safeEqual("", ""), true)
  })
})
