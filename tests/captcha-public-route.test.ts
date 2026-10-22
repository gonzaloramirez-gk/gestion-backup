/**
 * `GET /api/public/captcha` — auth fail-closed, rango y shape público.
 *
 * Cubre S1–S3 de `odd/tasks/captcha-public-dashboard.md`. El caso del cache
 * nació de un blocker real de la verificación independiente: con
 * `Cache-Control: public, s-maxage=600` el CDN de Vercel cachea la respuesta
 * por URL (y `Vary`) — y `x-api-token` no entra en la clave —, así que el 200
 * autenticado se servía después a cualquiera que pegara sin header. El
 * chequeo del secreto nunca corría.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { GET } from "@/app/api/public/captcha/route";
import { todayISO } from "@/lib/domain/date";
import { upsertCaptchaTasks } from "@/lib/db/repos/captcha-tasks";
import { resetRateLimits } from "@/lib/services/rate-limit";

import { resetDb, testDb } from "./helpers/db";

const SECRET = "secreto-de-prueba-1234567890";
const ENV = "CAPTCHA_PUBLIC_SECRET";

/** Epoch (segundos) de las 12:00 ART de una fecha — ART es UTC-3 fijo. */
function epochAt(artDate: string): number {
  return Date.parse(`${artDate}T12:00:00-03:00`) / 1000;
}

function daysBefore(isoDate: string, days: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`) - days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function task(id: string, reason: string, email: string, artDate: string) {
  const at = epochAt(artDate);
  return {
    id,
    phone_id: null,
    host: null,
    provider: null,
    completion_reason: reason,
    completed_by: email,
    created_at: at,
    claimed_at: at,
    completed_at: at,
  };
}

function call(query = "", headers: Record<string, string> = {}, method = "GET"): Promise<Response> {
  return GET(new Request(`http://localhost/api/public/captcha${query}`, { method, headers }));
}

async function body(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

/** Hoy: 1 solved + 1 banned de sofia, 1 timeout de otro. Ayer: 1 solved de sofia. */
async function seed(): Promise<{ today: string; yesterday: string }> {
  const today = todayISO();
  const yesterday = daysBefore(today, 1);
  await upsertCaptchaTasks([
    task("cap-hoy-1", "solved", "sofia.mercuri@grupokelsoft.com", today),
    task("cap-hoy-2", "profile_banned", "sofia.mercuri@grupokelsoft.com", today),
    task("cap-hoy-3", "timed_out", "solo.timeouts@grupokelsoft.com", today),
    task("cap-ayer-1", "solved", "sofia.mercuri@grupokelsoft.com", yesterday),
  ]);
  return { today, yesterday };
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
    const response = await call("", { "x-api-token": "malo" });
    assert.equal(response.status, 403);
    const payload = await body(response);
    assert.deepEqual(payload, { ok: false, error: "Prohibido." });
    assert.equal(JSON.stringify(payload).includes(SECRET), false);
  });

  it("variable ausente responde 500 y NUNCA datos (fail-closed)", async () => {
    delete process.env[ENV];
    const response = await call("", { "x-api-token": SECRET });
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
      const response = await call("", headers);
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
    assert.equal((await call("", { "x-api-token": SECRET.slice(0, -1) })).status, 403);
    assert.equal((await call("", { "x-api-token": `${SECRET}extra` })).status, 403);
  });

  it("acepta x-api-token y Authorization: Bearer válidos", async () => {
    assert.equal((await call("", { "x-api-token": SECRET })).status, 200);
    assert.equal((await call("", { authorization: `Bearer ${SECRET}` })).status, 200);
  });

  it("el módulo solo expone GET — cualquier otro método lo rechaza el framework (405)", async () => {
    const route = await import("@/app/api/public/captcha/route");
    const handlers = Object.keys(route).filter((key) => /^[A-Z]+$/.test(key));
    assert.deepEqual(handlers, ["GET"]);
  });

  it("el rate limit por IP corre ANTES de comparar el secreto (429 con Retry-After)", async () => {
    for (let i = 0; i < 30; i += 1) await call();
    const blocked = await call("", { "x-api-token": SECRET });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
  });
});

