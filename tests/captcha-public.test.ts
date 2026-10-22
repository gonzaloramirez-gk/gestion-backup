import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CAPTCHA_PUBLIC_TOP,
  buildCaptchaPublicPayload,
  captchaPublicDisplayName,
  type CaptchaPublicAggRow,
} from "../lib/domain/captcha-public";

function row(email: string, taken: number, completed: number, banned: number, timedOut: number): CaptchaPublicAggRow {
  return { email, taken, completed, banned, timedOut };
}

describe("captchaPublicDisplayName", () => {
  it("deriva un nombre legible de la parte local y descarta el dominio", () => {
    assert.equal(captchaPublicDisplayName("sofia.mercuri@grupokelsoft.com"), "Sofia Mercuri");
  });

  it("separa por punto, guion y guion bajo", () => {
    assert.equal(captchaPublicDisplayName("juan.pablo-revay_test@x.com"), "Juan Pablo Revay Test");
  });

  it("no inventa nada cuando no queda nada usable", () => {
    assert.equal(captchaPublicDisplayName(""), "");
  });
});

describe("buildCaptchaPublicPayload", () => {
  it("devuelve totales en cero y ranking vacío sin filas", () => {
    const payload = buildCaptchaPublicPayload([], "2026-10-22T12:00:00.000Z");
    assert.deepEqual(payload, {
      generatedAt: "2026-10-22T12:00:00.000Z",
      totals: { taken: 0, completed: 0, banned: 0, timedOut: 0 },
      ranking: [],
    });
  });

  it("suma los totales sobre TODAS las filas, incluidas las que no entran al ranking", () => {
    const payload = buildCaptchaPublicPayload(
      [row("a@x.com", 10, 8, 1, 1), row("b@x.com", 3, 0, 0, 3)],
      "2026-10-22T12:00:00.000Z",
    );
    assert.deepEqual(payload.totals, { taken: 13, completed: 8, banned: 1, timedOut: 4 });
  });

  it("excluye del ranking a quien no tiene completed ni banned", () => {
    const payload = buildCaptchaPublicPayload(
      [row("a@x.com", 5, 4, 0, 1), row("solo-timeouts@x.com", 3, 0, 0, 3)],
      "2026-10-22T12:00:00.000Z",
    );
    assert.deepEqual(
      payload.ranking.map((entry) => entry.name),
      ["A"],
    );
  });

  it("ordena por completed + banned descendente y desempata por nombre", () => {
    const payload = buildCaptchaPublicPayload(
      [row("zoe@x.com", 9, 3, 0, 6), row("ana@x.com", 9, 2, 1, 6), row("max@x.com", 9, 9, 0, 0)],
      "2026-10-22T12:00:00.000Z",
    );
    assert.deepEqual(
      payload.ranking.map((entry) => [entry.name, entry.total]),
      [
        ["Max", 9],
        ["Ana", 3],
        ["Zoe", 3],
      ],
    );
  });

  it("corta en 10 entradas", () => {
    const rows = Array.from({ length: 25 }, (_, index) => row(`p${index}@x.com`, 20 - index, 20 - index, 0, 0));
    const payload = buildCaptchaPublicPayload(rows, "2026-10-22T12:00:00.000Z");
    assert.equal(payload.ranking.length, CAPTCHA_PUBLIC_TOP);
    assert.equal(payload.ranking[0]?.total, 20);
    assert.equal(payload.ranking.at(-1)?.total, 11);
  });

  it("total de cada entrada es completed + banned", () => {
    const payload = buildCaptchaPublicPayload([row("a@x.com", 9, 5, 4, 0)], "2026-10-22T12:00:00.000Z");
    assert.deepEqual(payload.ranking[0], { name: "A", completed: 5, banned: 4, total: 9 });
  });
});
