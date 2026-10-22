/**
 * `GET /captcha/stats` en el server del VPS — la superficie que usa producción.
 *
 * El endpoint público vive en el worker del VPS (no en Vercel): este test arranca
 * el `node:http` real y le pega por HTTP, así cubre el dispatch de rutas, la
 * traducción a node:http y el fail-closed del secreto, no sólo el núcleo.
 *
 * Contrato en `odd/tasks/captcha-public-dashboard.md`.
 */
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";

import { todayISO } from "@/lib/domain/date";
import { upsertCaptchaTasks } from "@/lib/db/repos/captcha-tasks";
import { startIngestServer } from "@/lib/services/ingest-intake";

import { resetDb, testDb } from "./helpers/db";

const SECRET = "secreto-captcha-vps-1234567890";
const ENV = "CAPTCHA_PUBLIC_SECRET";

let server: Server;
let base = "";

function epochAt(artDate: string): number {
  return Date.parse(`${artDate}T12:00:00-03:00`) / 1000;
}

function daysBefore(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

async function get(
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown>; cacheControl: string | null }> {
  const response = await fetch(`${base}${path}`, { headers });
  return {
    status: response.status,
    json: (await response.json()) as Record<string, unknown>,
    cacheControl: response.headers.get("cache-control"),
  };
}

before(async () => {
  const started = await startIngestServer(0);
  server = started.server;
  base = `http://127.0.0.1:${started.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
});

beforeEach(async () => {
  process.env[ENV] = SECRET;
  await resetDb();
  await testDb();
});

describe("VPS GET /captcha/stats — auth fail-closed", () => {
  it("sin header responde 401 y no filtra nada", async () => {
    const { status, json } = await get("/captcha/stats");
    assert.equal(status, 401);
    assert.deepEqual(json, { ok: false, error: "No autorizado." });
  });

  it("secreto inválido responde 403", async () => {
    const { status, json } = await get("/captcha/stats", { "x-api-token": "malo" });
    assert.equal(status, 403);
    assert.deepEqual(json, { ok: false, error: "Prohibido." });
    assert.equal(JSON.stringify(json).includes(SECRET), false);
  });

  it("variable sin configurar responde 500", async () => {
    delete process.env[ENV];
    const { status } = await get("/captcha/stats", { "x-api-token": SECRET });
    assert.equal(status, 500);
  });

  it("un x-api-token repetido no autentica (Node lo une con ', ' y no matchea)", async () => {
    const response = await fetch(`${base}/captcha/stats`, { headers: [["x-api-token", SECRET], ["x-api-token", SECRET]] });
    assert.notEqual(response.status, 200);
    const json = (await response.json()) as Record<string, unknown>;
    assert.equal("totals" in json, false);
  });

  it("acepta Authorization: Bearer con el secreto", async () => {
    const { status } = await get("/captcha/stats", { authorization: `Bearer ${SECRET}` });
    assert.equal(status, 200);
  });
});

describe("VPS GET /captcha/stats — rango y shape", () => {
  it("sin parámetros devuelve hoy y sólo hoy", async () => {
    const today = todayISO();
    await upsertCaptchaTasks([
      {
        id: "vps-hoy",
        phone_id: null,
        host: null,
        provider: null,
        completion_reason: "solved",
        completed_by: "sofia.mercuri@grupokelsoft.com",
        created_at: epochAt(today),
        claimed_at: epochAt(today),
        completed_at: epochAt(today),
      },
      {
        id: "vps-ayer",
        phone_id: null,
        host: null,
        provider: null,
        completion_reason: "solved",
        completed_by: "sofia.mercuri@grupokelsoft.com",
        created_at: epochAt(daysBefore(today, 1)),
        claimed_at: epochAt(daysBefore(today, 1)),
        completed_at: epochAt(daysBefore(today, 1)),
      },
    ]);

    const { status, json } = await get("/captcha/stats", { "x-api-token": SECRET });
    assert.equal(status, 200);
    assert.deepEqual(json.range, { desde: today, hasta: today });
    assert.deepEqual(json.totals, { taken: 1, completed: 1, banned: 0, timedOut: 0 });
    assert.equal(JSON.stringify(json).includes("@"), false, "el cuerpo no puede exponer emails");
  });

  it("con rango devuelve ese rango", async () => {
    const yesterday = daysBefore(todayISO(), 1);
    const { json } = await get(`/captcha/stats?desde=${yesterday}&hasta=${yesterday}`, { "x-api-token": SECRET });
    assert.deepEqual(json.range, { desde: yesterday, hasta: yesterday });
  });

  it("un rango inválido responde 400 con el motivo", async () => {
    const { status, json } = await get("/captcha/stats?desde=2026-10-01&hasta=2026-12-31", {
      "x-api-token": SECRET,
    });
    assert.equal(status, 400);
    assert.match(String(json.error), /31/);
  });

  it("nunca es cacheable", async () => {
    const { cacheControl } = await get("/captcha/stats", { "x-api-token": SECRET });
    assert.match(cacheControl ?? "", /no-store/);
  });
});

describe("VPS server — el resto de las rutas no cambió", () => {
  it("/health sigue sin secreto", async () => {
    const response = await fetch(`${base}/health`);
    assert.equal(response.status, 200);
  });

  it("POST a /captcha/stats responde 405", async () => {
    const response = await fetch(`${base}/captcha/stats`, { method: "POST" });
    assert.equal(response.status, 405);
  });

  it("una ruta desconocida sigue siendo 404", async () => {
    const { status } = await get("/captcha/otra");
    assert.equal(status, 404);
  });

  it("/api/captcha/stats NO existe en el server: el proxy es quien recorta /api", async () => {
    const { status } = await get("/api/captcha/stats", { "x-api-token": SECRET });
    assert.equal(status, 404);
  });
});
