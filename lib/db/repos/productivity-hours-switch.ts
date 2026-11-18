/**
 * productivity-hours switched facade — same public API as
 * ./productivity-hours (the behavioral source of truth).
 *
 * Delegates to ./productivity-hours-drizzle when DB_DRIVER=supabase, otherwise
 * to ./productivity-hours (libsql, default). Every call site (app, actions,
 * services) imports THIS module, never the raw repos: the driver-boundary test
 * fails the build on a direct libsql import.
 */
import * as live from "./productivity-hours"
import { getDbDriver } from "../driver"

function useSupabase(): boolean {
  return getDbDriver() === "supabase"
}

export type {
  AddProductivityMemberInput,
  CloseProductivityIntervalInput,
  OpenProductivityIntervalInput,
  ProductivityClosedReason,
  ProductivityInterval,
  ProductivityMember,
  ProductivitySource,
  RevokeProductivityMemberInput,
} from "./productivity-hours"

export async function listProductivityMembers(
  ...args: Parameters<typeof live.listProductivityMembers>
): ReturnType<typeof live.listProductivityMembers> {
  if (useSupabase()) {
    const mod = await import("./productivity-hours-drizzle")
    return mod.listProductivityMembers(...args)
  }
  return live.listProductivityMembers(...args)
}

export async function isProductivityMember(
  ...args: Parameters<typeof live.isProductivityMember>
): ReturnType<typeof live.isProductivityMember> {
  if (useSupabase()) {
    const mod = await import("./productivity-hours-drizzle")
    return mod.isProductivityMember(...args)
  }
  return live.isProductivityMember(...args)
}

export async function addProductivityMember(
  ...args: Parameters<typeof live.addProductivityMember>
): ReturnType<typeof live.addProductivityMember> {
  if (useSupabase()) {
    const mod = await import("./productivity-hours-drizzle")
    return mod.addProductivityMember(...args)
  }
  return live.addProductivityMember(...args)
}

export async function revokeProductivityMember(
  ...args: Parameters<typeof live.revokeProductivityMember>
): ReturnType<typeof live.revokeProductivityMember> {
  if (useSupabase()) {
    const mod = await import("./productivity-hours-drizzle")
    return mod.revokeProductivityMember(...args)
  }
  return live.revokeProductivityMember(...args)
}

export async function findOpenProductivityInterval(
  ...args: Parameters<typeof live.findOpenProductivityInterval>
): ReturnType<typeof live.findOpenProductivityInterval> {
  if (useSupabase()) {
    const mod = await import("./productivity-hours-drizzle")
    return mod.findOpenProductivityInterval(...args)
  }
  return live.findOpenProductivityInterval(...args)
}

export async function listOpenProductivityIntervals(
  ...args: Parameters<typeof live.listOpenProductivityIntervals>
): ReturnType<typeof live.listOpenProductivityIntervals> {
  if (useSupabase()) {
    const mod = await import("./productivity-hours-drizzle")
    return mod.listOpenProductivityIntervals(...args)
  }
  return live.listOpenProductivityIntervals(...args)
}

export async function listProductivityIntervalsByDateRange(
  ...args: Parameters<typeof live.listProductivityIntervalsByDateRange>
): ReturnType<typeof live.listProductivityIntervalsByDateRange> {
  if (useSupabase()) {
    const mod = await import("./productivity-hours-drizzle")
    return mod.listProductivityIntervalsByDateRange(...args)
  }
  return live.listProductivityIntervalsByDateRange(...args)
}

export async function openProductivityInterval(
  ...args: Parameters<typeof live.openProductivityInterval>
): ReturnType<typeof live.openProductivityInterval> {
  if (useSupabase()) {
    const mod = await import("./productivity-hours-drizzle")
    return mod.openProductivityInterval(...args)
  }
  return live.openProductivityInterval(...args)
}

export async function closeProductivityInterval(
  ...args: Parameters<typeof live.closeProductivityInterval>
): ReturnType<typeof live.closeProductivityInterval> {
  if (useSupabase()) {
    const mod = await import("./productivity-hours-drizzle")
    return mod.closeProductivityInterval(...args)
  }
  return live.closeProductivityInterval(...args)
}

export async function closeStaleProductivityIntervals(
  ...args: Parameters<typeof live.closeStaleProductivityIntervals>
): ReturnType<typeof live.closeStaleProductivityIntervals> {
  if (useSupabase()) {
    const mod = await import("./productivity-hours-drizzle")
    return mod.closeStaleProductivityIntervals(...args)
  }
  return live.closeStaleProductivityIntervals(...args)
}
