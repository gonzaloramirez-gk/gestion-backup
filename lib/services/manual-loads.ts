/**
 * Carga manual de tareas no trackeadas — reglas de aplicación.
 *
 * El permiso NO se decide acá a partir de un email: se resuelve por
 * `person_id` contra `manual_load_profiles`. Tener fila es poder cargar, y el
 * perfil fija bu/track/activity/team_owner — nada de eso viene del cliente
 * salvo los tres campos de selección, que se validan contra el perfil exacto.
 */
import { toArgDate } from "@/lib/domain/date"
import {
  ACTIVITY_FIELDS,
  FIELD_LABELS,
  isManualLoadActivity,
  parseFieldValue,
  validateManualLoad,
  type ManualLoadActivity,
  type ManualLoadFieldKey,
} from "@/lib/domain/manual-loads"
import {
  findActiveProfile,
  listActiveProfiles,
  listLoadsForDay,
  upsertLoad,
  type ManualLoadProfile,
  type ManualTaskLoad,
} from "@/lib/db/repos/manual-loads-switch"

export type ManualLoadSlot = {
  profile: ManualLoadProfile
  /** Carga ya guardada hoy para esa iniciativa, si existe. */
  load: ManualTaskLoad | null
}

export type ManualLoadPageData = {
  today: string
  slots: ManualLoadSlot[]
}

/** Datos de la página: perfiles habilitados + lo cargado hoy. */
export async function getManualLoadPageData(
  personId: string,
  now: Date = new Date(),
): Promise<ManualLoadPageData> {
  const today = toArgDate(now.toISOString())
  const [profiles, loads] = await Promise.all([
    listActiveProfiles(personId),
    listLoadsForDay(personId, today),
  ])
  const byKey = new Map(loads.map((load) => [loadKey(load.bu, load.track, load.activity), load]))
  return {
    today,
    slots: profiles.map((profile) => ({
      profile,
      load: byKey.get(loadKey(profile.bu, profile.track, profile.activity)) ?? null,
    })),
  }
}

function loadKey(bu: string, track: string, activity: string): string {
  return `${bu}\u0000${track}\u0000${activity}`
}

export type SaveManualLoadResult =
  | { ok: true; load: ManualTaskLoad; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] }

export type SaveManualLoadInput = {
  personId: string
  bu: string
  track: string
  activity: string
  /** Valores crudos del form (strings), solo los de la actividad. */
  raw: Partial<Record<ManualLoadFieldKey, unknown>>
  now?: Date
}

/**
 * Guarda (o corrige) la carga del día. Devuelve errores de validación en vez
 * de lanzar: el form los muestra tal cual.
 */
export async function saveManualLoad(input: SaveManualLoadInput): Promise<SaveManualLoadResult> {
  if (!isManualLoadActivity(input.activity)) {
    return { ok: false, errors: ["Actividad inválida."], warnings: [] }
  }
  const activity: ManualLoadActivity = input.activity

  // Permiso + routing en una sola lectura: el team_owner sale del PERFIL, no
  // del form (el cliente no puede elegirlo ni pisarlo).
  const profile = await findActiveProfile(input.personId, input.bu, input.track, activity)
  if (!profile) {
    return { ok: false, errors: ["No tenés habilitada esa iniciativa."], warnings: [] }
  }

  const errors: string[] = []
  const parsed: Partial<Record<ManualLoadFieldKey, number | null>> = {}
  for (const field of ACTIVITY_FIELDS[activity]) {
    const value = parseFieldValue(typeof input.raw[field] === "string" ? (input.raw[field] as string) : null)
    if (value === "invalid") {
      errors.push(`${FIELD_LABELS[field]} debe ser un número entero.`)
      continue
    }
    parsed[field] = value
  }
  if (errors.length > 0) return { ok: false, errors, warnings: [] }

  const validation = validateManualLoad(activity, parsed)
  if (validation.errors.length > 0) {
    return { ok: false, errors: validation.errors, warnings: validation.warnings }
  }

  const now = input.now ?? new Date()
  const load = await upsertLoad({
    personId: input.personId,
    workDate: toArgDate(now.toISOString()),
    teamOwner: profile.teamOwner,
    bu: profile.bu,
    track: profile.track,
    activity,
    values: validation.values,
  })

  return { ok: true, load, warnings: validation.warnings }
}
