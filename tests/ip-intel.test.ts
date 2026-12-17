/**
 * Inteligencia de IP del login (migración 108) — núcleo puro + servicio.
 *
 * Cubre: la clasificación combinada `none | suspicious | vpn` (incluido
 * `suspicious`, que el usuario pidió incluir), la separación ASN/organización
 * de IPinfo, el aplanado defensivo de la respuesta de IPLogs (`is_proxy` vive
 * DENTRO de `ip_info`), el cache por IP, "nunca lanza" ante un proveedor
 * caído, y la NO-REGRESIÓN de `geolocate` (mismo contrato "City, Region" |
 * null, no-op sin token, IPs privadas salteadas).
 */
import { afterEach, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  classifyIpRisk,
  formatLocation,
  shouldAlertRisk,
  splitOrg,
} from "@/lib/domain/ip-intel"
import { isPrivateIp } from "@/lib/ip"
import { geolocate } from "@/lib/services/geolocate"
import { lookupIpIntel, resetIpIntelCache, toIpLogsData } from "@/lib/services/ip-intel"

const originalFetch = globalThis.fetch
const originalToken = process.env.IPINFO_TOKEN

beforeEach(() => {
  // Cache limpio y token ausente: cada caso declara lo que necesita.
  resetIpIntelCache()
  delete process.env.IPINFO_TOKEN
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalToken === undefined) delete process.env.IPINFO_TOKEN
  else process.env.IPINFO_TOKEN = originalToken
})

