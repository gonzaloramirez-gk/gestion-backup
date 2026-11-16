/**
 * Ausencias proyectadas a la plataforma — SOLO Supabase/Postgres.
 *
 * POR QUÉ ESTE ARCHIVO EXISTE
 * `auth_custom.ausencias` es la tabla que consume la plataforma externa y el
 * tracker es su único escritor. No es una tabla del tracker: no se declara en
 * drizzle-schema y se escribe SIEMPRE con SQL crudo y calificado, para que un
 * `drizzle-kit push/migrate` nunca intente crearla o alterarla.
 *
 * EL BADGE NO ES UNA BANDERA
 * "No se cargó en plataforma" se deriva con un LEFT JOIN contra la tabla real
 * (`published` en `listAusencias`). Si alguien borra la fila del otro lado, el
 * badge se corrige solo. No hay estado que se desincronice.
 *
 * QUÉ NO HACE
 * No decide qué ausencias corresponden a cada fuente ni aplica guardas de
 * datos: eso vive en `lib/domain/ausencias.ts` y en el servicio, para poder
 * testearlo sin base.
 */
import { randomUUID } from "node:crypto"

import { sql } from "drizzle-orm"

import { getDbDriver } from "../driver"
import { getDrizzleDb } from "../drizzle"
import { classifyAusencia, validateRange } from "@/lib/domain/ausencias"

export type AusenciaSource = "manual" | "peopleforce" | "vacation"

export type PublishAusenciaInput = {
  source: AusenciaSource
  externalId: string
  personId: string
  tipo: string
  razon: string
  fechaDesde: string
  fechaHasta: string
  createdBy: string
  batchId?: string | null
}

export type PublishAusenciaResult = {
  metaId: string
  ausenciaId: string | null
  error: string | null
}

export type AusenciaRow = {
  metaId: string
  ausenciaId: string | null
  source: AusenciaSource
  tipo: string
  personId: string
  platformUserId: string | null
  fechaDesde: string
  fechaHasta: string
  razon: string
  published: boolean
  lastError: string | null
}

/** El schema `auth_custom` solo existe en Postgres. */
export function isAusenciasSupported(): boolean {
  return getDbDriver() === "supabase"
}

