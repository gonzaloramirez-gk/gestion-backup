import { randomUUID } from "node:crypto"

import { sql } from "drizzle-orm"

import { isWorkTime } from "@/lib/domain/date"
import { getDrizzleDb } from "@/lib/db/drizzle"
import { TRACKER_SCHEMA_SQL } from "@/lib/db/env"
import { listActiveInitiatives } from "@/lib/db/repos/initiatives-switch"
import { nextCursorAfterRun, rotateFromCursor } from "@/lib/domain/platform-sync-rotation"
import {
  isValidSchemaId,
  refreshGapStatsCoverage,
  syncInitiativeDeliveries,
} from "@/lib/services/supabase-sync"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"
export const maxDuration = 300

/**
 * Sync automático de iniciativas de plataforma (Supabase Cron → pg_net).
 *
 * Modo producción: `windowOnly` (solo HOY). NUNCA camina el historial ni cae a
 * full walk: el histórico se lee de las tablas ya pobladas del tracker, no de
 * la RPC. Si la ventana falla, la próxima corrida reintenta.
 *
 * Estado: `sync_state` guarda el lease de 5 minutos (si otra corrida está en
 * vuelo, esta responde `skipped: "locked"` y no toca nada) y el cursor de
 * rotación (`sync:platform:cursor`) cuando el presupuesto corta a mitad del
 * catálogo, para que la próxima arranque por la primera pendiente.
 *
 * Body: { schemaIds?: string[], close?: boolean }. Si no viene schemaIds ni
 * SYNC_TEST_SCHEMA_IDS, sincroniza TODAS las iniciativas activas del catálogo
 * (modo producción). `close: true` bypassa el gate de horario para el cierre
 * de las 18:10 ART. Gate normal: isWorkTime, salvo SYNC_ALL_DAY=1.
 */
// 2026-12-15: con el catálogo por encima de 30 activas el tope fijo de 30
// (subido de 25 a 30 el 2026-11-06) volvió a dejar iniciativas afuera en
// TODAS las corridas — el endpoint siempre toma las primeras N. El catálogo
// ahora NO tiene tope fijo: el loop corta por presupuesto (240s) y la
// rotación con cursor en `sync_state` hace que la próxima corrida arranque
// por la primera pendiente, así ninguna queda salteada. El tope alto queda
// solo para listas explícitas (body.schemaIds / SYNC_TEST_SCHEMA_IDS).
const MAX_EXPLICIT_IDS = 200
const CURSOR_KEY = "sync:platform:cursor"
const LEASE_KEY = "lease:platform-sync"
const LEASE_MINUTES = 5
const DEFAULT_MAX_MS = 240_000

function authorized(request: Request): boolean {
  const expected = process.env.CRON_SECRET
  const provided =
    request.headers.get("x-cron-secret") ??
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
  return expected ? provided === expected : process.env.NODE_ENV !== "production"
}

async function acquireLease(holder: string): Promise<boolean> {
  const db = getDrizzleDb()
  const rows = (await db.execute(sql`
    insert into ${sql.raw(`${TRACKER_SCHEMA_SQL}.sync_state`)} as s
      (key, value, expires_at, updated_at)
    values
      (${LEASE_KEY}, ${JSON.stringify(holder)}::jsonb,
       now() + (${LEASE_MINUTES} * interval '1 minute'), now())
    on conflict (key) do update
      set value = excluded.value,
          expires_at = excluded.expires_at,
          updated_at = now()
      where s.expires_at is not null and s.expires_at < now()
    returning key
  `)) as unknown as Array<{ key: string }>
  return rows.length > 0
}

async function releaseLease(holder: string): Promise<void> {
  const db = getDrizzleDb()
  await db.execute(sql`
    delete from ${sql.raw(`${TRACKER_SCHEMA_SQL}.sync_state`)}
     where key = ${LEASE_KEY}
       and value = ${JSON.stringify(holder)}::jsonb
  `)
}

/** Primera iniciativa pendiente de la corrida anterior (null = empezar por el principio). */
async function readPlatformCursor(): Promise<string | null> {
  const db = getDrizzleDb()
  const rows = (await db.execute(sql`
    select value from ${sql.raw(`${TRACKER_SCHEMA_SQL}.sync_state`)}
     where key = ${CURSOR_KEY}
  `)) as unknown as Array<{ value: unknown }>
  const raw = rows[0]?.value
  if (raw === null || raw === undefined) return null
  try {
    const parsed = typeof raw === "string" ? (JSON.parse(raw) as { next?: unknown }) : (raw as { next?: unknown })
    return typeof parsed?.next === "string" && parsed.next ? parsed.next : null
  } catch {
    return null
  }
}

