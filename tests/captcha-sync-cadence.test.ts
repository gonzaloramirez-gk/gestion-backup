import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CAPTCHA_BACKOFF_DEFAULT_MAX_MINUTES,
  CAPTCHA_SYNC_DEFAULT_MINUTES,
  captchaBackoffMaxMs,
  captchaBackoffMs,
  captchaSyncIntervalMs,
} from "../lib/domain/captcha";

describe("captcha sync cadence", () => {
  it("defaults to every 2 minutes for the whole tracker", () => {
    assert.equal(CAPTCHA_SYNC_DEFAULT_MINUTES, 2);
    assert.equal(captchaSyncIntervalMs(), 120_000);
    assert.equal(captchaSyncIntervalMs(undefined), 120_000);
  });

  it("honors an explicit CAPTCHA_SYNC_MINUTES", () => {
    assert.equal(captchaSyncIntervalMs("2"), 120_000);
    assert.equal(captchaSyncIntervalMs("5"), 300_000);
    assert.equal(captchaSyncIntervalMs("0.5"), 30_000);
  });

  it("falls back to the 2-minute default for invalid values", () => {
    for (const raw of ["", "0", "-3", "abc", "NaN"]) {
      assert.equal(captchaSyncIntervalMs(raw), 120_000, raw);
    }
  });

  it("doubles the wait on consecutive 429s, caps at 10 min and cycles back to 2", () => {
    const base = captchaSyncIntervalMs();
    const max = captchaBackoffMaxMs();
    assert.equal(max, 10 * 60_000);
    assert.equal(CAPTCHA_BACKOFF_DEFAULT_MAX_MINUTES, 10);

    assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((streak) => captchaBackoffMs(streak, base, max) / 60_000),
      [2, 4, 8, 10, 2, 4, 8, 10],
    );
    assert.equal(captchaBackoffMs(0, base, max), 0);
  });

  it("honors a custom backoff cap and falls back on invalid values", () => {
    assert.equal(captchaBackoffMaxMs("30"), 30 * 60_000);
    for (const raw of ["", "0", "-1", "abc"]) {
      assert.equal(captchaBackoffMaxMs(raw), 10 * 60_000, raw);
    }
    // Un tope menor que la base no puede devolver más que el tope.
    assert.equal(captchaBackoffMs(1, 120_000, 60_000), 60_000);
  });
});
