/**
 * task-groups switched facade — same public API as ./task-groups.
 *
 * Delegates to ./task-groups-drizzle when DB_DRIVER=supabase, otherwise to
 * ./task-groups (libsql, default). Generated at cutover; keep in lockstep with
 * ./task-groups.ts (the behavioral source of truth).
 */
import * as live from "./task-groups";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  GroupWithMembers,
} from "./task-groups";

export async function createGroup(...args: Parameters<typeof live.createGroup>): ReturnType<typeof live.createGroup> {
  if (useSupabase()) {
    const mod = await import("./task-groups-drizzle");
    return mod.createGroupDrizzle(...args);
  }
  return live.createGroup(...args);
}

export async function listGroups(...args: Parameters<typeof live.listGroups>): ReturnType<typeof live.listGroups> {
  if (useSupabase()) {
    const mod = await import("./task-groups-drizzle");
    return mod.listGroupsDrizzle(...args);
  }
  return live.listGroups(...args);
}

export async function getGroupById(...args: Parameters<typeof live.getGroupById>): ReturnType<typeof live.getGroupById> {
  if (useSupabase()) {
    const mod = await import("./task-groups-drizzle");
    return mod.getGroupByIdDrizzle(...args);
  }
  return live.getGroupById(...args);
}

export async function updateGroupName(...args: Parameters<typeof live.updateGroupName>): ReturnType<typeof live.updateGroupName> {
  if (useSupabase()) {
    const mod = await import("./task-groups-drizzle");
    return mod.updateGroupNameDrizzle(...args);
  }
  return live.updateGroupName(...args);
}

export async function setGroupMembers(...args: Parameters<typeof live.setGroupMembers>): ReturnType<typeof live.setGroupMembers> {
  if (useSupabase()) {
    const mod = await import("./task-groups-drizzle");
    return mod.setGroupMembersDrizzle(...args);
  }
  return live.setGroupMembers(...args);
}

export async function deleteGroup(...args: Parameters<typeof live.deleteGroup>): ReturnType<typeof live.deleteGroup> {
  if (useSupabase()) {
    const mod = await import("./task-groups-drizzle");
    return mod.deleteGroupDrizzle(...args);
  }
  return live.deleteGroup(...args);
}

export async function resolveGroupActivePersonIds(...args: Parameters<typeof live.resolveGroupActivePersonIds>): ReturnType<typeof live.resolveGroupActivePersonIds> {
  if (useSupabase()) {
    const mod = await import("./task-groups-drizzle");
    return mod.resolveGroupActivePersonIdsDrizzle(...args);
  }
  return live.resolveGroupActivePersonIds(...args);
}
