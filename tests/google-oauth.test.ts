/**
 * Google OAuth — spec 1.x. Runs 100% offline (design D3): handleOAuthCallback
 * receives injected exchange/verifyToken deps, so no Google endpoint is ever
 * hit. Covers: valid login (email match), name fallback, unknown person
 * (empty state + matched=0 alert), foreign hd rejection, state mismatch →
 * StateMismatchError (route → 400) and claims persistence.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  handleOAuthCallback,
  OAuthRejectedError,
  startOAuthFlow,
  StateMismatchError,
  type GoogleClaims,
} from "@/lib/services/google-auth"
import { listUnmatched } from "@/lib/db/repos/login-logs"
import { getPersonByEmail } from "@/lib/db/repos/people"
import { verify } from "@/lib/auth"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedPerson(canonical: string, displayName: string, googleEmail: string | null = null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [canonical, canonical, displayName, new Date().toISOString(), googleEmail],
  })
}

function claims(overrides: Partial<GoogleClaims> = {}): GoogleClaims {
  return {
    sub: "sub-juan",
    email: "juan.perez@grupokelsoft.com",
    emailVerified: true,
    name: "Juan Perez",
    givenName: "Juan",
    familyName: "Perez",
    picture: "https://lh3.googleusercontent.com/pic",
    hd: "grupokelsoft.com",
    locale: "es-419",
    ...overrides,
  }
}

const deps = {
  exchange: async () => ({ idToken: "fake-id-token", refreshToken: null }),
  verifyToken: async (_token: string, c: GoogleClaims = claims()) => c,
}

function baseInput(overrides: Partial<Parameters<typeof handleOAuthCallback>[0]> = {}) {
  const flow = startOAuthFlow()
  return {
    code: "auth-code",
    verifier: flow.verifier,
    stateCookie: flow.stateSigned,
    stateParam: flow.state,
    ip: "8.8.8.8",
    userAgent: "test-agent",
    now: new Date("2026-08-12T15:00:00.000Z"),
    ...overrides,
  }
}

describe("startOAuthFlow (PKCE + state)", () => {
  it("builds an auth URL with S256 PKCE, state and hd pre-filter", () => {
    const flow = startOAuthFlow()

    const url = new URL(flow.authUrl)
    assert.equal(url.origin, "https://accounts.google.com")
    assert.equal(url.searchParams.get("code_challenge_method"), "S256")
    assert.ok(url.searchParams.get("code_challenge"))
    assert.ok(url.searchParams.get("code_challenge")!.length >= 43)
    assert.equal(url.searchParams.get("state"), flow.state)
    assert.equal(url.searchParams.get("hd"), "grupokelsoft.com")
    assert.equal(url.searchParams.get("scope"), "openid email profile https://www.googleapis.com/auth/calendar.events.readonly")
    assert.equal(url.searchParams.get("access_type"), "offline")
  })

  it("signs the state so the cookie value verifies back to the URL param", () => {
    const flow = startOAuthFlow()
    assert.equal(verify(flow.stateSigned), flow.state)
    // Tampered cookie must NOT verify.
    assert.equal(verify(`${flow.stateSigned}x`), null)
  })
})

describe("handleOAuthCallback", () => {
  it("accepts a valid @grupokelsoft.com token and binds via exact email", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")

    const result = await handleOAuthCallback(baseInput(), deps)

    assert.equal(result.personId, "juan.perez")
    assert.equal(result.matched, true)
    assert.equal(result.matchMethod, "email")

    const logs = await db.execute({ sql: "SELECT matched, email FROM login_logs" })
    assert.equal((logs.rows[0] as unknown as { matched: number }).matched, 1)
    assert.equal((logs.rows[0] as unknown as { email: string }).email, "juan.perez@grupokelsoft.com")
  })

  it("staff se resuelve por profile y no crea persona ni login_log", async () => {
    const result = await handleOAuthCallback(baseInput(), {
      ...deps,
      resolveStaff: async (email) => ({ userId: "user-sup", role: "supervisor" as const, email }),
    })
    assert.equal(result.personId, null)
    assert.equal(result.logId, "")
    assert.deepEqual(result.staff, {
      userId: "user-sup",
      role: "supervisor",
      email: "juan.perez@grupokelsoft.com",
    })
    const logs = await db.execute({ sql: "SELECT COUNT(*) AS n FROM login_logs" })
    assert.equal(Number((logs.rows[0] as unknown as { n: number }).n), 0)
  })

  it("persists Google claims on the matched person (spec 1.x)", async () => {
    await seedPerson("juan.perez", "Juan Perez")

    await handleOAuthCallback(baseInput(), deps)

    const person = await getPersonByEmail("juan.perez@grupokelsoft.com")
    assert.ok(person)
    assert.equal(person.googleSub, "sub-juan")
    assert.equal(person.givenName, "Juan")
    assert.equal(person.familyName, "Perez")
    assert.equal(person.picture, "https://lh3.googleusercontent.com/pic")
    assert.equal(person.hd, "grupokelsoft.com")
    assert.equal(person.locale, "es-419")
    assert.equal(person.emailVerified, 1)
  })

  it("falls back to normalized-name matching when the email has no match", async () => {
    // Person exists by canonical name only, no google_email yet.
    await seedPerson("juan.perez", "Juan Perez")

    const result = await handleOAuthCallback(baseInput(), deps)

    assert.equal(result.personId, "juan.perez")
    assert.equal(result.matched, true)
    assert.equal(result.matchMethod, "name")
    // The claims persist, so the NEXT login matches by email.
    assert.ok(await getPersonByEmail("juan.perez@grupokelsoft.com"))
  })

  it("enters empty state when nothing matches: personId null + matched=0 logged", async () => {
    const result = await handleOAuthCallback(baseInput(), deps)

    assert.equal(result.personId, null)
    assert.equal(result.matched, false)
    assert.equal(result.matchMethod, "none")

    const unmatched = await listUnmatched()
    assert.equal(unmatched.length, 1)
    assert.equal(unmatched[0].email, "juan.perez@grupokelsoft.com")
    assert.equal(unmatched[0].matched, false)
    // No people row was created for the unknown user.
    const people = await db.execute({ sql: "SELECT COUNT(*) AS n FROM people" })
    assert.equal((people.rows[0] as unknown as { n: number }).n, 0)
  })

  it("rejects a token with foreign or missing hd — no session, no log", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")

    const foreignHd = async () => claims({ hd: "other.com" })
    const missingHd = async () => claims({ hd: null })
    const wrongSuffix = async () => claims({ email: "juan.perez@other.com" })

    await assert.rejects(() => handleOAuthCallback(baseInput(), { ...deps, verifyToken: foreignHd }), OAuthRejectedError)
    await assert.rejects(() => handleOAuthCallback(baseInput(), { ...deps, verifyToken: missingHd }), OAuthRejectedError)
    await assert.rejects(() => handleOAuthCallback(baseInput(), { ...deps, verifyToken: wrongSuffix }), OAuthRejectedError)

    const logs = await db.execute({ sql: "SELECT COUNT(*) AS n FROM login_logs" })
    assert.equal((logs.rows[0] as unknown as { n: number }).n, 0)
  })

  it("rejects a token the verifier refuses (bad iss/aud/exp)", async () => {
    const rejecting = async () => {
      throw new OAuthRejectedError("Token verification failed.")
    }
    await assert.rejects(() => handleOAuthCallback(baseInput(), { ...deps, verifyToken: rejecting }), OAuthRejectedError)
  })

  it("answers StateMismatchError when state differs or the cookie is forged", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")

    // Legit flow, but Google echoes a DIFFERENT state (CSRF attempt).
    await assert.rejects(
      () => handleOAuthCallback(baseInput({ stateParam: "attacker-state" })),
      StateMismatchError,
    )
    // Cookie is not a valid signature at all.
    await assert.rejects(
      () => handleOAuthCallback(baseInput({ stateCookie: "forged-cookie" })),
      StateMismatchError,
    )
    // Missing cookie.
    await assert.rejects(
      () => handleOAuthCallback(baseInput({ stateCookie: null })),
      StateMismatchError,
    )

    // No exchange ever happened, no log row, no session material.
    const logs = await db.execute({ sql: "SELECT COUNT(*) AS n FROM login_logs" })
    assert.equal((logs.rows[0] as unknown as { n: number }).n, 0)
  })

  it("passes the PKCE verifier to the code exchange", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    let exchangedVerifier: string | null = null
    const captureExchange = async (_code: string, verifier: string) => {
      exchangedVerifier = verifier
      return { idToken: "fake", refreshToken: null }
    }

    const input = baseInput()
    await handleOAuthCallback(input, { ...deps, exchange: captureExchange })

    assert.equal(exchangedVerifier, input.verifier)
  })
})

describe("login log integrity", () => {
  it("records ip and user agent with the matched flag", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")

    await handleOAuthCallback(baseInput({ ip: "8.8.8.8", userAgent: "Mozilla/test" }), deps)

    const rows = await db.execute({ sql: "SELECT ip, user_agent FROM login_logs" })
    assert.equal((rows.rows[0] as unknown as { ip: string }).ip, "8.8.8.8")
    assert.equal((rows.rows[0] as unknown as { user_agent: string }).user_agent, "Mozilla/test")
  })
})
