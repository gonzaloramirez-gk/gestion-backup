import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CAPTCHA_PUBLIC_TOP,
  buildCaptchaPublicPayload,
  captchaPublicDisplayName,
  resolveCaptchaPublicRange,
  type CaptchaPublicAggRow,
} from "../lib/domain/captcha-public";

const TODAY = "2026-10-22";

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

describe("resolveCaptchaPublicRange — default hoy, rango solo si se elige", () => {
  it("sin parámetros resuelve el día de hoy (un solo día)", () => {
    assert.deepEqual(resolveCaptchaPublicRange({}, TODAY), { ok: true, desde: TODAY, hasta: TODAY });
  });

  it("parámetros vacíos o sólo espacios cuentan como ausentes", () => {
    assert.deepEqual(resolveCaptchaPublicRange({ desde: "", hasta: "   " }, TODAY), {
      ok: true,
      desde: TODAY,
      hasta: TODAY,
    });
  });

  it("sólo desde resuelve ese día, no un rango abierto", () => {
    assert.deepEqual(resolveCaptchaPublicRange({ desde: "2026-10-19" }, TODAY), {
      ok: true,
      desde: "2026-10-19",
      hasta: "2026-10-19",
    });
  });

  it("sólo hasta resuelve ese día", () => {
    assert.deepEqual(resolveCaptchaPublicRange({ hasta: "2026-10-19" }, TODAY), {
      ok: true,
      desde: "2026-10-19",
      hasta: "2026-10-19",
    });
  });

  it("desde + hasta resuelven el rango cerrado elegido", () => {
    assert.deepEqual(resolveCaptchaPublicRange({ desde: "2026-10-01", hasta: "2026-10-20" }, TODAY), {
      ok: true,
      desde: "2026-10-01",
      hasta: "2026-10-20",
    });
  });

  it("rechaza una fecha mal formada en vez de caer a hoy en silencio", () => {
    assert.equal(resolveCaptchaPublicRange({ desde: "20-10-2026" }, TODAY).ok, false);
    assert.equal(resolveCaptchaPublicRange({ hasta: "2026-13-45" }, TODAY).ok, false);
    assert.equal(resolveCaptchaPublicRange({ desde: "ayer" }, TODAY).ok, false);
  });

  it("rechaza el rango invertido en vez de darlo vuelta en silencio", () => {
    const result = resolveCaptchaPublicRange({ desde: "2026-10-20", hasta: "2026-10-01" }, TODAY);
    assert.equal(result.ok, false);
  });

  it("acepta exactamente el tope de días y rechaza uno más", () => {
    // 2026-10-01 .. 2026-10-31 son 31 días inclusive.
    assert.deepEqual(resolveCaptchaPublicRange({ desde: "2026-10-01", hasta: "2026-10-31" }, TODAY), {
      ok: true,
      desde: "2026-10-01",
      hasta: "2026-10-31",
    });
    const over = resolveCaptchaPublicRange({ desde: "2026-10-01", hasta: "2026-11-01" }, TODAY);
    assert.equal(over.ok, false);
    assert.match(over.ok ? "" : over.error, /31/);
  });

  it("el error del tope nombra el rango pedido, no uno recortado", () => {
    const over = resolveCaptchaPublicRange({ desde: "2026-01-01", hasta: "2026-12-31" }, TODAY);
    assert.equal(over.ok, false);
  });
});

describe("buildCaptchaPublicPayload", () => {
  const RANGE = { desde: TODAY, hasta: TODAY };

  it("devuelve el rango, totales en cero y ranking vacío sin filas", () => {
    const payload = buildCaptchaPublicPayload([], RANGE, "2026-10-22T12:00:00.000Z");
    assert.deepEqual(payload, {
      generatedAt: "2026-10-22T12:00:00.000Z",
      range: RANGE,
      totals: { taken: 0, completed: 0, banned: 0, timedOut: 0 },
      ranking: [],
    });
  });

  it("suma los totales sobre TODAS las filas, incluidas las que no entran al ranking", () => {
    const payload = buildCaptchaPublicPayload(
      [row("a@x.com", 10, 8, 1, 1), row("b@x.com", 3, 0, 0, 3)],
      RANGE,
      "2026-10-22T12:00:00.000Z",
    );
    assert.deepEqual(payload.totals, { taken: 13, completed: 8, banned: 1, timedOut: 4 });
  });

  it("excluye del ranking a quien no tiene completed ni banned", () => {
    const payload = buildCaptchaPublicPayload(
      [row("a@x.com", 5, 4, 0, 1), row("solo-timeouts@x.com", 3, 0, 0, 3)],
      RANGE,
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
      RANGE,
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
    const payload = buildCaptchaPublicPayload(rows, RANGE, "2026-10-22T12:00:00.000Z");
    assert.equal(payload.ranking.length, CAPTCHA_PUBLIC_TOP);
    assert.equal(payload.ranking[0]?.total, 20);
    assert.equal(payload.ranking.at(-1)?.total, 11);
  });

  it("total de cada entrada es completed + banned", () => {
    const payload = buildCaptchaPublicPayload([row("a@x.com", 9, 5, 4, 0)], RANGE, "2026-10-22T12:00:00.000Z");
    assert.deepEqual(payload.ranking[0], { name: "A", completed: 5, banned: 4, total: 9 });
  });
});
