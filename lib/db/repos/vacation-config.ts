/**
 * Vacation user config repository (migration 040) — antigüedad y máx de
 * bloques por member (D4). Sin fila → defaults de la migración.
 */
import { mutate, queryOne } from "../query"
import type { VacationUserConfigRow } from "../schema"

export type VacationUserConfig = {
  memberId: string
  seniorityYears: number
  maxBlocks: number
  updatedBy: string
  updatedAt: string
}

export const VACATION_CONFIG_DEFAULTS = { seniorityYears: 0, maxBlocks: 2 } as const

function toConfig(row: VacationUserConfigRow): VacationUserConfig {
  return {
    memberId: row.member_id,
    seniorityYears: row.seniority_years,
    maxBlocks: row.max_blocks,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  }
}

export async function getVacationUserConfig(memberId: string): Promise<VacationUserConfig> {
  const row = await queryOne<VacationUserConfigRow>(
    "SELECT * FROM vacation_user_config WHERE member_id = ?",
    [memberId],
  )
  if (!row) {
    return {
      memberId,
      seniorityYears: VACATION_CONFIG_DEFAULTS.seniorityYears,
      maxBlocks: VACATION_CONFIG_DEFAULTS.maxBlocks,
      updatedBy: "",
      updatedAt: "",
    }
  }
  return toConfig(row)
}

export async function upsertVacationUserConfig(
  memberId: string,
  input: { seniorityYears: number; maxBlocks: number; updatedBy: string },
): Promise<VacationUserConfig> {
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO vacation_user_config (member_id, seniority_years, max_blocks, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (member_id) DO UPDATE SET
       seniority_years = excluded.seniority_years,
       max_blocks = excluded.max_blocks,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    [memberId, input.seniorityYears, input.maxBlocks, input.updatedBy, now],
  )
  const row = await queryOne<VacationUserConfigRow>(
    "SELECT * FROM vacation_user_config WHERE member_id = ?",
    [memberId],
  )
  if (!row) throw new Error(`Vacation config ${memberId} could not be read after upsert.`)
  return toConfig(row)
}