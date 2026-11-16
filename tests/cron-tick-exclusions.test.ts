/**
 * Tripwire de las exclusiones del tick del cron.
 *
 * Regresión real (2026-11-05 → 2026-11-16): `ingest` se agregó a
 * `TICK_EXCLUDED`, y con eso dejó de correr `drainRecomputeQueue`. El push de
 * Apps Script solo inserta y encola, así que `task_daily_stats` quedó vacía y
 * `/seguimiento` no mostraba ningún día. El fix (`1dd96d9`) lo sacó de la
 * exclusión; este test impide que vuelva.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  HANDLED_ELSEWHERE_JOBS,
  TICK_EXCLUDED_JOBS,
  VPS_ONLY_JOBS,
} from "@/lib/domain/cron-jobs"

describe("exclusiones del tick del cron", () => {
  it("ingest NUNCA se excluye: adentro vive el drenaje de recompute", () => {
    assert.equal(
      TICK_EXCLUDED_JOBS.has("ingest"),
      false,
      "Excluir 'ingest' deja task_recompute_queue creciendo y task_daily_stats vacía: /seguimiento se queda sin días.",
    )
  })

  it("sync sí se excluye: el pull de planillas no se usa", () => {
    assert.equal(TICK_EXCLUDED_JOBS.has("sync"), true)
  })

  it("manual-loads corre en el VPS y supabase tiene endpoint propio", () => {
    assert.equal(VPS_ONLY_JOBS.has("manual-loads"), true)
    assert.equal(HANDLED_ELSEWHERE_JOBS.has("supabase"), true)
    // No están en el tick por otra razón: no deben aparecer además como excluidos.
    assert.equal(TICK_EXCLUDED_JOBS.has("manual-loads"), false)
    assert.equal(TICK_EXCLUDED_JOBS.has("supabase"), false)
  })
})
