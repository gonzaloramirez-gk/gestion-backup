/**
 * Gap justifications repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/gap-justifications.ts: immutable motive
 * + optional link over a gap window, dual-anchored (sheets by member,
 * Supabase by person). Validation, key helpers and the grouped history
 * aggregation are kept identical. The libsql functions stay the live path —
 * nothing here is called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { getDrizzleDb } from "../drizzle";
import {
  gapJustifications,
  initiatives,
  members,
  people,
  tasks,
  users,
} from "../drizzle-schema";
import { clampJustificationMinutesToNet, netMinutesOfWindowHM } from "@/lib/domain/baches";
import type {
  CreateJustificationInput,
  GapJustification,
  JustificationHistoryEntry,
  JustificationSupervisorGroup,
  JustificationUserGroup,
} from "./gap-justifications";

export {
  buildActiveJustificationIndex,
  gapJustificationKey,
  gapJustificationKeyOf,
  isSupabaseTaskId,
  type CreateJustificationInput,
  type GapJustification,
  type JustificationHistoryEntry,
  type JustificationSupervisorGroup,
  type JustificationUserGroup,
} from "./gap-justifications";
import { isSupabaseTaskId } from "./gap-justifications";
import { normalizeRowTimestamps } from "./normalize-row";

type JustificationRow = typeof gapJustifications.$inferSelect;
// The public contract is the domain shape plus the joined author name (the
// raw row's status is typed as string in the schema, so list functions would
// otherwise widen it and break the parity with gap-justifications.ts).
type WithAuthor = GapJustification & { authorName: string | null };

function toGapJustification(row: JustificationRow): GapJustification {
  return normalizeRowTimestamps({
    id: row.id,
    taskId: row.taskId,
    memberId: row.memberId,
    personId: row.personId ?? null,
    gapDate: row.gapDate,
    windowFrom: row.windowFrom,
    windowTo: row.windowTo,
    minutes: Number(row.minutes),
    motive: row.motive,
    link: row.link,
    authorUserId: row.authorUserId,
    status: row.status as GapJustification["status"],
    createdAt: row.createdAt,
    voidedAt: row.voidedAt,
  });
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HH_MM = /^\d{2}:\d{2}$/;

function assertLink(link: string | null | undefined): string | null {
  const trimmed = (link ?? "").trim();
  if (!trimmed) return null;
  if (!/^https?:\/\/.+/i.test(trimmed)) {
    throw new Error("El link debe empezar con http:// o https://.");
  }
  return trimmed;
}

export async function createJustificationDrizzle(input: CreateJustificationInput): Promise<GapJustification> {
  const motive = input.motive.trim();
  if (!motive) throw new Error("El motivo no puede estar vacío.");
  if (!input.taskId || !input.authorUserId) {
    throw new Error("Faltan datos de la justificación.");
  }
  if (!ISO_DATE.test(input.gapDate)) throw new Error("Fecha inválida.");
  if (!HH_MM.test(input.windowFrom) || !HH_MM.test(input.windowTo)) {
    throw new Error("Ventana inválida.");
  }
  if (!Number.isInteger(input.minutes) || input.minutes <= 0) {
    throw new Error("Minutos inválidos.");
  }
  const netMinutes = netMinutesOfWindowHM(input.windowFrom, input.windowTo);
  if (netMinutes <= 0) {
    throw new Error("La ventana neta es 0' (almuerzo excluido) — no se puede justificar.");
  }
  const minutes = clampJustificationMinutesToNet(input.minutes, input.windowFrom, input.windowTo);
  const link = assertLink(input.link);

  const supabase = isSupabaseTaskId(input.taskId);
  const personId = (input.personId ?? "").trim() || null;
  const memberId = (input.memberId ?? "").trim();
  if (supabase) {
    if (!personId) throw new Error("Faltan datos de la justificación.");
  } else {
    if (!memberId) throw new Error("Faltan datos de la justificación.");
    if (personId) throw new Error("Faltan datos de la justificación.");
  }
  const storedMemberId = supabase ? "" : memberId;
  const storedPersonId = supabase ? personId : null;

  const db = getDrizzleDb();
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  await db.insert(gapJustifications).values({
    id,
    taskId: input.taskId,
    memberId: storedMemberId,
    personId: storedPersonId,
    gapDate: input.gapDate,
    windowFrom: input.windowFrom,
    windowTo: input.windowTo,
    minutes,
    motive,
    link,
    authorUserId: input.authorUserId,
    status: "active",
    createdAt,
    voidedAt: null,
  });
  const rows = await db.select().from(gapJustifications).where(eq(gapJustifications.id, id));
  if (!rows[0]) throw new Error("La justificación no se pudo guardar.");
  return toGapJustification(rows[0]);
}

/** Voids a justification. Idempotent; only the author can void. */
export async function voidJustificationByIdDrizzle(
  id: string,
  actorUserId: string,
): Promise<GapJustification> {
  const db = getDrizzleDb();
  const rows = await db.select().from(gapJustifications).where(eq(gapJustifications.id, id));
  const row = rows[0];
  if (!row) throw new Error("La justificación no existe.");
  if (row.status !== "active") return toGapJustification(row);
  if (row.authorUserId !== actorUserId) {
    throw new Error("Solo el autor puede anular esta justificación.");
  }
  const voidedAt = new Date().toISOString();
  await db
    .update(gapJustifications)
    .set({ status: "voided", voidedAt })
    .where(and(eq(gapJustifications.id, id), eq(gapJustifications.status, "active")));
  return { ...toGapJustification(row), status: "voided", voidedAt };
}

