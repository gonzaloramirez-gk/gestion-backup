/**
 * Session expiry — "sesión diaria": a person session is valid only within
 * the ART day it was created; at midnight (00:00 ART == 03:00 UTC) every
 * session dies so each morning starts with a fresh Google OAuth (which
 * writes both the attendance mark and the access log). Pure tests of
 * isBeforeTodayArt (fixed `now`) plus the HMAC sign/verify helpers that
 * back the person_session cookie and the OAuth state cookie.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { isBeforeTodayArt } from "@/lib/domain/date"
import { safeEqual, sign, verify } from "@/lib/auth"

// Fixed "now": 2026-08-12 15:00 UTC = 12:00 ART. Today ART = 2026-08-12,
// midnight boundary = 2026-08-12 03:00 UTC (00:00 ART == 03:00 UTC, no DST).
const NOW = new Date("2026-08-12T15:00:00.000Z")

describe("isBeforeTodayArt (midnight ART expiry)", () => {
  it("treats any login TODAY (00:00–23:59 ART) as valid", () => {
    assert.equal(isBeforeTodayArt("2026-08-12T18:00:00.000Z", NOW), false) // 15:00 ART
    assert.equal(isBeforeTodayArt("2026-08-12T11:30:00.000Z", NOW), false) // 08:30 ART
    assert.equal(isBeforeTodayArt("2026-08-12T11:55:00.000Z", NOW), false) // 08:55 ART
    assert.equal(isBeforeTodayArt("2026-08-12T12:00:01.000Z", NOW), false) // 09:00:01 ART
  })

  it("treats loginAt at exactly 00:00 ART today as valid (boundary inclusive)", () => {
    assert.equal(isBeforeTodayArt("2026-08-12T03:00:00.000Z", NOW), false)
  })

  it("treats an early-morning login TODAY (00:00–08:59 ART) as valid", () => {
    // A session created minutes ago must never be "expired".
    assert.equal(isBeforeTodayArt("2026-08-12T11:59:59.000Z", NOW), false) // 08:59:59 ART today
    assert.equal(isBeforeTodayArt("2026-08-12T03:00:00.000Z", NOW), false) // 00:00 ART today
  })

  it("treats ANY login from YESTERDAY as expired (daily reset)", () => {
    // The behavior change vs the old "yesterday 09:00 ART" rule: a session
    // from yesterday afternoon is dead today — the morning requires Google.
    assert.equal(isBeforeTodayArt("2026-08-11T23:59:59.000Z", NOW), true) // 20:59 ART yesterday
    assert.equal(isBeforeTodayArt("2026-08-11T18:00:00.000Z", NOW), true) // 15:00 ART yesterday
    assert.equal(isBeforeTodayArt("2026-08-11T12:00:00.000Z", NOW), true) // 09:00 ART yesterday
    assert.equal(isBeforeTodayArt("2026-08-11T11:59:59.000Z", NOW), true) // 08:59:59 ART yesterday
    assert.equal(isBeforeTodayArt("2026-01-01T12:00:00.000Z", NOW), true)
  })

  it("treats legacy/malformed loginAt values as expired (safe downgrade)", () => {
    assert.equal(isBeforeTodayArt(null, NOW), true)
    assert.equal(isBeforeTodayArt(undefined, NOW), true)
    assert.equal(isBeforeTodayArt("", NOW), true)
    assert.equal(isBeforeTodayArt("not-a-date", NOW), true)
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
