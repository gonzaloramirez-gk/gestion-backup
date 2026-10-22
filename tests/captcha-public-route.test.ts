/**
 * `GET /api/public/captcha` — auth fail-closed, shape público y cache.
 *
 * Cubre S2/S3 de `odd/tasks/captcha-public-dashboard.md`. El caso del cache
 * nació de un blocker real de la verificación independiente: con
 * `Cache-Control: public, s-maxage=600` el CDN de Vercel cachea la respuesta
 * por URL (y `Vary`) — y `x-api-token` no entra en la clave —, así que el 200
 * autenticado se servía después a cualquiera que pegara sin header. El
 * chequeo del secreto nunca corría.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { GET } from "@/app/api/public/captcha/route";
import { upsertCaptchaTasks } from "@/lib/db/repos/captcha-tasks";
import { resetRateLimits } from "@/lib/services/rate-limit";

import { resetDb, testDb } from "./helpers/db";

const SECRET = "secreto-de-prueba-1234567890";
const ENV = "CAPTCHA_PUBLIC_SECRET";

function call(headers: Record<string, string> = {}, method = "GET"): Promise<Response> {
  return GET(new Request("http://localhost/api/public/captcha", { method, headers }));
}

async function body(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function seed(): Promise<void> {
  await upsertCaptchaTasks([
    {
      id: "cap-1",
      phone_id: null,
      host: null,
      provider: null,
      completion_reason: "solved",
      completed_by: "sofia.mercuri@grupokelsoft.com",
      created_at: 1,
      claimed_at: 2,
      completed_at: 3,
    },
    {
      id: "cap-2",
      phone_id: null,
      host: null,
      provider: null,
      completion_reason: "profile_banned",
      completed_by: "sofia.mercuri@grupokelsoft.com",
      created_at: 1,
      claimed_at: 2,
      completed_at: 3,
    },
    {
      id: "cap-3",
      phone_id: null,
      host: null,
      provider: null,
      completion_reason: "timed_out",
      completed_by: "solo.timeouts@grupokelsoft.com",
      created_at: 1,
      claimed_at: 2,
      completed_at: 3,
    },
  ]);
}

beforeEach(async () => {
  process.env[ENV] = SECRET;
  resetRateLimits();
  await resetDb();
  await testDb();
});

afterEach(() => {
  delete process.env[ENV];
});

describe("GET /api/public/captcha — auth fail-closed (S3)", () => {
  it("sin header responde 401 con envelope JSON (nunca un redirect a /login)", async () => {
    const response = await call();
    assert.equal(response.status, 401);
    assert.deepEqual(await body(response), { ok: false, error: "No autorizado." });
  });

  it("secreto inválido responde 403 y no filtra el secreto en el error", async () => {
    const response = await call({ "x-api-token": "malo" });
    assert.equal(response.status, 403);
    const payload = await body(response);
    assert.deepEqual(payload, { ok: false, error: "Prohibido." });
    assert.equal(JSON.stringify(payload).includes(SECRET), false);
  });

  it("variable ausente responde 500 y NUNCA datos (fail-closed)", async () => {
    delete process.env[ENV];
    const response = await call({ "x-api-token": SECRET });
    assert.equal(response.status, 500);
    assert.deepEqual(await body(response), { ok: false, error: "Endpoint no configurado." });
  });

  it("header vacío, Bearer sin token, Bearer mal formado u otro scheme NO llegan a los datos", async () => {
    const cases: Record<string, string>[] = [
      { "x-api-token": "" },
      { authorization: "Bearer" },
      { authorization: "Bearer   " },
      { authorization: "Bearer malo" },
      { authorization: `Basic ${SECRET}` },
    ];
    for (const headers of cases) {
      const response = await call(headers);
      assert.notEqual(response.status, 200, JSON.stringify(headers));
      assert.equal("totals" in (await body(response)), false, JSON.stringify(headers));
    }
  });

  it("un x-api-token duplicado con el valor válido no autentica", async () => {
    const headers = new Headers();
    headers.append("x-api-token", SECRET);
    headers.append("x-api-token", SECRET);
    const response = await GET(new Request("http://localhost/api/public/captcha", { headers }));
    assert.equal(response.status, 403);
  });

  it("un token de longitud distinta responde 403 en los dos sentidos", async () => {
    assert.equal((await call({ "x-api-token": SECRET.slice(0, -1) })).status, 403);
    assert.equal((await call({ "x-api-token": `${SECRET}extra` })).status, 403);
  });

  it("acepta x-api-token y Authorization: Bearer válidos", async () => {
    assert.equal((await call({ "x-api-token": SECRET })).status, 200);
    assert.equal((await call({ authorization: `Bearer ${SECRET}` })).status, 200);
  });

  it("el módulo solo expone GET — cualquier otro método lo rechaza el framework (405)", async () => {
    const route = await import("@/app/api/public/captcha/route");
    const handlers = Object.keys(route).filter((key) => /^[A-Z]+$/.test(key));
    assert.deepEqual(handlers, ["GET"]);
  });

  it("el rate limit por IP corre ANTES de comparar el secreto (429 con Retry-After)", async () => {
    for (let i = 0; i < 30; i += 1) await call();
    const blocked = await call({ "x-api-token": SECRET });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
  });
});

describe("GET /api/public/captcha — shape público (S2) y cache (S3)", () => {
  it("responde solo generatedAt/totals/ranking, sin emails completos ni otras tablas", async () => {
    await seed();
    const response = await call({ "x-api-token": SECRET });
    assert.equal(response.status, 200);
    const payload = await body(response);
    assert.deepEqual(Object.keys(payload).sort(), ["generatedAt", "ranking", "totals"]);
    const serialized = JSON.stringify(payload);
    assert.equal(serialized.includes("@"), false, "el cuerpo no puede exponer direcciones de correo");
    assert.equal(serialized.includes("password_hash"), false);
    assert.deepEqual(payload.totals, { taken: 3, completed: 1, banned: 1, timedOut: 1 });
    assert.deepEqual(payload.ranking, [{ name: "Sofia Mercuri", completed: 1, banned: 1, total: 2 }]);
  });

  it("la respuesta autenticada no puede quedar en un cache compartido (S3)", async () => {
    await seed();
    const cacheControl = (await call({ "x-api-token": SECRET })).headers.get("cache-control") ?? "";
    assert.equal(/s-maxage|stale-while-revalidate/.test(cacheControl), false, `cacheable en CDN: ${cacheControl}`);
    assert.equal(/\bpublic\b/.test(cacheControl), false, `cacheable en CDN: ${cacheControl}`);
    assert.match(cacheControl, /no-store/);
  });
});