describe("GET /api/public/captcha — rango (S1)", () => {
  it("sin parámetros devuelve HOY y sólo hoy", async () => {
    const { today } = await seed();
    const payload = await body(await call("", { "x-api-token": SECRET }));
    assert.deepEqual(payload.range, { desde: today, hasta: today });
    assert.deepEqual(payload.totals, { taken: 3, completed: 1, banned: 1, timedOut: 1 });
  });

  it("con desde/hasta devuelve el rango pedido completo", async () => {
    const { today, yesterday } = await seed();
    const payload = await body(
      await call(`?desde=${yesterday}&hasta=${today}`, { "x-api-token": SECRET }),
    );
    assert.deepEqual(payload.range, { desde: yesterday, hasta: today });
    assert.deepEqual(payload.totals, { taken: 4, completed: 2, banned: 1, timedOut: 1 });
  });

  it("un solo día elegido (desde=hasta) acota la lectura", async () => {
    const { yesterday } = await seed();
    const payload = await body(
      await call(`?desde=${yesterday}&hasta=${yesterday}`, { "x-api-token": SECRET }),
    );
    assert.deepEqual(payload.range, { desde: yesterday, hasta: yesterday });
    assert.deepEqual(payload.totals, { taken: 1, completed: 1, banned: 0, timedOut: 0 });
  });

  it("sólo `desde` o sólo `hasta` resuelven ese único día", async () => {
    const { yesterday } = await seed();
    const onlyDesde = await body(await call(`?desde=${yesterday}`, { "x-api-token": SECRET }));
    assert.deepEqual(onlyDesde.range, { desde: yesterday, hasta: yesterday });
    const onlyHasta = await body(await call(`?hasta=${yesterday}`, { "x-api-token": SECRET }));
    assert.deepEqual(onlyHasta.range, { desde: yesterday, hasta: yesterday });
  });

  it("rechaza 400 con motivo una fecha mal formada, en vez de caer a hoy", async () => {
    const response = await call("?desde=20-10-2026", { "x-api-token": SECRET });
    assert.equal(response.status, 400);
    const payload = await body(response);
    assert.equal("totals" in payload, false);
    assert.match(String(payload.error), /desde/);
  });

  it("rechaza 400 un rango invertido", async () => {
    const response = await call("?desde=2026-10-20&hasta=2026-10-01", { "x-api-token": SECRET });
    assert.equal(response.status, 400);
    assert.match(String((await body(response)).error), /posterior/);
  });

  it("rechaza 400 un rango más largo que el tope y no lo recorta", async () => {
    const response = await call("?desde=2026-01-01&hasta=2026-12-31", { "x-api-token": SECRET });
    assert.equal(response.status, 400);
    assert.match(String((await body(response)).error), /31/);
  });
});

describe("GET /api/public/captcha — shape público (S2) y cache (S3)", () => {
  it("responde sólo generatedAt/range/totals/ranking, sin emails completos ni otras tablas", async () => {
    await seed();
    const response = await call("", { "x-api-token": SECRET });
    assert.equal(response.status, 200);
    const payload = await body(response);
    assert.deepEqual(Object.keys(payload).sort(), ["generatedAt", "range", "ranking", "totals"]);
    const serialized = JSON.stringify(payload);
    assert.equal(serialized.includes("@"), false, "el cuerpo no puede exponer direcciones de correo");
    assert.equal(serialized.includes("password_hash"), false);
    assert.deepEqual(payload.ranking, [{ name: "Sofia Mercuri", completed: 1, banned: 1, total: 2 }]);
  });

  it("la respuesta autenticada no puede quedar en un cache compartido (S3)", async () => {
    await seed();
    const cacheControl = (await call("", { "x-api-token": SECRET })).headers.get("cache-control") ?? "";
    assert.equal(/s-maxage|stale-while-revalidate/.test(cacheControl), false, `cacheable en CDN: ${cacheControl}`);
    assert.equal(/\bpublic\b/.test(cacheControl), false, `cacheable en CDN: ${cacheControl}`);
    assert.match(cacheControl, /no-store/);
  });
});