function assertSupported(): void {
  if (!isAusenciasSupported()) {
    throw new Error(
      "Las ausencias se publican en auth_custom.ausencias, que solo existe con DB_DRIVER=supabase.",
    )
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Guardas obligatorias ANTES de tocar la tabla externa. Devuelve el motivo del
 * rechazo o null. Un rechazo NO pierde la ausencia: se guarda en meta con sus
 * fechas y el motivo, y el badge la muestra como no publicada.
 */
function validateForPublish(input: PublishAusenciaInput): string | null {
  const rango = validateRange(input.fechaDesde, input.fechaHasta)
  if (!rango.ok) return `rechazada: ${rango.reason}`

  if (input.source === "peopleforce") {
    // PF trae su propio vocabulario de `leave_type`: no pasa por el mapeo de
    // `razon`. Se exige que venga clasificado, pero no se reinterpreta.
    if (!input.razon.trim() || !input.tipo.trim()) return "rechazada: motivo o tipo vacío"
    return null
  }

  const clasificada = classifyAusencia({
    razon: input.razon,
    fechaDesde: input.fechaDesde,
    fechaHasta: input.fechaHasta,
  })
  if (!clasificada.ok) return `rechazada: ${clasificada.reason}`
  if (clasificada.tipo !== input.tipo) {
    return `rechazada: tipo ${input.tipo} no coincide con ${clasificada.tipo}`
  }
  return null
}

export async function linkPlatformUser(input: {
  platformUserId: string
  personId: string
  source: string
}): Promise<void> {
  assertSupported()
  await getDrizzleDb().execute(sql`
    insert into person_platform_links (platform_user_id, person_id, source, created_at)
    values (${input.platformUserId}, ${input.personId}, ${input.source}, ${new Date().toISOString()})
    on conflict (platform_user_id) do update
      set person_id = excluded.person_id,
          source = excluded.source
  `)
}

export async function getPlatformUserId(personId: string): Promise<string | null> {
  assertSupported()
  // Una persona puede tener más de una cuenta de plataforma (duplicados
  // históricos). Se elige SIEMPRE la misma: manual > rpc_link > email, y la
  // más vieja como desempate. Sin este orden, `limit 1` devolvía una fila
  // arbitraria y la misma ausencia podía publicarse con user_id distinto
  // entre corridas.
  const rows = (await getDrizzleDb().execute(sql`
    select platform_user_id
      from person_platform_links
     where person_id = ${personId}
     order by case source
                when 'manual' then 0
                when 'rpc_link' then 1
                else 2
              end,
              created_at
     limit 1
  `)) as unknown as Array<{ platform_user_id: string }>
  return rows[0]?.platform_user_id ?? null
}

/**
 * Escribe una ausencia en `auth_custom.ausencias` y su registro en
 * `ausencias_meta`, en una sola transacción. Si no hay vínculo de identidad o
 * la escritura falla, la ausencia NO se pierde: queda en meta con sus fechas y
 * el motivo, y el badge la muestra como no publicada.
 */
export async function publishAusencia(input: PublishAusenciaInput): Promise<PublishAusenciaResult> {
  assertSupported()
  const now = new Date().toISOString()

  const rechazo = validateForPublish(input)
  if (rechazo) {
    const metaId = await writeMeta(input, { ausenciaId: null, platformUserId: null, error: rechazo })
    return { metaId, ausenciaId: null, error: rechazo }
  }

  const platformUserId = await getPlatformUserId(input.personId)
  if (!platformUserId) {
    const metaId = await writeMeta(input, { ausenciaId: null, platformUserId: null, error: "sin usuario de plataforma" })
    return { metaId, ausenciaId: null, error: "sin usuario de plataforma" }
  }

  // El vínculo puede apuntar a un perfil dado de baja: se verifica contra la
  // tabla real antes de escribir, para fallar con un motivo claro en vez de
  // con una violación de FK.
  const perfil = (await getDrizzleDb().execute(sql`
    select id from auth_custom.profiles
     where id = ${platformUserId} and deleted_at is null
     limit 1
  `)) as unknown as Array<{ id: string }>
  if (perfil.length === 0) {
    const motivo = "perfil de plataforma inexistente o dado de baja"
    const metaId = await writeMeta(input, { ausenciaId: null, platformUserId, error: motivo })
    return { metaId, ausenciaId: null, error: motivo }
  }

  const ausenciaId = randomUUID()
  let metaId: string = randomUUID()
  try {
    await getDrizzleDb().transaction(async (tx) => {
      await tx.execute(sql`
        insert into auth_custom.ausencias
          (id, user_id, razon, fecha_desde, fecha_hasta, created_at, updated_at)
        values
          (${ausenciaId}, ${platformUserId}, ${input.razon},
           ${input.fechaDesde}, ${input.fechaHasta}, ${now}, ${now})
      `)

      // La verificación es contra la tabla real y compara los datos, no solo
      // la existencia: es exactamente lo que el badge va a mostrar después.
      const check = (await tx.execute(sql`
        select user_id::text as user_id,
               fecha_desde::text as desde,
               fecha_hasta::text as hasta
          from auth_custom.ausencias
         where id = ${ausenciaId}
      `)) as unknown as Array<{ user_id: string; desde: string; hasta: string }>
      const written = check[0]
      if (!written) throw new Error("la fila no quedó escrita en auth_custom.ausencias")
      if (written.user_id.toLowerCase() !== platformUserId.toLowerCase()) {
        throw new Error("la fila escrita tiene otro user_id")
      }
      if (written.desde !== input.fechaDesde || written.hasta !== input.fechaHasta) {
        throw new Error("la fila escrita tiene otras fechas")
      }

      const metaRows = (await tx.execute(sql`
        insert into ausencias_meta
          (id, ausencia_id, source, external_id, platform_user_id, person_id, tipo, status,
           last_error, fecha_desde, fecha_hasta, razon, created_by, batch_id, created_at, updated_at)
        values
          (${metaId}, ${ausenciaId}, ${input.source}, ${input.externalId}, ${platformUserId},
           ${input.personId}, ${input.tipo}, 'active', null, null, null, null,
           ${input.createdBy}, ${input.batchId ?? null}, ${now}, ${now})
        on conflict (source, external_id) do update set
          ausencia_id = excluded.ausencia_id,
          platform_user_id = excluded.platform_user_id,
          person_id = excluded.person_id,
          tipo = excluded.tipo,
          status = 'active',
          cancelled_at = null,
          last_error = null,
          fecha_desde = null,
          fecha_hasta = null,
          razon = null,
          batch_id = excluded.batch_id,
          updated_at = excluded.updated_at
        returning id
      `)) as unknown as Array<{ id: string }>
      metaId = metaRows[0]!.id
    })
  } catch (error) {
    const message = errorMessage(error)
    const failedMetaId = await writeMeta(input, { ausenciaId: null, platformUserId, error: message })
    return { metaId: failedMetaId, ausenciaId: null, error: message }
  }

  return { metaId, ausenciaId, error: null }
}

async function writeMeta(
  input: PublishAusenciaInput,
  result: { ausenciaId: string | null; platformUserId: string | null; error: string | null },
): Promise<string> {
  const now = new Date().toISOString()
  const rows = (await getDrizzleDb().execute(sql`
    insert into ausencias_meta
      (id, ausencia_id, source, external_id, platform_user_id, person_id, tipo, status,
       last_error, fecha_desde, fecha_hasta, razon, created_by, batch_id, created_at, updated_at)
    values
      (${randomUUID()}, ${result.ausenciaId}, ${input.source}, ${input.externalId},
       ${result.platformUserId}, ${input.personId}, ${input.tipo}, 'active', ${result.error},
       ${input.fechaDesde}, ${input.fechaHasta}, ${input.razon}, ${input.createdBy},
       ${input.batchId ?? null}, ${now}, ${now})
    on conflict (source, external_id) do update set
      ausencia_id = excluded.ausencia_id,
      platform_user_id = excluded.platform_user_id,
      person_id = excluded.person_id,
      tipo = excluded.tipo,
      last_error = excluded.last_error,
      fecha_desde = excluded.fecha_desde,
      fecha_hasta = excluded.fecha_hasta,
      razon = excluded.razon,
      batch_id = excluded.batch_id,
      updated_at = excluded.updated_at
    returning id
  `)) as unknown as Array<{ id: string }>
  return rows[0]!.id
}

/** Listado para el calendario: `published` alimenta el badge. */
export async function listAusencias(from: string, to: string): Promise<AusenciaRow[]> {
  assertSupported()
  const rows = (await getDrizzleDb().execute(sql`
    select m.id as meta_id,
           m.ausencia_id,
           m.source,
           m.tipo,
           m.person_id,
           m.platform_user_id,
           coalesce(a.fecha_desde::text, m.fecha_desde::text) as fecha_desde,
           coalesce(a.fecha_hasta::text, m.fecha_hasta::text) as fecha_hasta,
           coalesce(a.razon, m.razon) as razon,
           (a.id is not null) as published,
           m.last_error
    from ausencias_meta m
    left join auth_custom.ausencias a on a.id = m.ausencia_id
    where m.status = 'active'
      and coalesce(a.fecha_desde, m.fecha_desde) <= ${to}::date
      and coalesce(a.fecha_hasta, m.fecha_hasta) >= ${from}::date
    order by coalesce(a.fecha_desde, m.fecha_desde), m.person_id
  `)) as unknown as Array<Record<string, unknown>>
  return rows.map((row) => ({
    metaId: String(row.meta_id),
    ausenciaId: (row.ausencia_id as string | null) ?? null,
    source: String(row.source) as AusenciaSource,
    tipo: String(row.tipo),
    personId: String(row.person_id),
    platformUserId: (row.platform_user_id as string | null) ?? null,
    fechaDesde: String(row.fecha_desde),
    fechaHasta: String(row.fecha_hasta),
    razon: String(row.razon ?? ""),
    published: Boolean(row.published),
    lastError: (row.last_error as string | null) ?? null,
  }))
}

/** Baja: se borra la fila real y se conserva el historial en meta. */
export async function cancelAusencia(metaId: string, reason: string | null): Promise<void> {
  assertSupported()
  const now = new Date().toISOString()
  await getDrizzleDb().transaction(async (tx) => {
    const rows = (await tx.execute(sql`
      select ausencia_id from ausencias_meta where id = ${metaId}
    `)) as unknown as Array<{ ausencia_id: string | null }>
    const ausenciaId = rows[0]?.ausencia_id ?? null
    if (ausenciaId) {
      await tx.execute(sql`delete from auth_custom.ausencias where id = ${ausenciaId}`)
    }
    await tx.execute(sql`
      update ausencias_meta
         set status = 'cancelled',
             cancelled_at = ${now},
             last_error = ${reason},
             updated_at = ${now}
       where id = ${metaId}
    `)
  })
}

/**
 * Rollback de una corrida automática. Nunca toca filas cargadas a mano:
 * el filtro es por `batch_id` (o por `created_by like 'system:%'`).
 */
export async function rollbackBatch(batchId?: string): Promise<number> {
  assertSupported()
  const db = getDrizzleDb()
  let deleted = 0
  await db.transaction(async (tx) => {
    const selector = batchId
      ? sql`batch_id = ${batchId}`
      : sql`created_by like 'system:%'`
    const rows = (await tx.execute(sql`
      select ausencia_id from ausencias_meta where ${selector} and ausencia_id is not null
    `)) as unknown as Array<{ ausencia_id: string }>
    for (const row of rows) {
      await tx.execute(sql`delete from auth_custom.ausencias where id = ${row.ausencia_id}`)
    }
    await tx.execute(sql`delete from ausencias_meta where ${selector}`)
    deleted = rows.length
  })
  return deleted
}

export type ApprovedTimeOffRow = {
  id: string
  fechaDesde: string
  fechaHasta: string
  type: string
  note: string | null
}

/**
 * Ausencias manuales aprobadas de una persona. `time_off` es MEMBER-scoped, así
 * que se resuelve la persona por `members.person_id`. Solo `approved`: una
 * solicitud pendiente no debe aparecer en el calendario de la otra plataforma.
 */
export async function listApprovedTimeOffForPerson(personId: string): Promise<ApprovedTimeOffRow[]> {
  assertSupported()
  const rows = (await getDrizzleDb().execute(sql`
    select t.id,
           t.start_date::text as fecha_desde,
           t.end_date::text   as fecha_hasta,
           t.type,
           t.note
      from time_off t
      join members m on m.id = t.member_id
     where m.person_id = ${personId}
       and t.status = 'approved'
     order by t.start_date
  `)) as unknown as Array<Record<string, unknown>>
  return rows.map((row) => ({
    id: String(row.id),
    fechaDesde: String(row.fecha_desde),
    fechaHasta: String(row.fecha_hasta),
    type: String(row.type),
    note: (row.note as string | null) ?? null,
  }))
}

/**
 * Filas de meta activas de una persona y una fuente, con sus fechas vigentes.
 *
 * Las fechas se leen de la tabla real (`coalesce` con las locales, que solo
 * existen mientras la fila no está publicada). Sin ellas, la reconciliación de
 * una ventana cancelaría ausencias que simplemente están fuera del rango.
 */
export async function listActiveMeta(
  personId: string,
  source: AusenciaSource,
): Promise<Array<{ metaId: string; externalId: string; desde: string; hasta: string }>> {
  assertSupported()
  const rows = (await getDrizzleDb().execute(sql`
    select m.id as meta_id,
           m.external_id,
           coalesce(a.fecha_desde, m.fecha_desde)::text as desde,
           coalesce(a.fecha_hasta, m.fecha_hasta)::text as hasta
      from ausencias_meta m
      left join auth_custom.ausencias a on a.id = m.ausencia_id
     where m.person_id = ${personId}
       and m.source = ${source}
       and m.status = 'active'
  `)) as unknown as Array<Record<string, unknown>>
  return rows.map((row) => ({
    metaId: String(row.meta_id),
    externalId: String(row.external_id),
    desde: String(row.desde),
    hasta: String(row.hasta),
  }))
}

// ---------------------------------------------------------------------------
// Lecturas de las fuentes para la proyección por ventana (cron)
// ---------------------------------------------------------------------------

export type VacationBlockRow = {
  personId: string
  requestId: string
  fechaDesde: string
  fechaHasta: string
}

/**
 * Bloques de vacaciones aprobados (supervisor + PM, no cancelados) que tocan
 * la ventana. Una solicitud puede tener hasta 3 bloques: cada uno es una
 * ausencia propia (`external_id = requestId:startDate`).
 */
export async function listVacationBlocksForWindow(
  from: string,
  to: string,
): Promise<VacationBlockRow[]> {
  assertSupported()
  const rows = (await getDrizzleDb().execute(sql`
    select m.person_id,
           r.id as request_id,
           b.start_date::text as fecha_desde,
           b.end_date::text   as fecha_hasta
      from vacation_requests r
      join vacation_blocks b on b.request_id = r.id
      join members m on m.id = r.member_id
     where r.status_supervisor = 'approved'
       and r.status_pm = 'approved'
       and r.cancelled_at is null
       and m.person_id is not null
       and b.start_date <= ${to}::date
       and b.end_date   >= ${from}::date
     order by m.person_id, b.start_date
  `)) as unknown as Array<Record<string, unknown>>
  return rows.map((row) => ({
    personId: String(row.person_id),
    requestId: String(row.request_id),
    fechaDesde: String(row.fecha_desde),
    fechaHasta: String(row.fecha_hasta),
  }))
}

export type PfLeaveRow = {
  personId: string
  pfId: string
  fechaDesde: string
  fechaHasta: string
  leaveType: string
}

/** Licencias oficiales de PeopleForce que tocan la ventana, sin las dadas de baja. */
export async function listPeopleForceLeavesForWindow(
  from: string,
  to: string,
): Promise<PfLeaveRow[]> {
  assertSupported()
  const rows = (await getDrizzleDb().execute(sql`
    select l.person_id, l.id as pf_id,
           l.starts_on::text as fecha_desde,
           l.ends_on::text   as fecha_hasta,
           l.leave_type
      from peopleforce_leaves l
     where l.official = 1
       and l.starts_on <= ${to}::date
       and l.ends_on   >= ${from}::date
       and not exists (
         select 1 from peopleforce_leave_cancellations c where c.pf_id = l.id
       )
     order by l.person_id, l.starts_on
  `)) as unknown as Array<Record<string, unknown>>
  return rows.map((row) => ({
    personId: String(row.person_id),
    pfId: String(row.pf_id),
    fechaDesde: String(row.fecha_desde),
    fechaHasta: String(row.fecha_hasta),
    leaveType: String(row.leave_type ?? ""),
  }))
}

export type ManualRow = {
  personId: string
  timeOffId: string
  fechaDesde: string
  fechaHasta: string
  type: string
}

/** Ausencias manuales aprobadas que tocan la ventana. */
export async function listManualForWindow(from: string, to: string): Promise<ManualRow[]> {
  assertSupported()
  const rows = (await getDrizzleDb().execute(sql`
    select m.person_id, t.id,
           t.start_date::text as fecha_desde,
           t.end_date::text   as fecha_hasta,
           t.type
      from time_off t
      join members m on m.id = t.member_id
     where t.status = 'approved'
       and m.person_id is not null
       and t.start_date <= ${to}::date
       and t.end_date   >= ${from}::date
     order by m.person_id, t.start_date
  `)) as unknown as Array<Record<string, unknown>>
  return rows.map((row) => ({
    personId: String(row.person_id),
    timeOffId: String(row.id),
    fechaDesde: String(row.fecha_desde),
    fechaHasta: String(row.fecha_hasta),
    type: String(row.type),
  }))
}

/** Persona dueña de un member (para proyectar después de una acción manual). */
export async function getPersonIdByMember(memberId: string): Promise<string | null> {
  assertSupported()
  const rows = (await getDrizzleDb().execute(sql`
    select person_id from members where id = ${memberId} limit 1
  `)) as unknown as Array<{ person_id: string | null }>
  return rows[0]?.person_id ?? null
}

/** Persona de una ausencia manual por su id (se resuelve ANTES de borrarla). */
export async function getPersonIdByTimeOffId(timeOffId: string): Promise<string | null> {
  assertSupported()
  const rows = (await getDrizzleDb().execute(sql`
    select m.person_id
      from time_off t
      join members m on m.id = t.member_id
     where t.id = ${timeOffId}
     limit 1
  `)) as unknown as Array<{ person_id: string | null }>
  return rows[0]?.person_id ?? null
}

/**
 * `external_id` de las ausencias que HOY existen en `auth_custom.ausencias`.
 * Es la contracara del badge: lo que no está acá y ya debería estar publicado,
 * se marca en el calendario. El join contra la tabla real (no contra un flag)
 * hace que el badge se corrija solo si alguien borra la fila del otro lado.
 */
export async function listPublishedExternalIds(from: string, to: string): Promise<string[]> {
  assertSupported()
  const rows = (await getDrizzleDb().execute(sql`
    select m.external_id
      from ausencias_meta m
      join auth_custom.ausencias a on a.id = m.ausencia_id
     where m.status = 'active'
       and coalesce(a.fecha_hasta, m.fecha_hasta) >= ${from}::date
       and coalesce(a.fecha_desde, m.fecha_desde) <= ${to}::date
  `)) as unknown as Array<{ external_id: string }>
  return rows.map((row) => String(row.external_id))
}