/** Respuesta JSON con el shape que lee el código. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

describe("classifyIpRisk — clasificación final combinada (S4/S11)", () => {
  it("vpn_detected / vpn_likely → vpn", () => {
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: false, verdict: "vpn_detected", signals: [] }), "vpn")
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: false, verdict: "vpn_likely", signals: [] }), "vpn")
  })

  it("is_vpn o is_proxy → vpn aunque el veredicto venga 'clean'", () => {
    assert.equal(classifyIpRisk({ isVpn: true, isProxy: false, verdict: "clean", signals: [] }), "vpn")
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: true, verdict: "clean", signals: [] }), "vpn")
  })

  it("señal tor_exit → vpn (el veredicto por sí solo no lo cubre)", () => {
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: false, verdict: "clean", signals: ["tor_exit"] }), "vpn")
  })

  it("suspicious → suspicious (nivel que el usuario pidió incluir)", () => {
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: false, verdict: "suspicious", signals: [] }), "suspicious")
  })

  it("clean, sin dato y señales no concluyentes → none", () => {
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: false, verdict: "clean", signals: [] }), "none")
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: false, verdict: null, signals: [] }), "none")
    assert.equal(classifyIpRisk({ isVpn: false, isProxy: false, verdict: "clean", signals: ["dc_ip"] }), "none")
  })

  it("shouldAlertRisk: solo 'none' queda afuera", () => {
    assert.equal(shouldAlertRisk("none"), false)
    assert.equal(shouldAlertRisk("suspicious"), true)
    assert.equal(shouldAlertRisk("vpn"), true)
  })
})

describe("splitOrg / formatLocation — datos de IPinfo (S2)", () => {
  it("separa el ASN del nombre del proveedor", () => {
    assert.deepEqual(splitOrg("AS15169 Google LLC"), { asn: "AS15169", org: "Google LLC" })
    assert.deepEqual(splitOrg("AS12345"), { asn: null, org: "AS12345" })
    assert.deepEqual(splitOrg("Google LLC"), { asn: null, org: "Google LLC" })
    assert.deepEqual(splitOrg(null), { asn: null, org: null })
    assert.deepEqual(splitOrg("   "), { asn: null, org: null })
  })

  it("arma 'City, Region' con lo que haya", () => {
    assert.equal(formatLocation("Rosario", "Santa Fe"), "Rosario, Santa Fe")
    assert.equal(formatLocation("Rosario", undefined), "Rosario")
    assert.equal(formatLocation(undefined, undefined), null)
  })

  it("isPrivateIp cubre loopback, RFC1918, ULA y link-local", () => {
    assert.equal(isPrivateIp("127.0.0.1"), true)
    assert.equal(isPrivateIp("10.1.2.3"), true)
    assert.equal(isPrivateIp("172.16.0.1"), true)
    assert.equal(isPrivateIp("172.32.0.1"), false)
    assert.equal(isPrivateIp("192.168.1.1"), true)
    assert.equal(isPrivateIp("fe80::1"), true)
    assert.equal(isPrivateIp("8.8.8.8"), false)
  })
})

describe("toIpLogsData — aplanado defensivo de IPLogs", () => {
  it("lee is_proxy DESDE ip_info y conserva sólo las señales matched", () => {
    const data = toIpLogsData({
      verdict: "vpn_detected",
      score: 0.9,
      is_vpn: true,
      confidence: 0.8,
      ip_info: { is_proxy: true, is_vpn: true },
      signals: [
        { type: "known_vpn_exact", weight: 0.4, matched: true },
        { type: "dc_ip", weight: 0.1, matched: false },
      ],
      request_id: "req_1",
    })
    assert.ok(data)
    assert.equal(data.isVpn, true)
    assert.equal(data.isProxy, true)
    assert.equal(data.verdict, "vpn_detected")
    assert.equal(data.score, 0.9)
    assert.equal(data.confidence, 0.8)
    assert.deepEqual(data.signals, ["known_vpn_exact"])
    assert.equal(data.requestId, "req_1")
  })

  it("payload basura o incompleto no rompe: defaults seguros", () => {
    assert.equal(toIpLogsData(null), null)
    assert.equal(toIpLogsData("nope"), null)
    const partial = toIpLogsData({ verdict: 42 })
    assert.ok(partial)
    assert.equal(partial.verdict, null)
    assert.equal(partial.isVpn, false)
    assert.equal(partial.isProxy, false)
    assert.deepEqual(partial.signals, [])
  })
})

describe("lookupIpIntel — servicio (S1/S6/S7/S8)", () => {
  it("no consulta IPs privadas ni ausentes", async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return json({})
    }) as typeof fetch
    assert.equal(await lookupIpIntel("192.168.0.10", null), null)
    assert.equal(await lookupIpIntel(null, null), null)
    assert.equal(calls, 0)
  })

  it("combina IPinfo + IPLogs, clasifica y NO manda credenciales a IPLogs", async () => {
    process.env.IPINFO_TOKEN = "tok"
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url)
      if (target.includes("ipinfo.io")) {
        return json({ city: "Rosario", region: "Santa Fe", country: "AR", org: "AS7303 Telecom Argentina" })
      }
      const headers = (init?.headers ?? {}) as Record<string, string>
      assert.equal(headers["authorization"], undefined)
      assert.equal(headers["Authorization"], undefined)
      return json({
        verdict: "vpn_detected",
        is_vpn: true,
        score: 0.95,
        confidence: 0.9,
        ip_info: { is_proxy: false },
        signals: [{ type: "known_vpn_exact", matched: true }],
        request_id: "req_2",
      })
    }) as typeof fetch

    const intel = await lookupIpIntel("45.82.245.81", "UA/1")
    assert.ok(intel)
    assert.equal(intel.risk, "vpn")
    assert.equal(intel.ipinfo?.country, "AR")
    assert.equal(intel.ipinfo?.asn, "AS7303")
    assert.equal(intel.ipinfo?.org, "Telecom Argentina")
    assert.equal(intel.ipinfo?.location, "Rosario, Santa Fe")
    assert.equal(intel.iplogs?.isVpn, true)
    assert.deepEqual(intel.iplogs?.signals, ["known_vpn_exact"])
  })

  it("cachea por IP: dos logins de la misma IP consultan una vez cada proveedor", async () => {
    process.env.IPINFO_TOKEN = "tok"
    let ipinfoCalls = 0
    let ipwhoCalls = 0
    let iplogsCalls = 0
    globalThis.fetch = (async (url: unknown) => {
      const target = String(url)
      if (target.includes("ipinfo.io")) {
        ipinfoCalls++
        return json({ city: "X", region: "Y", country: "AR", org: "AS1 Org" })
      }
      if (target.includes("ipwho.is")) {
        ipwhoCalls++
        return json({ success: true, country_code: "AR", city: "X", region: "Y", connection: { asn: 1, org: "Org" } })
      }
      iplogsCalls++
      return json({ verdict: "clean", is_vpn: false, ip_info: { is_proxy: false }, signals: [] })
    }) as typeof fetch

    await lookupIpIntel("8.8.8.8", "UA/1")
    await lookupIpIntel("8.8.8.8", "UA/1")
    assert.equal(ipinfoCalls, 1)
    assert.equal(ipwhoCalls, 1)
    assert.equal(iplogsCalls, 1)
  })

  it("un proveedor caído no propaga el fallo (nunca lanza)", async () => {
    process.env.IPINFO_TOKEN = "tok"
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes("ipinfo.io")) {
        return json({ city: "Rosario", region: "Santa Fe", country: "AR", org: "AS1 Org" })
      }
      throw new Error("iplogs down")
    }) as typeof fetch

    const intel = await lookupIpIntel("8.8.8.8", null)
    assert.ok(intel)
    assert.equal(intel.iplogs, null)
    assert.equal(intel.risk, "none")
    assert.equal(intel.ipinfo?.country, "AR")
  })

  it("una respuesta LENTA de IPLogs se acepta igual (los sondeos activos tardan 8-11s)", async () => {
    process.env.IPINFO_TOKEN = "tok"
    // Caso real reportado: IPLogs tarda ~11s cuando corre sus sondeos activos
    // (HTTP CONNECT, OpenVPN stealth). El stub HONRA el AbortSignal, así que un
    // timeout demasiado corto aborta de verdad y el login queda sin clasificar.
    const ipLatencyMs = 5000
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url)
      if (target.includes("ipinfo.io")) {
        return json({ country: "BR", org: "AS40676 Psychz Networks" })
      }
      // ipwho.is corre en paralelo y responde rápido: el lento es solo IPLogs.
      if (target.includes("ipwho.is")) {
        return json({ success: true, country_code: "BR", connection: { asn: 40676, org: "Psychz Networks" } })
      }
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(
          () => resolve(json({ verdict: "vpn_detected", is_vpn: true, is_proxy: true, signals: [] })),
          ipLatencyMs,
        )
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer)
          reject(new DOMException("The operation was aborted.", "AbortError"))
        })
      })
    }) as typeof fetch

    const intel = await lookupIpIntel("140.174.187.15", "UA/1")
    assert.ok(intel)
    assert.equal(intel.risk, "vpn")
  })

  it("sin nada que registrar → null", async () => {
    globalThis.fetch = (async () => {
      throw new Error("both down")
    }) as typeof fetch
    assert.equal(await lookupIpIntel("8.8.8.8", null), null)
  })
})

describe("geolocate — no-regresión del contrato previo (S12)", () => {
  it("devuelve 'City, Region'", async () => {
    process.env.IPINFO_TOKEN = "tok"
    globalThis.fetch = (async () => json({ city: "Cordoba", region: "Cordoba" })) as typeof fetch
    assert.equal(await geolocate("8.8.8.8"), "Cordoba, Cordoba")
  })

  it("no-op sin token y con IP privada", async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return json({})
    }) as typeof fetch
    assert.equal(await geolocate("8.8.8.8"), null)
    process.env.IPINFO_TOKEN = "tok"
    assert.equal(await geolocate("10.0.0.1"), null)
    assert.equal(calls, 0)
  })

  it("proveedor caído → null, sin lanzar", async () => {
    process.env.IPINFO_TOKEN = "tok"
    globalThis.fetch = (async () => {
      throw new Error("boom")
    }) as typeof fetch
    assert.equal(await geolocate("8.8.8.8"), null)
  })
})