/** Guarda el cursor de rotación; null = corrida completa, se limpia. */
async function writePlatformCursor(next: string | null): Promise<void> {
  const db = getDrizzleDb()
  if (next === null) {
    await db.execute(sql`
      delete from ${sql.raw(`${TRACKER_SCHEMA_SQL}.sync_state`)}
       where key = ${CURSOR_KEY}
    `)
    return
  }
  await db.execute(sql`
    insert into ${sql.raw(`${TRACKER_SCHEMA_SQL}.sync_state`)} (key, value, expires_at, updated_at)
    values (${CURSOR_KEY}, ${JSON.stringify({ next })}::jsonb, null, now())
    on conflict (key) do update
      set value = excluded.value, updated_at = now()
  `)
}

async function handle(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }

  const body = (await request.json().catch(() => ({}))) as {
    schemaIds?: unknown
    close?: unknown
  }

  // `close: true` es el cierre del día (18:10 ART): corre aunque el gate ya
  // esté cerrado, para capturar los eventos de los últimos minutos. La ventana
  // sigue siendo HOY (recortada a 18:00), así que no trae días viejos.
  if (process.env.SYNC_ALL_DAY !== "1" && body.close !== true && !isWorkTime(new Date())) {
    return Response.json({ ok: true, skipped: true, reason: "outside-work-hours" })
  }

  const fromBody = Array.isArray(body.schemaIds)
    ? body.schemaIds.filter((value): value is string => typeof value === "string")
    : []
  const fromEnv = (process.env.SYNC_TEST_SCHEMA_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)

  // Producción sin lista explícita: todas las activas del catálogo. El test
  // sigue usando body.schemaIds o SYNC_TEST_SCHEMA_IDS.
  const usingCatalog = fromBody.length === 0 && fromEnv.length === 0
  const fromCatalog = usingCatalog ? (await listActiveInitiatives()).map((row) => row.schema_id) : []
  const requested = fromBody.length > 0 ? fromBody : fromEnv.length > 0 ? fromEnv : fromCatalog

  const uniqueValid = [...new Set(requested.filter(isValidSchemaId))]
  // Catálogo: sin tope fijo (el presupuesto de tiempo + el cursor acotan el
  // trabajo y garantizan cobertura). Listas explícitas: tope alto de sanidad.
  const limited = usingCatalog ? uniqueValid : uniqueValid.slice(0, MAX_EXPLICIT_IDS)
  if (limited.length === 0) {
    return Response.json(
      { ok: false, error: "Sin schemaIds válidos (body.schemaIds o SYNC_TEST_SCHEMA_IDS)." },
      { status: 400 },
    )
  }

  const holder = randomUUID()
  if (!(await acquireLease(holder))) {
    return Response.json({ ok: true, skipped: "locked" })
  }

  // Si la corrida anterior cortó por presupuesto, arranca por la primera
  // pendiente (cursor en sync_state) y da la vuelta al terminar el catálogo.
  const ids = usingCatalog
    ? rotateFromCursor(limited, await readPlatformCursor().catch(() => null))
    : limited

  const started = Date.now()
  const maxMs = Number(process.env.SYNC_MAX_MS ?? DEFAULT_MAX_MS)
  const touched = new Set<string>()
  const results: Array<Record<string, unknown>> = []

  let processed = 0
  try {
    for (const schemaId of ids) {
      if (Date.now() - started > maxMs) {
        results.push({ skipped: "time-budget", remaining: ids.length - processed })
        break
      }
      const itemStarted = Date.now()
      try {
        const result = await syncInitiativeDeliveries(schemaId, {
          forceFull: false,
          windowOnly: true,
          touchedDates: touched,
        })
        results.push({
          schemaId,
          ok: true,
          name: result.name,
          fetched: result.fetched,
          upserted: result.upserted,
          skipped: result.skipped,
          ms: Date.now() - itemStarted,
        })
      } catch (error) {
        results.push({
          schemaId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ms: Date.now() - itemStarted,
        })
      }
      processed += 1
    }

    if (usingCatalog) {
      await writePlatformCursor(nextCursorAfterRun(ids, processed)).catch(() => undefined)
    }

    // Espejo del camino manual: rotación de cobertura de bache + métricas.
    await refreshGapStatsCoverage(touched, { force: false }).catch(() => undefined)

    return Response.json({
      ok: results.every((result) => result.ok === true),
      mode: "window",
      ms: Date.now() - started,
      results,
    })
  } finally {
    await releaseLease(holder).catch(() => undefined)
  }
}

export async function POST(request: Request): Promise<Response> {
  return handle(request)
}

export async function GET(request: Request): Promise<Response> {
  return handle(request)
}
