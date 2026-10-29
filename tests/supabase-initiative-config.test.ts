/**
 * Gestión de iniciativas de plataforma (pedido usuario /seguimiento
 * 2026-09-24, migración 085): las iniciativas Supabase se editan (máximo
 * tolerable) y se archivan/desarchivan igual que las de planilla.
 *
 * Cubre:
 * - 085: columnas `max_gap_tolerance_seconds` (default 120 = backstop de DDL)
 *   + `archived_at` (NULL = activa) sobre el catálogo 049.
 * - Repo: default en alta, edición que persiste, archivado REVERSIBLE con
 *   flag (sin DELETE) que conserva el historial (entregas + agregados), split
 *   activas/archivadas y fallback a la constante para schemas desconocidos.
 * - Dominio: la tolerancia configurable mueve el exceso (el mismo motor con
 *   distinto máximo da distintos buckets — la constante deja de ser la única
 *   base de plataforma).
 * - Validación: la edición exige entero ≥ 1 (misma regla que planillas,
 *   `assertMaxGapToleranceSeconds`).
 *
 * Harness: BD temporal (tests/helpers/db).
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Client } from "@libsql/client";

import {
  getInitiative,
  getInitiativeToleranceSeconds,
  listActiveInitiatives,
  listArchivedInitiatives,
  listInitiativeToleranceSeconds,
  listInitiatives,
  updateInitiativeConfig,
  upsertDelivery,
  upsertInitiative,
} from "@/lib/db/repos/initiatives";
import { listDeliveriesByRange } from "@/lib/db/repos/initiatives";
import { assertMaxGapToleranceSeconds } from "@/lib/services/tasks";
import { INITIATIVE_NAME_MAX_LENGTH, normalizeInitiativeName } from "@/lib/domain/initiative-name";
import {
  SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
  accumulateCortitoBucketsForGaps,
} from "@/lib/domain/baches";
import { resetDb, testDb } from "./helpers/db";

let db: Client;

beforeEach(async () => {
  await resetDb();
  db = await testDb();
});

const SCHEMA = "22222222-2222-2222-2222-222222222222";

async function tableColumns(table: string): Promise<string[]> {
  const res = await db.execute(`PRAGMA table_info(${table})`);
  return res.rows.map((row) => String((row as unknown as { name: string }).name));
}

describe("supabase-initiative-config — migración 085", () => {
  it("el catálogo trae tolerancia (default 120) y flag de archivado (NULL)", async () => {
    const cols = await tableColumns("initiatives");
    assert.ok(cols.includes("max_gap_tolerance_seconds"), "tolerancia missing");
    assert.ok(cols.includes("archived_at"), "archived_at missing");

    await upsertInitiative({ schemaId: SCHEMA, name: "Init" });
    const row = await getInitiative(SCHEMA);
    assert.equal(row?.max_gap_tolerance_seconds, 120);
    assert.equal(row?.archived_at, null);
  });
});

describe("supabase-initiative-config — editar el máximo tolerable", () => {
  it("persiste la tolerancia y la lee de vuelta", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" });
    const updated = await updateInitiativeConfig(SCHEMA, { maxGapToleranceSeconds: 300 });
    assert.equal(updated?.max_gap_tolerance_seconds, 300);
    assert.equal(await getInitiativeToleranceSeconds(SCHEMA), 300);
  });

  it("un sync posterior no pisa la tolerancia (first-wins intacto)", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" });
    await updateInitiativeConfig(SCHEMA, { maxGapToleranceSeconds: 45 });
    await upsertInitiative({ schemaId: SCHEMA, name: "Init renovada" });
    assert.equal(await getInitiativeToleranceSeconds(SCHEMA), 45);
  });

  it("la edición exige entero positivo (misma regla que planillas)", () => {
    assert.doesNotThrow(() => assertMaxGapToleranceSeconds(60));
    for (const bad of [0, -30, 1.5, undefined, "120", null]) {
      assert.throws(() => assertMaxGapToleranceSeconds(bad), /obligatorio/);
    }
  });

  it("schema desconocido: fallback a la constante de plataforma", async () => {
    assert.equal(
      await getInitiativeToleranceSeconds("33333333-3333-3333-3333-333333333333"),
      SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
    );
  });

  it("bulk en una query para la agregación multi-iniciativa (sin N+1)", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" });
    await updateInitiativeConfig(SCHEMA, { maxGapToleranceSeconds: 90 });
    const map = await listInitiativeToleranceSeconds();
    assert.equal(map.get(SCHEMA), 90);
  });
});

describe("supabase-initiative-config — archivado reversible sin borrar datos", () => {
  function delivery(eventId: number) {
    return {
      eventId,
      schemaId: SCHEMA,
      taskId: "t1",
      rpcUserId: null,
      rpcUsername: "ana",
      rpcFullName: "Ana",
      taskType: null,
      submittedAt: "2026-09-24T13:00:00.000Z",
      durationSeconds: 600,
      attemptNumber: 1,
      teamOwner: null,
      bu: null,
      track: null,
      activity: null,
    };
  }

  it("archivar setea el flag, sale de activas y el historial queda intacto", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" });
    await upsertDelivery(delivery(1));

    await updateInitiativeConfig(SCHEMA, { archivedAt: "2026-09-24T00:00:00.000Z" });

    const archived = await getInitiative(SCHEMA);
    assert.ok(archived?.archived_at, "flag seteado");
    assert.deepEqual(
      (await listActiveInitiatives()).map((row) => row.schema_id),
      [],
      "sale de las activas (pills + sync)",
    );
    assert.deepEqual(
      (await listArchivedInitiatives()).map((row) => row.schema_id),
      [SCHEMA],
      "entra a las archivadas (sección reversible)",
    );
    // Sin DELETE: entregas + catálogo siguen ahí.
    assert.equal((await listInitiatives()).length, 1);
    // La vista viva ya NO agrega la archivada; el historial EXPLÍCITO sí la
    // conserva (misma fila, sin borrado).
    assert.equal((await listDeliveriesByRange("2026-09-24", "2026-09-24")).length, 0);
    assert.equal(
      (await listDeliveriesByRange("2026-09-24", "2026-09-24", { includeArchived: true })).length,
      1,
    );
  });

  it("desarchivar revierte el flag y vuelve a las activas", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" });
    await updateInitiativeConfig(SCHEMA, { archivedAt: "2026-09-24T00:00:00.000Z" });
    await updateInitiativeConfig(SCHEMA, { archivedAt: null });

    assert.equal((await getInitiative(SCHEMA))?.archived_at, null);
    assert.deepEqual(
      (await listActiveInitiatives()).map((row) => row.schema_id),
      [SCHEMA],
    );
    assert.deepEqual(await listArchivedInitiatives(), []);
  });
});

describe("supabase-initiative-config — nombre editable (2026-10-29)", () => {
  it("persiste el nombre y lo devuelve el catálogo", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "iniciativas_1p_3if_1793276612181" });
    const updated = await updateInitiativeConfig(SCHEMA, { name: "Search 1P 3IF" });
    assert.equal(updated?.name, "Search 1P 3IF");
    assert.equal((await getInitiative(SCHEMA))?.name, "Search 1P 3IF");
    assert.deepEqual(
      (await listInitiatives()).map((row) => row.name),
      ["Search 1P 3IF"],
    );
  });

  it("el rename no toca tolerancia ni archivado", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" });
    await updateInitiativeConfig(SCHEMA, { maxGapToleranceSeconds: 200 });
    await updateInitiativeConfig(SCHEMA, { archivedAt: "2026-10-01T00:00:00.000Z" });
    const updated = await updateInitiativeConfig(SCHEMA, { name: "Init renombrada" });
    assert.equal(updated?.name, "Init renombrada");
    assert.equal(updated?.max_gap_tolerance_seconds, 200);
    assert.equal(updated?.archived_at, "2026-10-01T00:00:00.000Z");
  });

  it("normaliza el nombre: trim, espacios colapsados y rechazos", () => {
    assert.deepEqual(normalizeInitiativeName("  Search   1P \n 3IF  "), { ok: true, name: "Search 1P 3IF" });
    assert.deepEqual(normalizeInitiativeName("M6 Plataforma"), { ok: true, name: "M6 Plataforma" });
    assert.equal(normalizeInitiativeName("   ").ok, false);
    assert.equal(normalizeInitiativeName("x".repeat(INITIATIVE_NAME_MAX_LENGTH + 1)).ok, false);
    assert.equal(normalizeInitiativeName("x".repeat(INITIATIVE_NAME_MAX_LENGTH)).ok, true);
  });
});

describe("supabase-initiative-config — la tolerancia configurable mueve el exceso", () => {
  it("el mismo hueco aporta distinto exceso según el máximo de la iniciativa", () => {
    // Modelo cortito (2026-09-30): piso M. Hueco neto de 5 min en un solo tramo
    // → con M=120 es cortito y aporta el G COMPLETO (300 s, la tolerancia NO se
    // resta); con M=300 el hueco cae en el piso (`G <= M` = transición) → 0.
    const gaps = [{ fromSec: 10 * 3600, toSec: 10 * 3600 + 300, netSeconds: 300, ranges: [{ fromSec: 10 * 3600, toSec: 10 * 3600 + 300 }] }];
    const strict = accumulateCortitoBucketsForGaps(gaps, 120);
    const lax = accumulateCortitoBucketsForGaps(gaps, 300);
    assert.equal(strict.find((bucket) => bucket.period === "morning")?.excessSeconds, 300, "M=120 → G completo");
    assert.deepEqual(lax, [], "con M=300 el hueco queda bajo el piso");
  });
});
