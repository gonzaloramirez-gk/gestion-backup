/**
 * Task groups repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/task-groups.ts: shared reusable person
 * groups (mutations are group-scoped, never owner-scoped). The EXISTS-guarded
 * member insert runs as a pre-check + insert with ON CONFLICT DO NOTHING
 * (same outcome). The libsql functions stay the live path — nothing here is
 * called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { getDrizzleDb } from "../drizzle";
import { profiles } from "../auth-custom-schema";
import { members, people, taskGroupMembers, taskGroups, users } from "../drizzle-schema";
import type { GroupWithMembers } from "./task-groups";

type GroupMemberRow = {
  id: string
  name: string
  ownerUserId: string
  ownerUsername: string | null
  personId: string | null
  displayName: string | null
  canonicalName: string | null
  email: string | null
};

function toGroups(rows: GroupMemberRow[]): GroupWithMembers[] {
  const byGroup = new Map<string, GroupWithMembers>();
  for (const row of rows) {
    let group = byGroup.get(row.id);
    if (!group) {
      group = {
        id: row.id,
        name: row.name,
        ownerUserId: row.ownerUserId,
        ownerUsername: row.ownerUsername,
        members: [],
      };
      byGroup.set(row.id, group);
    }
    if (row.personId && row.displayName && row.canonicalName) {
      group.members.push({
        personId: row.personId,
        displayName: row.displayName,
        canonicalName: row.canonicalName,
        email: row.email,
      });
    }
  }
  return [...byGroup.values()];
}

async function selectGroups(where?: SQL): Promise<GroupWithMembers[]> {
  const db = getDrizzleDb();
  const ownerProfile = alias(profiles, "owner_profile");
  const memberProfile = alias(profiles, "member_profile");
  const base = db
    .select({
      id: taskGroups.id,
      name: taskGroups.name,
      ownerUserId: taskGroups.ownerUserId,
      ownerUsername: sql<string | null>`coalesce(${ownerProfile.email}, ${users.username})`,
      personId: people.id,
      displayName: sql<string | null>`coalesce(${memberProfile.fullName}, ${people.displayName})`,
      canonicalName: people.canonicalName,
      email: sql<string | null>`coalesce(${memberProfile.email}, ${people.googleEmail})`,
    })
    .from(taskGroups)
    .leftJoin(users, eq(users.id, taskGroups.ownerUserId))
    .leftJoin(ownerProfile, eq(users.profileId, ownerProfile.id))
    .leftJoin(taskGroupMembers, eq(taskGroupMembers.groupId, taskGroups.id))
    .leftJoin(people, eq(people.id, taskGroupMembers.personId))
    .leftJoin(memberProfile, eq(people.profileId, memberProfile.id))
    .orderBy(sql`lower(${taskGroups.name})`);
  const rows = where ? await base.where(where) : await base;
  return toGroups(rows);
}

/** INSERT a group for the owner; returns the new group id. */
export async function createGroupDrizzle(ownerUserId: string, name: string): Promise<string> {
  const db = getDrizzleDb();
  const id = randomUUID();
  await db
    .insert(taskGroups)
    .values({ id, name, ownerUserId, createdAt: new Date().toISOString() });
  return id;
}

/** Every group with its members and owner, ordered by name — shared view. */
export async function listGroupsDrizzle(): Promise<GroupWithMembers[]> {
  return selectGroups();
}

/** One group with its members; undefined when the id does not exist. */
export async function getGroupByIdDrizzle(groupId: string): Promise<GroupWithMembers | undefined> {
  const groups = await selectGroups(eq(taskGroups.id, groupId));
  return groups[0];
}

/** Rename any group; false when the id does not exist. */
export async function updateGroupNameDrizzle(groupId: string, name: string): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db.select({ id: taskGroups.id }).from(taskGroups).where(eq(taskGroups.id, groupId));
  if (existing.length === 0) return false;
  await db.update(taskGroups).set({ name }).where(eq(taskGroups.id, groupId));
  return true;
}

/** Replaces the member set of any group (DELETE + INSERT, dupes are no-ops). */
export async function setGroupMembersDrizzle(groupId: string, personIds: string[]): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(taskGroupMembers).where(eq(taskGroupMembers.groupId, groupId));
  const group = await db.select({ id: taskGroups.id }).from(taskGroups).where(eq(taskGroups.id, groupId));
  if (group.length === 0) return;
  const now = new Date().toISOString();
  for (const personId of personIds) {
    await db
      .insert(taskGroupMembers)
      .values({ id: randomUUID(), groupId, personId, createdAt: now })
      .onConflictDoNothing({ target: [taskGroupMembers.groupId, taskGroupMembers.personId] });
  }
}

/** Deletes any group; CASCADE removes its members. False when missing. */
export async function deleteGroupDrizzle(groupId: string): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db.select({ id: taskGroups.id }).from(taskGroups).where(eq(taskGroups.id, groupId));
  if (existing.length === 0) return false;
  await db.delete(taskGroups).where(eq(taskGroups.id, groupId));
  return true;
}

/**
 * Active personIds of a group: a person counts with AT LEAST ONE active
 * member row anywhere. DISTINCT — multiple rows never duplicate.
 */
export async function resolveGroupActivePersonIdsDrizzle(groupId: string): Promise<string[]> {
  const db = getDrizzleDb();
  const rows = await db
    .selectDistinct({ personId: taskGroupMembers.personId })
    .from(taskGroupMembers)
    .innerJoin(members, eq(members.personId, taskGroupMembers.personId))
    .where(and(eq(taskGroupMembers.groupId, groupId), eq(members.status, "active")));
  return rows.map((row) => row.personId);
}
