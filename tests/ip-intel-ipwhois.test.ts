/**
 * Fallback de geolocalización por IP: ipwho.is (2026-12-17).
 *
 * IPinfo sigue siendo el proveedor primario; ipwho.is (endpoint público sin
 * key, HTTPS) se consulta SOLO si IPinfo no devuelve dato (caído, timeout,
 * non-ok). Reglas pineadas:
 * 1. Mapeo al mismo shape que IPinfo: country = country_code (2 letras, como
 *    IPinfo), asn = "AS<n>", org = connection.org/isp, location = "City, Region".
 * 2. Si IPinfo responde bien, ipwho.is NO se llama (secuencial, no duplica).
 * 3. Si IPinfo falla, ipwho.is rescata el login; el resultado queda cacheado.
 * 4. Sin IPINFO_TOKEN se mantiene el no-op histórico (cero fetch).
 * 5. Si ambos fallan, nunca lanza.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { geolocate } from "@/lib/services/geolocate";
import { lookupIpIntel, resetIpIntelCache, toIpwhoisData } from "@/lib/services/ip-intel";

const originalFetch = globalThis.fetch;
const originalToken = process.env.IPINFO_TOKEN;

beforeEach(() => {
  resetIpIntelCache();
  delete process.env.IPINFO_TOKEN;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalToken === undefined) delete process.env.IPINFO_TOKEN;
  else process.env.IPINFO_TOKEN = originalToken;
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const IPWHO_BODY = {
  ip: "45.82.245.81",
  success: true,
  type: "IPv4",
  country: "Argentina",
  country_code: "AR",
  region: "Santa Fe",
  city: "Rosario",
  connection: { asn: 7303, org: "Telecom Argentina S.A.", isp: "Telecom Argentina S.A." },
};

describe("toIpwhoisData — mapeo al shape de IPinfo", () => {
  it("country usa country_code (2 letras, igual que IPinfo); asn/org/location salen de connection y city/region", () => {
    assert.deepEqual(toIpwhoisData(IPWHO_BODY), {
      country: "AR",
      asn: "AS7303",
      org: "Telecom Argentina S.A.",
      location: "Rosario, Santa Fe",
    });
  });

  it("success:false, payload basura o vacío → null (tratado como sin dato)", () => {
    assert.equal(toIpwhoisData({ success: false, message: "Invalid IP" }), null);
    assert.equal(toIpwhoisData(null), null);
    assert.equal(toIpwhoisData("nope"), null);
    assert.equal(toIpwhoisData({}), null);
  });

  it("tolerante a campos faltantes o con tipo raro", () => {
    const data = toIpwhoisData({ country_code: "ar", connection: { asn: "7303", isp: "Fallback ISP" } });
    assert.ok(data);
    assert.equal(data.country, "AR");
    assert.equal(data.asn, "AS7303");
    assert.equal(data.org, "Fallback ISP");
    assert.equal(data.location, null);
  });
});

describe("ipinfoFor con fallback a ipwho.is", () => {
  it("IPinfo caído (non-ok) → rescata ipwho.is sin credenciales, y el resultado se cachea", async () => {
    process.env.IPINFO_TOKEN = "tok";
    let ipinfoCalls = 0;
    let ipwhoCalls = 0;
    let ipwhoAuth: string | undefined;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("ipinfo.io")) {
        ipinfoCalls++;
        return json({ error: "down" }, 503);
      }
      if (target.includes("ipwho.is")) {
        ipwhoCalls++;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        ipwhoAuth = headers["authorization"] ?? headers["Authorization"];
        assert.doesNotMatch(target, /token=/);
        return json(IPWHO_BODY);
      }
      return json({ verdict: "clean", ip_vpn: false, ip_info: { is_proxy: false }, signals: [] });
    }) as typeof fetch;

    const intel = await lookupIpIntel("45.82.245.81", null);
    assert.ok(intel);
    assert.equal(intel.ipinfo?.country, "AR");
    assert.equal(intel.ipinfo?.asn, "AS7303");
    assert.equal(intel.ipinfo?.org, "Telecom Argentina S.A.");
    assert.equal(intel.ipinfo?.location, "Rosario, Santa Fe");
    assert.equal(ipinfoCalls, 1);
    assert.equal(ipwhoCalls, 1);
    assert.equal(ipwhoAuth, undefined);

    // Cache por IP: el segundo login no repite ninguno de los dos.
    await lookupIpIntel("45.82.245.81", null);
    assert.equal(ipinfoCalls, 1);
    assert.equal(ipwhoCalls, 1);
  });

  it("IPinfo responde bien → ipwho.is NO se llama", async () => {
    process.env.IPINFO_TOKEN = "tok";
    let ipwhoCalls = 0;
    globalThis.fetch = (async (url: unknown) => {
      const target = String(url);
      if (target.includes("ipinfo.io")) {
        return json({ city: "Rosario", region: "Santa Fe", country: "AR", org: "AS7303 Telecom" });
      }
      if (target.includes("ipwho.is")) {
        ipwhoCalls++;
        return json(IPWHO_BODY);
      }
      return json({ verdict: "clean", ip_info: { is_proxy: false }, signals: [] });
    }) as typeof fetch;

    const intel = await lookupIpIntel("45.82.245.81", null);
    assert.ok(intel);
    assert.equal(intel.ipinfo?.country, "AR");
    assert.equal(ipwhoCalls, 0);
  });

  it("ambos proveedores caídos → null, nunca lanza", async () => {
    process.env.IPINFO_TOKEN = "tok";
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    assert.equal(await lookupIpIntel("45.82.245.81", null), null);
  });

  it("sin IPINFO_TOKEN sigue siendo no-op histórico: cero fetch", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return json(IPWHO_BODY);
    }) as typeof fetch;
    assert.equal(await geolocate("8.8.8.8"), null);
    assert.equal(calls, 0);
  });
});
