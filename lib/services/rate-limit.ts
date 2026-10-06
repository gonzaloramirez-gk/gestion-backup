/**
 * Reusable in-memory sliding-window rate limiter.
 *
 * Mirrors the per-IP pattern already used by the ingest intake
 * (`lib/services/ingest-intake.ts`): a `Map<key, number[]>` of hit timestamps,
 * pruned to the live window on every check. It is PER-PROCESS state — every
 * serverless instance (or worker) holds its own window — so it throttles abuse
 * per instance, not globally. A distributed store (Redis, Turso) would replace
 * the `Map` to share the window across instances; the call sites would not
 * change.
 *
 * Blocked hits are NOT recorded, so the window drains normally and
 * `retryAfterMs` stays stable while a client keeps hammering.
 */

/** Default requests allowed per key per window. */
export const RATE_LIMIT_DEFAULT_MAX = 60

/** Default sliding window size, in milliseconds (one minute). */
export const RATE_LIMIT_DEFAULT_WINDOW_MS = 60_000

/** Soft cap on tracked keys: stale keys are pruned first, then the oldest. */
export const RATE_LIMIT_MAX_KEYS = 5_000

export type RateLimitResult = {
  /** Whether the request is within the limit (and was recorded). */
  allowed: boolean
  /** Requests left in the current window after this call (0 when blocked). */
  remaining: number
  /** Milliseconds until the oldest hit leaves the window; 0 when allowed. */
  retryAfterMs: number
}

export type RateLimitOptions = {
  max?: number
  windowMs?: number
  /** Test-only clock injection (epoch ms). Defaults to `Date.now()`. */
  nowMs?: number
}

const hitsByKey = new Map<string, number[]>()

/**
 * Registers one hit for `key` and reports whether it is allowed. Once the live
 * window already holds `max` hits the request is blocked and not recorded.
 */
export function checkRateLimit(key: string, options: RateLimitOptions = {}): RateLimitResult {
  const max = options.max ?? RATE_LIMIT_DEFAULT_MAX
  const windowMs = options.windowMs ?? RATE_LIMIT_DEFAULT_WINDOW_MS
  const now = options.nowMs ?? Date.now()

  const window = (hitsByKey.get(key) ?? []).filter((t) => now - t < windowMs)

  if (window.length >= max) {
    if (window.length > 0) hitsByKey.set(key, window)
    const oldest = window[0]
    const retryAfterMs = oldest === undefined ? 0 : Math.max(0, oldest + windowMs - now)
    return { allowed: false, remaining: 0, retryAfterMs }
  }

  window.push(now)
  hitsByKey.set(key, window)
  enforceKeyCap(now, windowMs)
  return { allowed: true, remaining: Math.max(0, max - window.length), retryAfterMs: 0 }
}

/** Clears every tracked key (tests / process reuse). */
export function resetRateLimits(): void {
  hitsByKey.clear()
}

/** Number of keys currently tracked (observability / tests). */
export function rateLimitTrackedKeys(): number {
  return hitsByKey.size
}

/**
 * Keeps the `Map` bounded. Past the soft cap it first drops keys with no live
 * hits; if abuse still keeps it full, it evicts the oldest first-seen keys
 * (insertion order) so memory can never grow without limit.
 */
function enforceKeyCap(now: number, windowMs: number): void {
  if (hitsByKey.size <= RATE_LIMIT_MAX_KEYS) return
  for (const [key, times] of hitsByKey) {
    const live = times.filter((t) => now - t < windowMs)
    if (live.length === 0) hitsByKey.delete(key)
    else if (live.length !== times.length) hitsByKey.set(key, live)
  }
  while (hitsByKey.size > RATE_LIMIT_MAX_KEYS) {
    const oldest = hitsByKey.keys().next().value
    if (oldest === undefined) break
    hitsByKey.delete(oldest)
  }
}
