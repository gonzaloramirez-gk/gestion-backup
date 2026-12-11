/**
 * Fase 2 (optimización CPU Vercel): los loaders calientes de solo-lectura
 * reutilizan el cálculo reciente vía withReadCache.
 *
 * Propiedades pineadas:
 * 1. Con TTL > 0, dos lecturas seguidas sin escrituras devuelven la MISMA
 *    instancia (la segunda no recomputa).
 * 2. Una escritura por API (repo) se ve de inmediato: la clave incluye la
 *    versión de datos, así que el TTL no sirve datos viejos tras un write.
 * 3. Con TTL = 0 cada lectura es nueva (comportamiento sin caché intacto).
 *
 * NO se envuelve listDeliveriesByRange (contrato de frescura pinneado en
 * tests/read-cache.test.ts) ni preloadRpcMatches (muta sus inputs).
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Client } from "@libsql/client";

import { upsertInitiative } from "@/lib/db/repos/initiatives";
import { listInitiatives } from "@/lib/db/repos/initiatives-switch";
import { insertMember, listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch";
import { clearReadCache } from "@/lib/db/read-cache";
import { readCaptchaRangeSummaries } from "@/lib/services/captcha-rollup";
import { resetDb, testDb } from "./helpers/db";

let db: Client;

beforeEach(async () => {
  await resetDb();
  db = await testDb();
  clearReadCache();
});

afterEach(() => {
  process.env.READ_CACHE_TTL_MS = "0";
  clearReadCache();
});

const SCHEMA_A = "55555555-5555-5555-5555-555555555555";
const SCHEMA_B = "66666666-6666-6666-6666-666666666666";
const DAY = "2026-11-20";

describe("listInitiatives (switch) — caché de catálogo", () => {
  it("TTL > 0: segunda lectura reutiliza la instancia; una escritura por API se ve ya", async () => {
    process.env.READ_CACHE_TTL_MS = "60000";
    await upsertInitiative({ schemaId: SCHEMA_A, name: "Init A" });

    const first = await listInitiatives();
    const second = await listInitiatives();
    assert.equal(first.length, 1);
    assert.strictEqual(second, first, "sin escrituras de por medio, la segunda lectura no recomputa");

    await upsertInitiative({ schemaId: SCHEMA_B, name: "Init B" });
    const third = await listInitiatives();
    assert.equal(third.length, 2, "la escritura por API invalida la entrada cacheada (versión de datos)");
  });

  it("TTL = 0: cada lectura es nueva (sin caché)", async () => {
    process.env.READ_CACHE_TTL_MS = "0";
    const first = await listInitiatives();
    const second = await listInitiatives();
    assert.notStrictEqual(second, first);
    assert.deepEqual(second, first);
  });
});

describe("listMembersGlobalWithPerson (switch) — caché de roster global", () => {
  it("TTL > 0: segunda lectura reutiliza la instancia con los mismos valores", async () => {
    process.env.READ_CACHE_TTL_MS = "60000";
    const user = await db.execute("SELECT id FROM users LIMIT 1");
    const userId = String(user.rows[0].id);
    await insertMember(userId, {
      name: "Ana",
      role: "worker",
      status: "active",
      joinedAt: "2026-01-01T00:00:00.000Z",
      displayColor: "#888888",
    });

    const first = await listMembersGlobalWithPerson();
    const second = await listMembersGlobalWithPerson();
    assert.ok(first.length >= 1, "el miembro sembrado aparece en el roster global");
    assert.strictEqual(second, first, "sin escrituras de por medio, la segunda lectura no recomputa");
    assert.deepEqual(second, first);
  });
});

describe("readCaptchaRangeSummaries — caché del fold de la semana en curso", () => {
  it("TTL > 0: segunda lectura reutiliza la instancia y los conteos son los del crudo", async () => {
    process.env.READ_CACHE_TTL_MS = "60000";
    await db.execute({
      sql: `INSERT INTO captcha_tasks
              (id, completion_reason, completed_by, created_at, claimed_at, completed_at, art_date, fetched_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "cap-1",
        "solved",
        "ana@k.com",
        Date.parse(`${DAY}T11:40:00.000Z`) / 1000,
        Date.parse(`${DAY}T11:50:00.000Z`) / 1000,
        Date.parse(`${DAY}T12:00:00.000Z`) / 1000,
        DAY,
        "2026-11-20T12:00:00.000Z",
      ],
    });

    const opts = { emails: ["ana@k.com"], today: DAY };
    const first = await readCaptchaRangeSummaries(DAY, DAY, opts);
    const second = await readCaptchaRangeSummaries(DAY, DAY, opts);
    assert.equal(first.length, 1);
    assert.equal(first[0].email, "ana@k.com");
    assert.equal(first[0].completed, 1);
    assert.strictEqual(second, first, "sin escrituras de por medio, el fold no se recomputa");
  });
});
