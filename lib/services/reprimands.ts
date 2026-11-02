/**
 * Apercibimientos use cases.
 *
 * Un apercibimiento es un registro disciplinario person-scoped (feature
 * `apercibimientos`): NO es un `time_off`, no bloquea asignaciones ni
 * guardias. El supervisor lo carga/edita/da de baja desde el calendario o
 * desde la vista dinámica del miembro; el PM solo desde la vista dinámica del
 * matcheador.
 *
 * Baja lógica: nunca se borra la fila; queda `deleted_at`/`deleted_by` para
 * auditoría y desaparece de las listas.
 */
import type { Reprimand, ReprimandFields } from "@/lib/domain"
import { getMemberById } from "@/lib/db/repos/members-switch"
import { getPersonById } from "@/lib/db/repos/people-switch"
import {
  getActiveReprimandById,
  insertReprimand,
  listReprimandsByPersonIds,
  softDeleteReprimand,
  updateReprimand,
} from "@/lib/db/repos/reprimands-switch"

export type CreateReprimandInput = ReprimandFields

/** Apercibimientos activos de una persona (people.id), más recientes primero. */
export async function listReprimandsForPerson(personId: string | null | undefined): Promise<Reprimand[]> {
  if (!personId) return []
  return listReprimandsByPersonIds([personId])
}

/** Apercibimientos activos de la persona detrás de un miembro del tenant. */
export async function listReprimandsForMember(userId: string, memberId: string): Promise<Reprimand[]> {
  const member = await getMemberById(userId, memberId)
  return listReprimandsForPerson(member?.personId)
}

/**
 * Carga del supervisor: el miembro tiene que pertenecer a su tenant. El
 * registro se guarda contra la persona global, así lo ve también el PM.
 */
export async function createReprimandForMember(
  userId: string,
  memberId: string,
  fields: CreateReprimandInput,
  createdBy?: string,
): Promise<Reprimand> {
  const member = await getMemberById(userId, memberId)
  if (!member) throw new Error("Miembro no encontrado.")
  const personId = member.personId
  if (!personId) {
    throw new Error("El miembro no tiene una persona vinculada para registrar el apercibimiento.")
  }
  return insertReprimand({ personId, date: fields.date, note: fields.note, createdBy })
}

/** Carga del PM: directo contra la persona global de la vista del matcheador. */
export async function createReprimandForPerson(
  personId: string,
  fields: CreateReprimandInput,
  createdBy?: string,
): Promise<Reprimand> {
  const person = await getPersonById(personId)
  if (!person) throw new Error("Persona no encontrada.")
  return insertReprimand({ personId, date: fields.date, note: fields.note, createdBy })
}

// ---------------------------------------------------------------------------
// Edición y baja lógica
// ---------------------------------------------------------------------------

/**
 * El registro tiene que estar activo y pertenecer a esa persona. Se devuelve
 * "no encontrado" (sin distinguir el motivo) para no filtrar registros ajenos.
 */
async function requireActiveRecordForPerson(
  personId: string,
  reprimandId: string,
): Promise<Reprimand> {
  const record = await getActiveReprimandById(reprimandId)
  if (!record || record.personId !== personId) {
    throw new Error("Apercibimiento no encontrado.")
  }
  return record
}

/** Edición del supervisor: el miembro acota el tenant y la persona. */
export async function updateReprimandForMember(
  userId: string,
  memberId: string,
  reprimandId: string,
  fields: ReprimandFields,
): Promise<Reprimand> {
  const member = await getMemberById(userId, memberId)
  if (!member) throw new Error("Miembro no encontrado.")
  if (!member.personId) throw new Error("Apercibimiento no encontrado.")
  await requireActiveRecordForPerson(member.personId, reprimandId)
  const updated = await updateReprimand(reprimandId, fields)
  if (!updated) throw new Error("Apercibimiento no encontrado.")
  return updated
}

/** Edición del PM: el registro se identifica por id (el PM es global). */
export async function updateReprimandById(
  reprimandId: string,
  fields: ReprimandFields,
): Promise<Reprimand> {
  const record = await getActiveReprimandById(reprimandId)
  if (!record) throw new Error("Apercibimiento no encontrado.")
  const updated = await updateReprimand(reprimandId, fields)
  if (!updated) throw new Error("Apercibimiento no encontrado.")
  return updated
}

/** Baja lógica del supervisor. Devuelve el registro (ya dado de baja). */
export async function deleteReprimandForMember(
  userId: string,
  memberId: string,
  reprimandId: string,
  deletedBy?: string,
): Promise<Reprimand> {
  const member = await getMemberById(userId, memberId)
  if (!member) throw new Error("Miembro no encontrado.")
  if (!member.personId) throw new Error("Apercibimiento no encontrado.")
  const record = await requireActiveRecordForPerson(member.personId, reprimandId)
  if (!(await softDeleteReprimand(reprimandId, deletedBy))) {
    throw new Error("Apercibimiento no encontrado.")
  }
  return record
}

/** Baja lógica del PM: el registro se identifica por id (el PM es global). */
export async function deleteReprimandById(
  reprimandId: string,
  deletedBy?: string,
): Promise<Reprimand> {
  const record = await getActiveReprimandById(reprimandId)
  if (!record) throw new Error("Apercibimiento no encontrado.")
  if (!(await softDeleteReprimand(reprimandId, deletedBy))) {
    throw new Error("Apercibimiento no encontrado.")
  }
  return record
}
