/**
 * users switched facade — same public API as ./users.
 *
 * Delegates to ./users-drizzle when DB_DRIVER=supabase, otherwise to
 * ./users (libsql, default). Generated at cutover; keep in lockstep with
 * ./users.ts (the behavioral source of truth).
 */
import * as live from "./users";
import type { User } from "@/lib/domain";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  NewUser,
  SupervisorOverview,
} from "./users";

export async function getUserByUsername(...args: Parameters<typeof live.getUserByUsername>): ReturnType<typeof live.getUserByUsername> {
  if (useSupabase()) {
    const mod = await import("./users-drizzle");
    const row = await mod.getUserByUsernameDrizzle(...args);
    if (!row) return undefined;
    // Drizzle returns the camelCase row; the auth callers read the snake_case
    // UserRow shape (password_hash), so normalize at the facade boundary.
    return {
      id: row.id,
      username: row.username,
      password_hash: row.passwordHash,
      role: row.role as User["role"],
      celula: row.celula,
      slack_email: row.slackEmail ?? null,
      created_at: row.createdAt,
    };
  }
  return live.getUserByUsername(...args);
}

export async function insertUser(...args: Parameters<typeof live.insertUser>): ReturnType<typeof live.insertUser> {
  if (useSupabase()) {
    const mod = await import("./users-drizzle");
    return mod.insertUserDrizzle(...args);
  }
  return live.insertUser(...args);
}

export async function updatePassword(...args: Parameters<typeof live.updatePassword>): ReturnType<typeof live.updatePassword> {
  if (useSupabase()) {
    const mod = await import("./users-drizzle");
    return mod.updatePasswordDrizzle(...args);
  }
  return live.updatePassword(...args);
}

export async function updateCelula(...args: Parameters<typeof live.updateCelula>): ReturnType<typeof live.updateCelula> {
  if (useSupabase()) {
    const mod = await import("./users-drizzle");
    return mod.updateCelulaDrizzle(...args);
  }
  return live.updateCelula(...args);
}

export async function updateSlackEmail(...args: Parameters<typeof live.updateSlackEmail>): ReturnType<typeof live.updateSlackEmail> {
  if (useSupabase()) {
    const mod = await import("./users-drizzle");
    return mod.updateSlackEmailDrizzle(...args);
  }
  return live.updateSlackEmail(...args);
}

export async function listSupervisorsForPm(...args: Parameters<typeof live.listSupervisorsForPm>): ReturnType<typeof live.listSupervisorsForPm> {
  if (useSupabase()) {
    const mod = await import("./users-drizzle");
    return mod.listSupervisorsForPmDrizzle(...args);
  }
  return live.listSupervisorsForPm(...args);
}

export async function listSupervisorsByCelula(...args: Parameters<typeof live.listSupervisorsByCelula>): ReturnType<typeof live.listSupervisorsByCelula> {
  if (useSupabase()) {
    const mod = await import("./users-drizzle");
    return mod.listSupervisorsByCelulaDrizzle(...args);
  }
  return live.listSupervisorsByCelula(...args);
}

export async function listUsersByRole(...args: Parameters<typeof live.listUsersByRole>): ReturnType<typeof live.listUsersByRole> {
  if (useSupabase()) {
    const mod = await import("./users-drizzle");
    return mod.listUsersByRoleDrizzle(...args);
  }
  return live.listUsersByRole(...args);
}

export async function listGuardiasPreloadedUsers(...args: Parameters<typeof live.listGuardiasPreloadedUsers>): ReturnType<typeof live.listGuardiasPreloadedUsers> {
  if (useSupabase()) {
    const mod = await import("./users-drizzle");
    return mod.listGuardiasPreloadedUsersDrizzle(...args);
  }
  return live.listGuardiasPreloadedUsers(...args);
}

export async function getUserById(...args: Parameters<typeof live.getUserById>): ReturnType<typeof live.getUserById> {
  if (useSupabase()) {
    const mod = await import("./users-drizzle");
    return mod.getUserByIdDrizzle(...args);
  }
  return live.getUserById(...args);
}