export async function getJustificationByIdDrizzle(id: string): Promise<GapJustification | undefined> {
  const db = getDrizzleDb();
  const rows = await db.select().from(gapJustifications).where(eq(gapJustifications.id, id));
  return rows[0] ? toGapJustification(rows[0]) : undefined;
}

/** Active justifications in range — both sheets (by member) and Supabase (by person). */
export async function getActiveForRangeDrizzle(desde: string, hasta: string): Promise<GapJustification[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(gapJustifications)
    .where(
      and(
        gte(gapJustifications.gapDate, desde),
        lte(gapJustifications.gapDate, hasta),
        eq(gapJustifications.status, "active"),
      ),
    )
    .orderBy(desc(gapJustifications.gapDate), asc(gapJustifications.windowFrom));
  return rows.map(toGapJustification);
}

async function listForTaskAnchorDrizzle(
  anchor: { memberId?: string; personId?: string },
  taskId: string,
  desde: string,
  hasta: string,
  status: "active" | "voided",
): Promise<WithAuthor[]> {
  const db = getDrizzleDb();
  const anchorCondition =
    anchor.memberId !== undefined
      ? eq(gapJustifications.memberId, anchor.memberId)
      : eq(gapJustifications.personId, anchor.personId ?? "");
  const rows = await db
    .select({ justification: gapJustifications, authorName: users.username })
    .from(gapJustifications)
    .leftJoin(users, eq(users.id, gapJustifications.authorUserId))
    .where(
      and(
        eq(gapJustifications.taskId, taskId),
        anchorCondition,
        gte(gapJustifications.gapDate, desde),
        lte(gapJustifications.gapDate, hasta),
        eq(gapJustifications.status, status),
      ),
    )
    .orderBy(
      desc(gapJustifications.gapDate),
      asc(gapJustifications.windowFrom),
      ...(status === "voided" ? [asc(gapJustifications.createdAt)] : []),
    );
  return rows.map((row) => ({ ...toGapJustification(row.justification), authorName: row.authorName }));
}

/** Active justifications of one (task, member) in range — sheets dialog. */
export async function listActiveForTaskMemberDrizzle(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  return listForTaskAnchorDrizzle({ memberId }, taskId, desde, hasta, "active");
}

/** Active justifications of one (task, person) in range — Supabase dialog. */
export async function listActiveForTaskPersonDrizzle(
  taskId: string,
  personId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  return listForTaskAnchorDrizzle({ personId }, taskId, desde, hasta, "active");
}

/** Active justifications of ONE Supabase task in range, every person (timeline paint). */
export async function listActiveForSupabaseTaskDrizzle(
  taskId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ justification: gapJustifications, authorName: users.username })
    .from(gapJustifications)
    .leftJoin(users, eq(users.id, gapJustifications.authorUserId))
    .where(
      and(
        eq(gapJustifications.taskId, taskId),
        gte(gapJustifications.gapDate, desde),
        lte(gapJustifications.gapDate, hasta),
        eq(gapJustifications.status, "active"),
      ),
    )
    .orderBy(desc(gapJustifications.gapDate), asc(gapJustifications.windowFrom));
  return rows.map((row) => ({ ...toGapJustification(row.justification), authorName: row.authorName }));
}

/** Voided justifications of one (task, member) in range — sheets dialog. */
export async function listVoidedForTaskMemberDrizzle(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  return listForTaskAnchorDrizzle({ memberId }, taskId, desde, hasta, "voided");
}

