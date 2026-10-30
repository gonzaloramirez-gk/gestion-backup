/**
 * Apercibimientos use cases.
 *
 * Un apercibimiento es un registro disciplinario person-scoped (feature
 * `apercibimientos`): NO es un `time_off`, no bloquea asignaciones ni
 * guardias. El supervisor lo carga desde el calendario o desde la vista
 * dinámica del miembro; el PM solo desde la vista dinámica del matcheador.
 */
import type { Reprimand, ReprimandFields } from "@/lib/domain"
import { getMemberById } from "@/lib/db/repos/members"
import { getPersonById } from "@/lib/db/repos/people"
import { insertReprimand, listReprimandsByPersonIds } from "@/lib/db/repos/reprimands"

export type CreateReprimandInput = ReprimandFields

/** Apercibimientos de una persona (people.id), más recientes primero. */
export async function listReprimandsForPerson(personId: string | null | undefined): Promise<Reprimand[]> {
  if (!personId) return []
  return listReprimandsByPersonIds([personId])
}

/** Apercibimientos de la persona detrás de un miembro del tenant. */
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
