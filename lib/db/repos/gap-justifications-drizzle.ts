/**
 * Gap justifications repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/gap-justifications.ts: immutable motive
 * + optional link over a gap window, dual-anchored (sheets by member,
 * Supabase by person). Validation, key helpers and the grouped history
 * aggregation are kept identical. The libsql functions stay the live path —
 * nothing here is called by production code yet (see lib/db/driver.ts).
 *
 * Anchor kinds (083) are part of the contract: every WINDOW read filters
 * `anchor_kind = 'window'` and every EXCESS read filters
 * `anchor_kind = 'excess'`, exactly like the original. Without those filters an
 * `excess`-anchored justification would answer a window/dialog/timeline read
 * and mark an unjustified gap as justified.
 */
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gte, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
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
import {
  EXCESS_PERIODS_SEC,
  netMinutesOfWindowHM,
  type ExcessPeriod,
} from "@/lib/domain/baches";
import type {
  ActiveJustificationSumRow,
  AnchorJustificationDayRow,
  CreateJustificationInput,
  GapJustification,
  GapJustificationAnchorKind,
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
  type GapJustificationAnchorKind,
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

/** Normalizes the stored anchor kind to the domain (083). */
function toAnchorKind(value: string | null | undefined): GapJustificationAnchorKind {
  return value === "excess" ? "excess" : "window";
}

/** Normalizes the period read from the anchor columns (083). */
function toExcessPeriod(value: string | null | undefined): ExcessPeriod | null {
  return value === "morning" || value === "afternoon" ? value : null;
}

/** Seconds of the day → "HH:MM" (the window columns of an excess row). */
function hmOfSecondsOfDay(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hours = String(Math.floor(safe / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((safe % 3600) / 60)).padStart(2, "0");
  return `${hours}:${minutes}`;
}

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
    anchorKind: toAnchorKind(row.anchorKind),
    excessDate: row.excessDate ?? null,
    excessPeriod: toExcessPeriod(row.excessPeriod),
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
  if (!Number.isInteger(input.minutes) || input.minutes <= 0) {
    throw new Error("Minutos inválidos.");
  }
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

  const anchorKind: GapJustificationAnchorKind = input.anchorKind === "excess" ? "excess" : "window";
  let windowFrom: string;
  let windowTo: string;
  let minutes: number;
  let excessDate: string | null = null;
  let excessPeriod: ExcessPeriod | null = null;
  if (anchorKind === "excess") {
    const period = toExcessPeriod(input.excessPeriod);
    if (!period) throw new Error("Período inválido.");
    const bounds = EXCESS_PERIODS_SEC.find((item) => item.period === period);
    if (!bounds) throw new Error("Período inválido.");
    // The excess anchor is its own columns (083, D2): the date travels in
    // `gap_date`/`excess_date` and the period in `excess_period`. The window
    // columns keep the period bounds only to satisfy the historic NOT NULL; the
    // anchor is NEVER a synthetic window.
    excessDate = input.gapDate;
    excessPeriod = period;
    windowFrom = hmOfSecondsOfDay(bounds.startSec);
    windowTo = hmOfSecondsOfDay(bounds.endSec);
    // The O2 clamp (min(requested, bucket)) lives in the core, which knows the
    // bucket.
    minutes = Math.round(input.minutes);
    if (minutes <= 0) throw new Error("Minutos inválidos.");
  } else {
    if (!input.windowFrom || !input.windowTo) throw new Error("Ventana inválida.");
    if (!HH_MM.test(input.windowFrom) || !HH_MM.test(input.windowTo)) {
      throw new Error("Ventana inválida.");
    }
    // FIX wall-vs-net: the NET of the window is stored (round(net/60), without
    // lunch), never the wall. Old rows with wall are clamped on read.
    const spanNetMinutes = netMinutesOfWindowHM(input.windowFrom, input.windowTo);
    const resolvedNetMinutes = input.windowNetMinutes;
    const netMinutes =
      typeof resolvedNetMinutes === "number" && Number.isFinite(resolvedNetMinutes)
        ? Math.max(0, Math.floor(resolvedNetMinutes))
        : spanNetMinutes;
    if (netMinutes <= 0) {
      throw new Error("La ventana neta es 0' (almuerzo excluido) — no se puede justificar.");
    }
    // Silent clamp with a hint in the UI.
    minutes = Math.max(0, Math.min(Math.round(input.minutes), netMinutes));
    if (minutes <= 0) throw new Error("Minutos inválidos.");
    windowFrom = input.windowFrom;
    windowTo = input.windowTo;
  }

  const db = getDrizzleDb();
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  await db.insert(gapJustifications).values({
    id,
    taskId: input.taskId,
    memberId: storedMemberId,
    personId: storedPersonId,
    gapDate: input.gapDate,
    windowFrom,
    windowTo,
    minutes,
    motive,
    link,
    authorUserId: input.authorUserId,
    status: "active",
    anchorKind,
    excessDate,
    excessPeriod,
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

/**
 * Active WINDOW justifications in range — both sheets (by member) and Supabase
 * (by person). Mirrors gap-justifications.ts `getActiveForRange`: the excess
 * anchor kind is excluded, it is read by `getActiveExcessForRangeDrizzle`.
 */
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
        eq(gapJustifications.anchorKind, "window"),
      ),
    )
    .orderBy(desc(gapJustifications.gapDate), asc(gapJustifications.windowFrom));
  return rows.map(toGapJustification);
}

/**
 * Active EXCESS justifications in range (083) — every task and person in ONE
 * query, anchored by `excess_date` + `excess_period`. Mirrors
 * gap-justifications.ts `getActiveExcessForRange`.
 */
export async function getActiveExcessForRangeDrizzle(
  desde: string,
  hasta: string,
): Promise<GapJustification[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(gapJustifications)
    .where(
      and(
        eq(gapJustifications.anchorKind, "excess"),
        gte(gapJustifications.excessDate, desde),
        lte(gapJustifications.excessDate, hasta),
        eq(gapJustifications.status, "active"),
      ),
    )
    .orderBy(desc(gapJustifications.excessDate), asc(gapJustifications.excessPeriod));
  return rows.map(toGapJustification);
}

/**
 * Shared (task, anchor) range read for the four dialog lists. `anchorKind`
 * decides BOTH the filtered kind and the anchor column the range applies to:
 * window rows anchor on `gap_date`, excess rows on `excess_date` (083) — the
 * same two predicates the original writes per function.
 */
async function listForTaskAnchorDrizzle(
  anchor: { memberId?: string; personId?: string },
  taskId: string,
  desde: string,
  hasta: string,
  status: "active" | "voided",
  anchorKind: GapJustificationAnchorKind,
): Promise<WithAuthor[]> {
  const db = getDrizzleDb();
  const anchorCondition =
    anchor.memberId !== undefined
      ? eq(gapJustifications.memberId, anchor.memberId)
      : eq(gapJustifications.personId, anchor.personId ?? "");
  const range =
    anchorKind === "excess"
      ? and(gte(gapJustifications.excessDate, desde), lte(gapJustifications.excessDate, hasta))
      : and(gte(gapJustifications.gapDate, desde), lte(gapJustifications.gapDate, hasta));
  const rows = await db
    .select({
      justification: gapJustifications,
      authorName: sql<string | null>`coalesce((select p.email from auth_custom.profiles p where p.id = ${users.profileId}), ${users.username})`,
    })
    .from(gapJustifications)
    .leftJoin(users, eq(users.id, gapJustifications.authorUserId))
    .where(
      and(
        eq(gapJustifications.taskId, taskId),
        anchorCondition,
        eq(gapJustifications.anchorKind, anchorKind),
        range,
        eq(gapJustifications.status, status),
      ),
    )
    .orderBy(
      anchorKind === "excess" ? desc(gapJustifications.excessDate) : desc(gapJustifications.gapDate),
      anchorKind === "excess" ? asc(gapJustifications.excessPeriod) : asc(gapJustifications.windowFrom),
      // `created_at` only breaks ties in the two orderings that have it: the
      // voided lists and the excess lists. The active window list keeps the
      // original's two-column order.
      ...(anchorKind === "excess" || status === "voided" ? [asc(gapJustifications.createdAt)] : []),
    );
  return rows.map((row) => ({ ...toGapJustification(row.justification), authorName: row.authorName }));
}

/** Active WINDOW justifications of one (task, member) in range — sheets dialog. */
export async function listActiveForTaskMemberDrizzle(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  return listForTaskAnchorDrizzle({ memberId }, taskId, desde, hasta, "active", "window");
}

/** Active WINDOW justifications of one (task, person) in range — Supabase dialog. */
export async function listActiveForTaskPersonDrizzle(
  taskId: string,
  personId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  return listForTaskAnchorDrizzle({ personId }, taskId, desde, hasta, "active", "window");
}

/** Active EXCESS justifications of one (task, member) in range (083) — sheets dialog. */
export async function listActiveExcessForTaskMemberDrizzle(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  return listForTaskAnchorDrizzle({ memberId }, taskId, desde, hasta, "active", "excess");
}

/** Active EXCESS justifications of one (task, person) in range (083) — Supabase dialog. */
export async function listActiveExcessForTaskPersonDrizzle(
  taskId: string,
  personId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  return listForTaskAnchorDrizzle({ personId }, taskId, desde, hasta, "active", "excess");
}

/** Active WINDOW justifications of ONE Supabase task in range, every person (timeline paint). */
export async function listActiveForSupabaseTaskDrizzle(
  taskId: string,
  desde: string,
  hasta: string,
  /** Optional exact movement dates: avoid reading annotations on empty days. */
  dates?: readonly string[],
): Promise<WithAuthor[]> {
  const exactDates =
    dates === undefined
      ? undefined
      : [...new Set(dates)].filter((date) => date >= desde && date <= hasta).sort();
  if (exactDates?.length === 0) return [];
  const dateFilter = exactDates
    ? inArray(gapJustifications.gapDate, exactDates)
    : and(gte(gapJustifications.gapDate, desde), lte(gapJustifications.gapDate, hasta));
  const db = getDrizzleDb();
  const rows = await db
    .select({
      justification: gapJustifications,
      authorName: sql<string | null>`coalesce((select p.email from auth_custom.profiles p where p.id = ${users.profileId}), ${users.username})`,
    })
    .from(gapJustifications)
    .leftJoin(users, eq(users.id, gapJustifications.authorUserId))
    .where(
      and(
        eq(gapJustifications.taskId, taskId),
        eq(gapJustifications.anchorKind, "window"),
        dateFilter,
        eq(gapJustifications.status, "active"),
      ),
    )
    .orderBy(desc(gapJustifications.gapDate), asc(gapJustifications.windowFrom));
  return rows.map((row) => ({ ...toGapJustification(row.justification), authorName: row.authorName }));
}

/** Voided WINDOW justifications of one (task, member) in range — sheets dialog. */
export async function listVoidedForTaskMemberDrizzle(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  return listForTaskAnchorDrizzle({ memberId }, taskId, desde, hasta, "voided", "window");
}

/** Voided WINDOW justifications of one (task, person) in range — Supabase dialog. */
export async function listVoidedForTaskPersonDrizzle(
  taskId: string,
  personId: string,
  desde: string,
  hasta: string,
): Promise<WithAuthor[]> {
  return listForTaskAnchorDrizzle({ personId }, taskId, desde, hasta, "voided", "window");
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
      personName: sql<string | null>`coalesce((select p.full_name from auth_custom.profiles p where p.id = ${memberPeople.profileId}), ${memberPeople.displayName})`,
      directPersonName: sql<string | null>`coalesce((select p.full_name from auth_custom.profiles p where p.id = ${directPeople.profileId}), ${directPeople.displayName})`,
      memberCelula: memberUsers.celula,
      authorName: sql<string | null>`coalesce((select p.email from auth_custom.profiles p where p.id = ${authorUsers.profileId}), ${authorUsers.username})`,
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
      sql`lower(coalesce((select p.email from auth_custom.profiles p where p.id = ${authorUsers.profileId}), ${authorUsers.username}))`,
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

/**
 * Active minutes per (task, member, person, day, anchor) for a SET of tasks —
 * the per-initiative justified fold of /analytics. Mirrors gap-justifications.ts
 * `sumActiveJustificationMinutes`: `COALESCE(SUM(minutes), 0)` so a group with
 * no rows is 0 and NOT NULL, filtered to `status = 'active'`, optionally bounded
 * by the anchor day (excess_date falls back to gap_date).
 */
export async function sumActiveJustificationMinutesDrizzle(
  taskIds: readonly string[],
  range?: { desde: string; hasta: string },
): Promise<ActiveJustificationSumRow[]> {
  if (taskIds.length === 0) return [];
  const db = getDrizzleDb();
  // `::text` is REQUIRED: a raw SQL expression bypasses Drizzle's column
  // mapper, and postgres.js parses a `date` (OID 1082) into a JS Date. Casting
  // to text keeps the libsql `YYYY-MM-DD` string shape; ISO date text also
  // compares lexicographically in the range filters below.
  const day = sql<string>`coalesce(${gapJustifications.excessDate}, ${gapJustifications.gapDate})::text`;
  // Postgres returns SUM(numeric/bigint) as a string (and NULL when the group
  // is empty); COALESCE turns the empty group into 0, Number() normalizes the
  // string — the libsql driver already hands back a number.
  const minutes = sql<string>`coalesce(sum(${gapJustifications.minutes}), 0)`;
  const conditions = [
    eq(gapJustifications.status, "active"),
    inArray(gapJustifications.taskId, [...taskIds]),
  ];
  if (range) conditions.push(sql`${day} >= ${range.desde}`, sql`${day} <= ${range.hasta}`);
  const rows = await db
    .select({
      taskId: gapJustifications.taskId,
      memberId: gapJustifications.memberId,
      personId: gapJustifications.personId,
      day,
      anchorKind: gapJustifications.anchorKind,
      excessPeriod: gapJustifications.excessPeriod,
      minutes,
    })
    .from(gapJustifications)
    .where(and(...conditions))
    .groupBy(
      gapJustifications.taskId,
      gapJustifications.memberId,
      gapJustifications.personId,
      day,
      gapJustifications.anchorKind,
      gapJustifications.excessPeriod,
    );
  return rows.map((row) => ({
    task_id: row.taskId,
    member_id: row.memberId,
    person_id: row.personId ?? null,
    day: String(row.day),
    anchor_kind: toAnchorKind(row.anchorKind),
    excess_period: toExcessPeriod(row.excessPeriod),
    minutes: Number(row.minutes ?? 0),
  }));
}

/**
 * Active minutes per (task, day, anchor) for ONE anchor — person (platform) OR
 * member (sheet), both when the user has the two. Mirrors gap-justifications.ts
 * `sumActiveJustificationMinutesByAnchor`, including its early return when both
 * anchors are blank and the OR between them.
 */
export async function sumActiveJustificationMinutesByAnchorDrizzle(input: {
  desde: string;
  hasta: string;
  personId?: string | null;
  memberId?: string | null;
}): Promise<AnchorJustificationDayRow[]> {
  const personId = input.personId?.trim();
  const memberId = input.memberId?.trim();
  if (!personId && !memberId) return [];
  const db = getDrizzleDb();
  // Same `::text` cast and reason as sumActiveJustificationMinutesDrizzle.
  const day = sql<string>`coalesce(${gapJustifications.excessDate}, ${gapJustifications.gapDate})::text`;
  const minutes = sql<string>`coalesce(sum(${gapJustifications.minutes}), 0)`;
  const anchorConditions: Parameters<typeof or> = [];
  if (personId) anchorConditions.push(eq(gapJustifications.personId, personId));
  if (memberId) anchorConditions.push(eq(gapJustifications.memberId, memberId));
  const rows = await db
    .select({
      taskId: gapJustifications.taskId,
      day,
      anchorKind: gapJustifications.anchorKind,
      excessPeriod: gapJustifications.excessPeriod,
      minutes,
    })
    .from(gapJustifications)
    .where(
      and(
        eq(gapJustifications.status, "active"),
        or(...anchorConditions),
        sql`${day} >= ${input.desde}`,
        sql`${day} <= ${input.hasta}`,
      ),
    )
    .groupBy(gapJustifications.taskId, day, gapJustifications.anchorKind, gapJustifications.excessPeriod);
  return rows.map((row) => ({
    task_id: row.taskId,
    day: String(row.day),
    anchor_kind: toAnchorKind(row.anchorKind),
    excess_period: toExcessPeriod(row.excessPeriod),
    minutes: Number(row.minutes ?? 0),
  }));
}

/**
 * Active justification minutes grouped by (task, member, person, day, anchor,
 * period) for a closed day range — the cross-initiative read that
 * `lib/services/exclusive-times.ts` uses.
 *
 * Same two pitfalls as its siblings: `coalesce(excess_date, gap_date)` is cast
 * to TEXT because postgres.js would parse a bare `date` OID into a JS Date, and
 * the SUM comes back as a bigint string, so it is coerced with `Number`.
 */
export async function sumActiveJustificationMinutesInRangeDrizzle(
  desde: string,
  hasta: string,
): Promise<ActiveJustificationSumRow[]> {
  const db = getDrizzleDb();
  const day = sql<string>`coalesce(${gapJustifications.excessDate}, ${gapJustifications.gapDate})::text`;
  const minutes = sql<string>`coalesce(sum(${gapJustifications.minutes}), 0)`;
  const rows = await db
    .select({
      taskId: gapJustifications.taskId,
      memberId: gapJustifications.memberId,
      personId: gapJustifications.personId,
      day,
      anchorKind: gapJustifications.anchorKind,
      excessPeriod: gapJustifications.excessPeriod,
      minutes,
    })
    .from(gapJustifications)
    .where(
      and(
        eq(gapJustifications.status, "active"),
        sql`${day} >= ${desde}`,
        sql`${day} <= ${hasta}`,
      ),
    )
    .groupBy(
      gapJustifications.taskId,
      gapJustifications.memberId,
      gapJustifications.personId,
      day,
      gapJustifications.anchorKind,
      gapJustifications.excessPeriod,
    );
  return rows.map((row) => ({
    task_id: row.taskId,
    member_id: row.memberId,
    person_id: row.personId ?? null,
    day: String(row.day),
    anchor_kind: toAnchorKind(row.anchorKind),
    excess_period: toExcessPeriod(row.excessPeriod),
    minutes: Number(row.minutes ?? 0),
  }));
}