/** Voided justifications of one (task, person) in range — Supabase dialog. */
export async function listVoidedForTaskPersonDrizzle(
  taskId: string,
  personId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  return listForTaskAnchorDrizzle({ personId }, taskId, desde, hasta, "voided");
}

/**
 * Range history in ONE query (joins to tasks, initiatives, members, people,
 * users — no N+1), grouped author-supervisor -> member/person. Includes
 * voided rows, newest first. Sheets groups by member, Supabase by person.
 */
export async function listHistoryGroupedDrizzle(
  desde: string,
  hasta: string,
): Promise<JustificationSupervisorGroup[]> {
  const db = getDrizzleDb();
  const memberPeople = alias(people, "member_people");
  const directPeople = alias(people, "direct_people");
  const memberUsers = alias(users, "member_users");
  const authorUsers = alias(users, "author_users");
  const rows = await db
    .select({
      justification: gapJustifications,
      taskTitle: tasks.title,
      initiativeName: initiatives.name,
      memberName: members.name,
      personName: memberPeople.displayName,
      directPersonName: directPeople.displayName,
      memberCelula: memberUsers.celula,
      authorName: authorUsers.username,
    })
    .from(gapJustifications)
    .leftJoin(tasks, eq(tasks.id, gapJustifications.taskId))
    .leftJoin(
      initiatives,
      sql`${initiatives.schemaId} = CASE WHEN ${gapJustifications.taskId} LIKE 'supabase:%' THEN SUBSTR(${gapJustifications.taskId}, 10) ELSE NULL END`,
    )
    .leftJoin(members, eq(members.id, gapJustifications.memberId))
    .leftJoin(memberPeople, eq(memberPeople.id, members.personId))
    .leftJoin(directPeople, eq(directPeople.id, gapJustifications.personId))
    .leftJoin(memberUsers, eq(memberUsers.id, members.userId))
    .leftJoin(authorUsers, eq(authorUsers.id, gapJustifications.authorUserId))
    .where(and(gte(gapJustifications.gapDate, desde), lte(gapJustifications.gapDate, hasta)))
    .orderBy(
      sql`lower(${authorUsers.username})`,
      sql`lower(${members.name})`,
      desc(gapJustifications.gapDate),
      asc(gapJustifications.windowFrom),
    );

  // Person cell: first non-null owner cell among roster rows with that person.
  // Mirrors the original's correlated subquery exactly: the non-null filter
  // runs in SQL and LIMIT 1 returns the first match — never scanning a fixed
  // window that could miss the valid row beyond it.
  const personCells = new Map<string, string | null>();
  async function personCell(personId: string): Promise<string | null> {
    if (personCells.has(personId)) return personCells.get(personId) ?? null;
    const found = await db
      .select({ celula: memberUsers.celula })
      .from(members)
      .leftJoin(memberUsers, eq(memberUsers.id, members.userId))
      .where(and(eq(members.personId, personId), isNotNull(memberUsers.celula)))
      .limit(1);
    const cell = found[0]?.celula ?? null;
    personCells.set(personId, cell);
    return cell;
  }

  const bySupervisor = new Map<string, JustificationSupervisorGroup>();
  for (const row of rows) {
    const base = toGapJustification(row.justification);
    const isPersonRow = Boolean(base.personId);
    const entry: JustificationHistoryEntry = {
      ...base,
      taskTitle:
        row.taskTitle ?? row.initiativeName ?? (isPersonRow ? base.taskId.slice("supabase:".length) : "Tarea eliminada"),
      memberName: isPersonRow
        ? (row.directPersonName ?? "Miembro")
        : (row.personName ?? row.memberName ?? "Miembro eliminado"),
      celula: isPersonRow
        ? base.personId
          ? await personCell(base.personId)
          : null
        : (row.memberCelula ?? null),
      authorName: row.authorName,
    };
    let sup = bySupervisor.get(base.authorUserId);
    if (!sup) {
      sup = { supervisorId: base.authorUserId, supervisorName: row.authorName ?? "Supervisor", users: [] };
      bySupervisor.set(base.authorUserId, sup);
    }
    let userGroup: JustificationUserGroup | undefined = sup.users.find((u) =>
      isPersonRow ? u.personId === base.personId : u.memberId === base.memberId && !u.personId,
    );
    if (!userGroup) {
      userGroup = {
        memberId: isPersonRow ? "" : base.memberId,
        personId: isPersonRow ? base.personId : null,
        memberName: entry.memberName,
        celula: entry.celula,
        justifications: [],
      };
      sup.users.push(userGroup);
    }
    userGroup.justifications.push(entry);
  }
  return [...bySupervisor.values()];
}
