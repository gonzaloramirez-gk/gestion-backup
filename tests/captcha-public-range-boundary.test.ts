/**
 * Bordes del rango público de captcha (S6) y orden de los gates (S3/S6).
 *
 * Sondas de la verificación independiente de la ronda L5. Los dos casos que
 * importan:
 * - el tope de 31 días se cuenta inclusive y aguanta cambios de mes, de año y
 *   febrero bisiesto;
 * - el 400 de validación ocurre DESPUÉS del auth, así que un consumidor sin
 *   secreto no puede usar el endpoint para sondear qué rangos son válidos.
 *
 * No tocan la base: los tres casos de ruta devuelven antes de la query.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { GET } from "@/app/api/public/captcha/route";
import { resolveCaptchaPublicRange } from "@/lib/domain/captcha-public";
import { resetRateLimits } from "@/lib/services/rate-limit";

const TODAY = "2026-10-22";
const SECRET = "secreto-de-prueba-1234567890";

const THIRTY_ONE_DAYS: [string, string][] = [
  ["2026-01-01", "2026-01-31"],
  ["2026-10-15", "2026-11-14"],
  ["2026-12-15", "2027-01-14"],
  ["2028-02-01", "2028-03-02"],
];

const THIRTY_TWO_DAYS: [string, string][] = [
  ["2026-01-01", "2026-02-01"],
  ["2026-10-15", "2026-11-15"],
  ["2026-12-15", "2027-01-15"],
  ["2028-02-01", "2028-03-03"],
];

describe("resolveCaptchaPublicRange — bordes del tope de 31 días (S6)", () => {
  for (const [desde, hasta] of THIRTY_ONE_DAYS) {
    it(`acepta exactamente 31 días: ${desde} → ${hasta}`, () => {
      const result = resolveCaptchaPublicRange({ desde, hasta }, TODAY);
      assert.equal(result.ok, true, result.ok ? "" : result.error);
      assert.deepEqual(result.ok ? [result.desde, result.hasta] : [], [desde, hasta]);
    });
  }

  for (const [desde, hasta] of THIRTY_TWO_DAYS) {
    it(`rechaza 32 días: ${desde} → ${hasta}`, () => {
      const result = resolveCaptchaPublicRange({ desde, hasta }, TODAY);
      assert.equal(result.ok, false);
      assert.match(result.ok ? "" : result.error, /32/);
    });
  }

  it("rechaza fechas de calendario imposibles", () => {
    for (const bad of ["2026-02-30", "2026-13-01", "2026-00-10", "2026-10-32"]) {
      assert.equal(resolveCaptchaPublicRange({ desde: bad }, TODAY).ok, false, bad);
      assert.equal(resolveCaptchaPublicRange({ hasta: bad }, TODAY).ok, false, bad);
    }
  });

  it("recorta los espacios antes de validar", () => {
    assert.deepEqual(resolveCaptchaPublicRange({ desde: " 2026-10-20 ", hasta: " 2026-10-20 " }, TODAY), {
      ok: true,
      desde: "2026-10-20",
      hasta: "2026-10-20",
    });
  });
});

describe("GET /api/public/captcha — el 400 de rango va DESPUÉS del auth (S3/S6)", () => {
  beforeEach(() => {
    process.env.CAPTCHA_PUBLIC_SECRET = SECRET;
    resetRateLimits();
  });

  afterEach(() => {
    delete process.env.CAPTCHA_PUBLIC_SECRET;
  });

  it("sin header, un rango inválido responde 401 y nunca 400", async () => {
    const response = await GET(
      new Request("http://localhost/api/public/captcha?desde=20-10-2026&hasta=2026-10-01"),
    );
    assert.equal(response.status, 401);
  });

  it("con secreto inválido, un rango inválido responde 403 y nunca 400", async () => {
    const response = await GET(
      new Request("http://localhost/api/public/captcha?desde=20-10-2026", { headers: { "x-api-token": "malo" } }),
    );
    assert.equal(response.status, 403);
  });

  it("con secreto válido, un rango de 32 días responde 400", async () => {
    const response = await GET(
      new Request("http://localhost/api/public/captcha?desde=2026-10-01&hasta=2026-11-01", {
        headers: { "x-api-token": SECRET },
      }),
    );
    assert.equal(response.status, 400);
  });

  it("un intento de inyección en `desde` se rechaza como fecha inválida", async () => {
    for (const payload of ["2026-10-20' OR '1'='1", "2026-10-20; DROP TABLE captcha_tasks;--"]) {
      const response = await GET(
        new Request(`http://localhost/api/public/captcha?desde=${encodeURIComponent(payload)}`, {
          headers: { "x-api-token": SECRET },
        }),
      );
      assert.equal(response.status, 400, payload);
      assert.equal("totals" in ((await response.json()) as object), false, payload);
    }
  });
});
