/**
 * Rotación del sync de plataforma (/api/sync/platform) — 2026-12-15.
 *
 * El endpoint recorre las iniciativas activas en orden de catálogo y corta
 * por presupuesto de tiempo. Con el tope fijo viejo (30) o sin rotación, las
 * últimas del catálogo quedaban afuera en TODAS las corridas. El cursor
 * guardado en sync_state apunta a la primera pendiente de la corrida
 * anterior: la próxima arranca ahí y da la vuelta.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { nextCursorAfterRun, rotateFromCursor } from "@/lib/domain/platform-sync-rotation";

describe("rotateFromCursor — el orden del catálogo se conserva, con vuelta", () => {
  it("sin cursor: orden original intacto", () => {
    assert.deepEqual(rotateFromCursor(["a", "b", "c"], null), ["a", "b", "c"]);
  });

  it("con cursor: arranca por el pendiente y sigue el orden del catálogo", () => {
    assert.deepEqual(rotateFromCursor(["a", "b", "c", "d"], "c"), ["c", "d", "a", "b"]);
  });

  it("cursor en la primera posición o inexistente (archivada/renombrada): orden original", () => {
    assert.deepEqual(rotateFromCursor(["a", "b", "c"], "a"), ["a", "b", "c"]);
    assert.deepEqual(rotateFromCursor(["a", "b", "c"], "zz"), ["a", "b", "c"]);
  });
});

describe("nextCursorAfterRun — retoma por la primera pendiente", () => {
  it("si se procesaron todas, limpia el cursor (null)", () => {
    assert.equal(nextCursorAfterRun(["a", "b", "c"], 3), null);
    assert.equal(nextCursorAfterRun(["a", "b", "c"], 4), null);
  });

  it("si el presupuesto cortó, apunta a la primera que quedó sin procesar", () => {
    assert.equal(nextCursorAfterRun(["a", "b", "c", "d"], 2), "c");
    assert.equal(nextCursorAfterRun(["a", "b", "c", "d"], 1), "b");
  });
});
