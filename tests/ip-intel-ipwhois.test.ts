/**
 * Doble proveedor de geolocalización del login: IPinfo + ipwho.is EN PARALELO
 * (2026-12-17). Reemplaza el viejo fallback secuencial: los dos proveedores se
 * consultan siempre al mismo tiempo — si IPinfo está caído, ipwho.is igual se
 * pidió; si ipwho.is está caído, IPinfo igual se pidió.
 *
 * Reglas pineadas:
 * 1. Mapeo de ipwho.is al shape `IpinfoData`: country = country_code (2 letras,
 *    como IPinfo), asn = "AS<n>", org = connection.org/isp, location =
 *    "City, Region".
 * 2. IPinfo, ipwho.is e IPLogs arrancan JUNTOS (ninguno espera al otro).
 * 3. Cada proveedor falla por separado; si uno cae, el otro igual devuelve.
 * 4. Cache por IP para cada proveedor: el segundo login no repite ninguno.
 * 5. Sin IPINFO_TOKEN, IPinfo no se llama (contrato previo) pero ipwho.is sí
 *    (endpoint público sin credenciales).
 * 6. Ambos caídos (y sin IPLogs) → null, nunca lanza.
 * 7. Persistencia (migración 126): columnas ipwho_* nullable en login_logs;
 *    updateIpIntel guarda ambos proveedores y la lectura los devuelve.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { geolocate } from "@/lib/services/geolocate";
import { lookupIpIntel, resetIpIntelCache, toIpwhoisData } from "@/lib/services/ip-intel";
import { insertLog, listUnmatched, updateIpIntel } from "@/lib/db/repos/login-logs";
import { resetDb, testDb } from "./helpers/db";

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

const IPINFO_BODY = { city: "Rosario", region: "Santa Fe", country: "AR", org: "AS7303 Telecom Argentina" };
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
const IPLOGS_CLEAN = { verdict: "clean", is_vpn: false, ip_info: { is_proxy: false }, signals: [] };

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

describe("lookupIpIntel — IPinfo e ipwho.is en paralelo", () => {
  beforeEach(() => {
    process.env.IPINFO_TOKEN = "tok";
  });

  it("pide los dos proveedores al mismo tiempo y guarda ambos resultados", async () => {
    let ipinfoCalls = 0;
    let ipwhoCalls = 0;
    let iplogsCalls = 0;
    let ipwhoStarted = false;
    let serial = false;
    let ipwhoAuth: string | undefined;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("ipinfo.io")) {
        ipinfoCalls++;
        // IPinfo no responde hasta que ipwho.is ya arrancó: si los proveedores
        // se pidieran en serie, este loop agota el deadline y marca `serial`.
        const deadline = Date.now() + 150;
        while (!ipwhoStarted && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        if (!ipwhoStarted) serial = true;
        return json(IPINFO_BODY);
      }
      if (target.includes("ipwho.is")) {
        ipwhoCalls++;
        ipwhoStarted = true;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        ipwhoAuth = headers["authorization"] ?? headers["Authorization"];
        assert.doesNotMatch(target, /token=/);
        return json(IPWHO_BODY);
      }
      if (target.includes("iplogs.com")) {
        iplogsCalls++;
        return json(IPLOGS_CLEAN);
      }
      throw new Error(`URL inesperada: ${target}`);
    }) as typeof fetch;

    const intel = await lookupIpIntel("45.82.245.81", null);
    assert.ok(intel);
    assert.equal(serial, false, "los proveedores deben correr en paralelo, no en serie");
    assert.equal(ipinfoCalls, 1);
    assert.equal(ipwhoCalls, 1);
    assert.equal(iplogsCalls, 1);
    assert.equal(ipwhoAuth, undefined);
    assert.equal(intel.ipinfo?.country, "AR");
    assert.equal(intel.ipinfo?.asn, "AS7303");
    assert.equal(intel.ipinfo?.org, "Telecom Argentina");
    assert.equal(intel.ipinfo?.location, "Rosario, Santa Fe");
    assert.equal(intel.ipwhois?.country, "AR");
    assert.equal(intel.ipwhois?.asn, "AS7303");
    assert.equal(intel.ipwhois?.org, "Telecom Argentina S.A.");
    assert.equal(intel.ipwhois?.location, "Rosario, Santa Fe");
  });

  it("si IPinfo está caído, ipwho.is igual se consultó y devuelve su dato", async () => {
    let ipwhoCalls = 0;
    globalThis.fetch = (async (url: unknown) => {
      const target = String(url);
      if (target.includes("ipinfo.io")) return json({ error: "down" }, 503);
      if (target.includes("ipwho.is")) {
        ipwhoCalls++;
        return json(IPWHO_BODY);
      }
      return json(IPLOGS_CLEAN);
    }) as typeof fetch;

    const intel = await lookupIpIntel("45.82.245.81", null);
    assert.ok(intel);
    assert.equal(intel.ipinfo, null);
    assert.equal(intel.ipwhois?.country, "AR");
    assert.equal(intel.ipwhois?.location, "Rosario, Santa Fe");
    assert.equal(ipwhoCalls, 1);
  });

  it("si ipwho.is está caído, IPinfo igual devuelve lo suyo", async () => {
    globalThis.fetch = (async (url: unknown) => {
      const target = String(url);
      if (target.includes("ipinfo.io")) return json(IPINFO_BODY);
      if (target.includes("ipwho.is")) return json({ error: "down" }, 500);
      return json(IPLOGS_CLEAN);
    }) as typeof fetch;

    const intel = await lookupIpIntel("45.82.245.81", null);
    assert.ok(intel);
    assert.equal(intel.ipinfo?.country, "AR");
    assert.equal(intel.ipwhois, null);
  });

  it("cachea por IP: el segundo login no repite ninguna consulta", async () => {
    let ipinfoCalls = 0;
    let ipwhoCalls = 0;
    let iplogsCalls = 0;
    globalThis.fetch = (async (url: unknown) => {
      const target = String(url);
      if (target.includes("ipinfo.io")) {
        ipinfoCalls++;
        return json(IPINFO_BODY);
      }
      if (target.includes("ipwho.is")) {
        ipwhoCalls++;
        return json(IPWHO_BODY);
      }
      iplogsCalls++;
      return json(IPLOGS_CLEAN);
    }) as typeof fetch;

    await lookupIpIntel("45.82.245.81", null);
    await lookupIpIntel("45.82.245.81", null);
    assert.equal(ipinfoCalls, 1);
    assert.equal(ipwhoCalls, 1);
    assert.equal(iplogsCalls, 1);
  });

  it("ambos proveedores caídos y sin IPLogs → null, nunca lanza", async () => {
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    assert.equal(await lookupIpIntel("45.82.245.81", null), null);
  });
});

describe("sin IPINFO_TOKEN", () => {
  it("IPinfo no se llama (contrato previo), pero ipwho.is sí: endpoint público", async () => {
    let ipinfoCalls = 0;
    let ipwhoCalls = 0;
    globalThis.fetch = (async (url: unknown) => {
      const target = String(url);
      if (target.includes("ipinfo.io")) {
        ipinfoCalls++;
        return json(IPINFO_BODY);
      }
      if (target.includes("ipwho.is")) {
        ipwhoCalls++;
        return json(IPWHO_BODY);
      }
      return json(IPLOGS_CLEAN);
    }) as typeof fetch;

    const intel = await lookupIpIntel("45.82.245.81", null);
    assert.ok(intel);
    assert.equal(ipinfoCalls, 0);
    assert.equal(ipwhoCalls, 1);
    assert.equal(intel.ipinfo, null);
    assert.equal(intel.ipwhois?.country, "AR");
  });

  it("geolocate mantiene el contrato previo: no-op sin token, cero fetch", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return json(IPWHO_BODY);
    }) as typeof fetch;
    assert.equal(await geolocate("8.8.8.8"), null);
    assert.equal(calls, 0);
  });
});

describe("migración 126 — persistencia de ambos proveedores en login_logs", () => {
  beforeEach(async () => {
    await resetDb();
    await testDb();
  });

  it("columnas ipwho_* nullable y updateIpIntel guarda/lee IPinfo e ipwho.is", async () => {
    const db = await testDb();
    const info = await db.execute("PRAGMA table_info(login_logs)");
    const cols = Object.fromEntries(info.rows.map((r) => [String(r.name), Number(r.notnull)]));
    for (const column of ["ipwho_country", "ipwho_asn", "ipwho_org", "ipwho_location"]) {
      assert.ok(column in cols, `${column} debe existir`);
      assert.equal(cols[column], 0, `${column} debe ser nullable`);
    }

    const log = await insertLog({
      personId: null,
      email: "ipwho@example.com",
      loggedInAt: new Date().toISOString(),
      ip: "45.82.245.81",
      userAgent: "UA",
      matched: false,
    });
    await updateIpIntel(log.id, {
      ipinfo: { country: "AR", asn: "AS7303", org: "Telecom Argentina", location: "Rosario, Santa Fe" },
      ipwhois: {
        country: "AR",
        asn: "AS7303",
        org: "Telecom Argentina S.A.",
        location: "Rosario, Santa Fe",
      },
      iplogs: null,
      risk: "none",
    });

    const row = (await listUnmatched(10)).find((r) => r.id === log.id);
    assert.ok(row);
    assert.equal(row.location, null, "la columna location la sigue escribiendo geolocate (IPinfo)");
    assert.equal(row.ipCountry, "AR");
    assert.equal(row.ipAsn, "AS7303");
    assert.equal(row.ipOrg, "Telecom Argentina");
    assert.equal(row.ipwhoCountry, "AR");
    assert.equal(row.ipwhoAsn, "AS7303");
    assert.equal(row.ipwhoOrg, "Telecom Argentina S.A.");
    assert.equal(row.ipwhoLocation, "Rosario, Santa Fe");
  });
});
