/**
 * Entregas de iniciativa: la proyección compacta deshabilita la caché de
 * proceso porque nombre/archivado o escrituras de otra instancia deben verse
 * inmediatamente. El helper de BD deja el TTL global en 0 por defecto.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { listDeliveriesByRange, upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives";
import { clearReadCache } from "@/lib/db/read-cache";
import { resetDb, testDb } from "./helpers/db";

const SCHEMA = "44444444-4444-4444-4444-444444444444";
const DAY = "2026-09-24";

function delivery(eventId: number) {
  return {
    eventId,
    schemaId: SCHEMA,
    taskId: "t1",
    rpcUserId: null,
    rpcUsername: "ana",
    rpcFullName: "Ana",
    taskType: null,
    submittedAt: `${DAY}T13:00:00.000Z`,
    durationSeconds: 600,
    attemptNumber: 1,
    teamOwner: null,
    bu: null,
    track: null,
    activity: null,
  };
}

beforeEach(async () => {
  await resetDb();
  await testDb();
  clearReadCache();
  await upsertInitiative({ schemaId: SCHEMA, name: "Init" });
  await upsertDelivery(delivery(1));
});

afterEach(() => {
  process.env.READ_CACHE_TTL_MS = "0";
  clearReadCache();
});

describe("delivery projection — lecturas frescas con cualquier TTL", () => {
  it("TTL > 0 igualmente devuelve una instancia nueva con mismos valores", async () => {
    process.env.READ_CACHE_TTL_MS = "60000";
    const first = await listDeliveriesByRange(DAY, DAY);
    const second = await listDeliveriesByRange(DAY, DAY);
    assert.equal(first.length, 1);
    assert.notStrictEqual(second, first, "entregas no se cachean entre requests");
    assert.deepEqual(second, first);
  });

  it("TTL = 0 deshabilita la caché (comportamiento de siempre)", async () => {
    process.env.READ_CACHE_TTL_MS = "0";
    const first = await listDeliveriesByRange(DAY, DAY);
    const second = await listDeliveriesByRange(DAY, DAY);
    assert.notStrictEqual(second, first, "sin caché cada lectura es nueva");
  });

  it("una escritura del mismo proceso aparece de inmediato", async () => {
    process.env.READ_CACHE_TTL_MS = "60000";
    const before = await listDeliveriesByRange(DAY, DAY);
    assert.equal(before.length, 1);
    await upsertDelivery(delivery(2));
    const after = await listDeliveriesByRange(DAY, DAY);
    assert.equal(after.length, 2, "la entrega nueva ya se ve sin esperar el TTL");
  });
});
