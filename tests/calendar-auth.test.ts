/**
 * Fase 1 google-calendar-meetings — cifrado del refresh token + vinculación.
 *
 * Cubre: round-trip del cifrado AES-256-GCM, persistencia cifrada en people
 * (set/get/clear), y que handleOAuthCallback persista el refresh token cuando
 * Google lo entrega (primera autorización del scope de calendar). Todo 100%
 * offline con exchange/verifyToken inyectados.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { decryptSecret, encryptSecret } from "@/lib/auth/encrypt"
import { handleOAuthCallback, startOAuthFlow, type GoogleClaims } from "@/lib/services/google-auth"
import { getGoogleRefreshToken, setGoogleRefreshToken } from "@/lib/db/repos/people"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  process.env.MEETINGS_ENC_KEY = "test-meetings-key-1234567890"
})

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

async function seedPerson(canonical: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [canonical, canonical, displayName, new Date().toISOString(), "juan.perez@grupokelsoft.com"],
  })
}

describe("cifrado del refresh token (AES-256-GCM)", () => {
  it("round-trip: encriptar → desencriptar devuelve el valor original", () => {
    const token = "1//09-google-refresh-token-example"
    const payload = encryptSecret(token)
    // El payload NO debe contener el token en claro.
    assert.ok(!payload.includes(token))
    assert.equal(decryptSecret(payload), token)
  })

  it("payloads distintos usan IV distinto (mismo texto → cifrados distintos)", () => {
    const a = encryptSecret("same")
    const b = encryptSecret("same")
    assert.notEqual(a, b)
    assert.equal(decryptSecret(a), "same")
    assert.equal(decryptSecret(b), "same")
  })
})

describe("persistencia del refresh token en people", () => {
  it("guarda y lee el token descifrado (en BD está cifrado)", async () => {
    await seedPerson("juan.perez", "Juan Perez")
    await setGoogleRefreshToken("juan.perez", "rt-123")

    assert.equal(await getGoogleRefreshToken("juan.perez"), "rt-123")

    // En la BD, el valor almacenado NO es el token en claro.
    const row = await db.execute({
      sql: "SELECT google_refresh_token, google_calendar_linked_at FROM people WHERE id = ?",
      args: ["juan.perez"],
    })
    const stored = row.rows[0] as unknown as { google_refresh_token: string | null; google_calendar_linked_at: string | null }
    assert.ok(stored.google_refresh_token)
    assert.ok(!stored.google_refresh_token!.includes("rt-123"))
    assert.ok(stored.google_calendar_linked_at)
  })

  it("set con null limpia la vinculación", async () => {
    await seedPerson("juan.perez", "Juan Perez")
    await setGoogleRefreshToken("juan.perez", "rt-123")
    await setGoogleRefreshToken("juan.perez", null)

    assert.equal(await getGoogleRefreshToken("juan.perez"), null)
    const row = await db.execute({
      sql: "SELECT google_calendar_linked_at FROM people WHERE id = ?",
      args: ["juan.perez"],
    })
    assert.equal((row.rows[0] as unknown as { google_calendar_linked_at: string | null }).google_calendar_linked_at, null)
  })

  it("persona sin token → null (no vinculado)", async () => {
    await seedPerson("juan.perez", "Juan Perez")
    assert.equal(await getGoogleRefreshToken("juan.perez"), null)
  })
})

describe("handleOAuthCallback — persiste el refresh token del scope calendar", () => {
  function baseInput() {
    const flow = startOAuthFlow()
    return {
      code: "auth-code",
      verifier: flow.verifier,
      stateCookie: flow.stateSigned,
      stateParam: flow.state,
      ip: "8.8.8.8",
      userAgent: "test-agent",
      now: new Date("2026-08-12T15:00:00.000Z"),
    }
  }

  it("cuando Google entrega refresh_token, se persiste cifrado", async () => {
    await seedPerson("juan.perez", "Juan Perez")
    await handleOAuthCallback(baseInput(), {
      exchange: async () => ({ idToken: "fake-id", refreshToken: "rt-granted" }),
      verifyToken: async () => claims(),
    })

    assert.equal(await getGoogleRefreshToken("juan.perez"), "rt-granted")
  })

  it("sin refresh_token (ya aprobado antes) → no toca la vinculación previa", async () => {
    await seedPerson("juan.perez", "Juan Perez")
    await setGoogleRefreshToken("juan.perez", "rt-previo")

    await handleOAuthCallback(baseInput(), {
      exchange: async () => ({ idToken: "fake-id", refreshToken: null }),
      verifyToken: async () => claims(),
    })

    assert.equal(await getGoogleRefreshToken("juan.perez"), "rt-previo")
  })
})
