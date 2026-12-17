/**
 * Probes de verificación independiente (sesión del verificador) — regresión.
 *
 * Cubren huecos que `tests/ip-intel.test.ts` no tocaba: la PRELACIÓN de niveles
 * (is_vpn/is_proxy/Tor ganan a `suspicious`), que `is_proxy` de la RAÍZ de la
 * respuesta de IPLogs se ignora (sólo vale el de `ip_info`), que las señales
 * exigen `matched === true` y un `type` string, el contrato de `geolocate` ante
 * respuestas non-ok o vacías, y que las columnas de la migración 108 sean
 * aditivas/nullable con los tres niveles realmente persistidos.
 *
 * Cobertura: S2, S3, S4, S5, S6, S7, S11, S12.
 */
import { afterEach, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { classifyIpRisk, formatLocation } from "@/lib/domain/ip-intel"
import { geolocate } from "@/lib/services/geolocate"
import { lookupIpIntel, resetIpIntelCache, toIpLogsData } from "@/lib/services/ip-intel"
import { insertLog, listUnmatched, updateIpIntel } from "@/lib/db/repos/login-logs"
import { resetDb, testDb } from "./helpers/db"

const originalFetch = globalThis.fetch
const originalToken = process.env.IPINFO_TOKEN

beforeEach(() => {
  resetIpIntelCache()
  delete process.env.IPINFO_TOKEN
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalToken === undefined) delete process.env.IPINFO_TOKEN
  else process.env.IPINFO_TOKEN = originalToken
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

describe("classifyIpRisk — prelación de niveles (S4/S11)", () => {
  it("is_vpn / is_proxy / Tor ganan a suspicious", () => {
    assert.equal(classifyIpRisk({ isVpn: true, isProxy: false, verdict: "suspicious", signals: [] }), "vpn")
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: false, verdict: "suspicious", signals: ["tor_exit"] }), "vpn")
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: true, verdict: null, signals: [] }), "vpn")
  })

  it("un verdict vacío o en mayúsculas no matchea (comparación exacta)", () => {
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: false, verdict: "", signals: [] }), "none")
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: false, verdict: "VPN_DETECTED", signals: [] }), "none")
  })
})

describe("toIpLogsData — is_proxy vive DENTRO de ip_info (S3)", () => {
  it("ignora is_proxy de la raíz y exige matched===true con type string", () => {
    assert.equal(toIpLogsData({ is_proxy: true })?.isProxy, false)
    assert.deepEqual(
      toIpLogsData({
        signals: [{ type: "a", matched: true }, { type: "b", matched: false }, { type: 5, matched: true }, null],
      })?.signals,
      ["a"],
    )
  })
})

describe("ip-intel service — credenciales y cache (S6/S7)", () => {
  it("no manda credenciales a IPLogs y cachea una vez por IP", async () => {
    process.env.IPINFO_TOKEN = "tok"
    const calls: Array<{ url: string; init?: RequestInit }> = []
    let ipinfoCalls = 0
    let ipwhoCalls = 0
    let iplogsCalls = 0
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      const target = String(url)
      if (target.includes("iplogs.com")) {
        iplogsCalls++
        return json({ verdict: "clean", ip_info: { is_proxy: false } })
      }
      if (target.includes("ipwho.is")) {
        ipwhoCalls++
        return json({ success: true, country_code: "AR", city: "C", region: "R", connection: { asn: 1, org: "O" } })
      }
      ipinfoCalls++
      return json({ city: "C", region: "R", country: "AR", org: "AS1 O" })
    }) as typeof fetch

    await lookupIpIntel("9.9.9.9", "UA1")
    await lookupIpIntel("9.9.9.9", "UA2")

    const iplogs = calls.find((c) => c.url.includes("iplogs.com"))
    assert.ok(iplogs)
    assert.equal((iplogs.init?.headers as Record<string, string>)["authorization"], undefined)
    assert.deepEqual(Object.keys(JSON.parse(String(iplogs.init?.body))).sort(), ["ip", "user_agent"])
    // El cache es por IP: el segundo login del mismo IP no repite al proveedor.
    assert.equal(ipinfoCalls, 1)
    assert.equal(ipwhoCalls, 1)
    assert.equal(iplogsCalls, 1)
  })
})

describe("geolocate — contrato previo intacto (S2/S12)", () => {
  it("respuesta non-ok y body vacío → null; sin token no hay fetch", async () => {
    process.env.IPINFO_TOKEN = "tok"
    globalThis.fetch = (async () => new Response("x", { status: 500 })) as typeof fetch
    assert.equal(await geolocate("11.22.33.44"), null)

    globalThis.fetch = (async () => json({})) as typeof fetch
    assert.equal(await geolocate("33.44.55.66"), null)

    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return json({ city: "A" })
    }) as typeof fetch
    delete process.env.IPINFO_TOKEN
    assert.equal(await geolocate("44.55.66.77"), null)
    assert.equal(calls, 0)
  })

  it("formatLocation sólo arma la etiqueta con partes no vacías", () => {
    assert.equal(formatLocation("", ""), null)
    assert.equal(formatLocation("A", ""), "A")
  })
})

describe("migración 108 y persistencia (S4/S5)", () => {
  let db: Client

  beforeEach(async () => {
    await resetDb()
    db = await testDb()
  })

  it("las columnas nuevas son aditivas y nullable, y los tres niveles se registran", async () => {
    const info = await db.execute("PRAGMA table_info(login_logs)")
    const added = [
      "ip_country",
      "ip_asn",
      "ip_org",
      "ip_is_vpn",
      "ip_is_proxy",
      "ip_verdict",
      "ip_score",
      "ip_confidence",
      "ip_signals",
      "ip_request_id",
      "ip_risk",
    ]
    const nullable = Object.fromEntries(info.rows.map((r) => [String(r.name), Number(r.notnull)]))
    for (const column of added) assert.equal(nullable[column], 0, column)

    const log = await insertLog({
      personId: null,
      email: "verifier@example.com",
      loggedInAt: new Date().toISOString(),
      ip: "9.9.9.9",
      userAgent: "UA",
      matched: false,
    })
    await updateIpIntel(log.id, {
      ipinfo: { country: "AR", asn: "AS7303", org: "Telecom", location: "R, SF" },
      ipwhois: null,
      iplogs: {
        isVpn: false,
        isProxy: false,
        verdict: "clean",
        score: 0.1,
        confidence: 0.2,
        signals: [],
        requestId: "r",
      },
      risk: "none",
    })

    const row = (await listUnmatched(100)).find((r) => r.id === log.id)
    assert.ok(row)
    // `none` también se persiste: el registro es de los tres niveles, el badge no.
    assert.equal(row.ipRisk, "none")
    assert.equal(row.ipIsVpn, false)
    assert.equal(row.ipCountry, "AR")
    assert.deepEqual(row.ipSignals, [])
  })
})
