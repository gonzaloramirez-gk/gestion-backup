/**
 * members switched facade — same public API as ./members.
 *
 * Delegates to ./members-drizzle when DB_DRIVER=supabase, otherwise to
 * ./members (libsql, default). Generated at cutover; keep in lockstep with
 * ./members.ts (the behavioral source of truth).
 */
import * as live from "./members";
import { getDbDriver } from "../driver";
import { withReadCache } from "../read-cache";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  StoredMember,
  MemberInput,
  GlobalMember,
} from "./members";

export async function listMembers(...args: Parameters<typeof live.listMembers>): ReturnType<typeof live.listMembers> {
  if (useSupabase()) {
    const mod = await import("./members-drizzle");
    return mod.listMembersDrizzle(...args);
  }
  return live.listMembers(...args);
}

export async function getMemberById(...args: Parameters<typeof live.getMemberById>): ReturnType<typeof live.getMemberById> {
  if (useSupabase()) {
    const mod = await import("./members-drizzle");
    return mod.getMemberByIdDrizzle(...args);
  }
  return live.getMemberById(...args);
}

export async function insertMember(...args: Parameters<typeof live.insertMember>): ReturnType<typeof live.insertMember> {
  if (useSupabase()) {
    const mod = await import("./members-drizzle");
    return mod.insertMemberDrizzle(...args);
  }
  return live.insertMember(...args);
}

export async function updateMember(...args: Parameters<typeof live.updateMember>): ReturnType<typeof live.updateMember> {
  if (useSupabase()) {
    const mod = await import("./members-drizzle");
    return mod.updateMemberDrizzle(...args);
  }
  return live.updateMember(...args);
}

export async function searchMembers(...args: Parameters<typeof live.searchMembers>): ReturnType<typeof live.searchMembers> {
  if (useSupabase()) {
    const mod = await import("./members-drizzle");
    return mod.searchMembersDrizzle(...args);
  }
  return live.searchMembers(...args);
}

export async function listMembersGlobalWithPerson(...args: Parameters<typeof live.listMembersGlobalWithPerson>): ReturnType<typeof live.listMembersGlobalWithPerson> {
  // Fase 2 CPU Vercel (2026-12): roster global de solo-lectura, reutilizado
  // con withReadCache (version-keyed: una escritura invalida la entrada).
  return withReadCache("listMembersGlobalWithPerson", [...args], async () => {
    if (useSupabase()) {
      const mod = await import("./members-drizzle");
      return mod.listMembersGlobalWithPersonDrizzle(...args);
    }
    return live.listMembersGlobalWithPerson(...args);
  });
}

export async function getMemberByPersonInCelula(...args: Parameters<typeof live.getMemberByPersonInCelula>): ReturnType<typeof live.getMemberByPersonInCelula> {
  if (useSupabase()) {
    const mod = await import("./members-drizzle");
    return mod.getMemberByPersonInCelulaDrizzle(...args);
  }
  return live.getMemberByPersonInCelula(...args);
}

export async function getMemberByPersonGlobal(...args: Parameters<typeof live.getMemberByPersonGlobal>): ReturnType<typeof live.getMemberByPersonGlobal> {
  if (useSupabase()) {
    const mod = await import("./members-drizzle");
    return mod.getMemberByPersonGlobalDrizzle(...args);
  }
  return live.getMemberByPersonGlobal(...args);
}

export async function listMembersByPersonIds(...args: Parameters<typeof live.listMembersByPersonIds>): ReturnType<typeof live.listMembersByPersonIds> {
  if (useSupabase()) {
    const mod = await import("./members-drizzle");
    return mod.listMembersByPersonIdsDrizzle(...args);
  }
  return live.listMembersByPersonIds(...args);
}

export async function deleteMembersByPersonId(...args: Parameters<typeof live.deleteMembersByPersonId>): ReturnType<typeof live.deleteMembersByPersonId> {
  if (useSupabase()) {
    const mod = await import("./members-drizzle");
    return mod.deleteMembersByPersonIdDrizzle(...args);
  }
  return live.deleteMembersByPersonId(...args);
}

export async function reclusterCelula(...args: Parameters<typeof live.reclusterCelula>): ReturnType<typeof live.reclusterCelula> {
  if (useSupabase()) {
    const mod = await import("./members-drizzle");
    return mod.reclusterCelulaDrizzle(...args);
  }
  return live.reclusterCelula(...args);
}
