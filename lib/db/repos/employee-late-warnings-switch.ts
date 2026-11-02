/**
 * employee-late-warnings switched facade — same public API as ./employee-late-warnings.
 *
 * Delegates to ./employee-late-warnings-drizzle when DB_DRIVER=supabase,
 * otherwise to ./employee-late-warnings (libsql, default). Generated at
 * cutover; keep in lockstep with ./employee-late-warnings.ts (the behavioral
 * source of truth).
 *
 * NOT published here (and why): `employeeWriteTransaction`,
 * `closeEmployeeTransaction` and `captureEmployeeArrival` are transaction
 * primitives typed against the libsql `Transaction` handle. They cannot cross a
 * driver facade without a second transaction type, and their only consumer is
 * the raw `./login-logs` engine module (which owns its own libsql path). Every
 * query-level DB function is published below.
 */
import * as live from "./employee-late-warnings";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  EmployeeArrival,
  EmployeeWarning,
  WarningDelivery,
} from "./employee-late-warnings";

export async function getEmployeeArrival(...args: Parameters<typeof live.getEmployeeArrival>): ReturnType<typeof live.getEmployeeArrival> {
  if (useSupabase()) {
    const mod = await import("./employee-late-warnings-drizzle");
    return mod.getEmployeeArrivalDrizzle(...args);
  }
  return live.getEmployeeArrival(...args);
}

export async function employeeWarningDays(...args: Parameters<typeof live.employeeWarningDays>): ReturnType<typeof live.employeeWarningDays> {
  if (useSupabase()) {
    const mod = await import("./employee-late-warnings-drizzle");
    return mod.employeeWarningDaysDrizzle(...args);
  }
  return live.employeeWarningDays(...args);
}

export async function blockEmployeeWarning(...args: Parameters<typeof live.blockEmployeeWarning>): ReturnType<typeof live.blockEmployeeWarning> {
  if (useSupabase()) {
    const mod = await import("./employee-late-warnings-drizzle");
    return mod.blockEmployeeWarningDrizzle(...args);
  }
  return live.blockEmployeeWarning(...args);
}

export async function finalizeEmployeeArrival(...args: Parameters<typeof live.finalizeEmployeeArrival>): ReturnType<typeof live.finalizeEmployeeArrival> {
  if (useSupabase()) {
    const mod = await import("./employee-late-warnings-drizzle");
    return mod.finalizeEmployeeArrivalDrizzle(...args);
  }
  return live.finalizeEmployeeArrival(...args);
}

export async function claimEmployeeWarning(...args: Parameters<typeof live.claimEmployeeWarning>): ReturnType<typeof live.claimEmployeeWarning> {
  if (useSupabase()) {
    const mod = await import("./employee-late-warnings-drizzle");
    return mod.claimEmployeeWarningDrizzle(...args);
  }
  return live.claimEmployeeWarning(...args);
}

export async function finishEmployeeWarning(...args: Parameters<typeof live.finishEmployeeWarning>): ReturnType<typeof live.finishEmployeeWarning> {
  if (useSupabase()) {
    const mod = await import("./employee-late-warnings-drizzle");
    return mod.finishEmployeeWarningDrizzle(...args);
  }
  return live.finishEmployeeWarning(...args);
}

export async function listEmployeeWarnings(...args: Parameters<typeof live.listEmployeeWarnings>): ReturnType<typeof live.listEmployeeWarnings> {
  if (useSupabase()) {
    const mod = await import("./employee-late-warnings-drizzle");
    return mod.listEmployeeWarningsDrizzle(...args);
  }
  return live.listEmployeeWarnings(...args);
}

export async function excludeEmployeeLateDayForJustification(...args: Parameters<typeof live.excludeEmployeeLateDayForJustification>): ReturnType<typeof live.excludeEmployeeLateDayForJustification> {
  if (useSupabase()) {
    const mod = await import("./employee-late-warnings-drizzle");
    return mod.excludeEmployeeLateDayForJustificationDrizzle(...args);
  }
  return live.excludeEmployeeLateDayForJustification(...args);
}

export async function restoreEmployeeLateDayForJustification(...args: Parameters<typeof live.restoreEmployeeLateDayForJustification>): ReturnType<typeof live.restoreEmployeeLateDayForJustification> {
  if (useSupabase()) {
    const mod = await import("./employee-late-warnings-drizzle");
    return mod.restoreEmployeeLateDayForJustificationDrizzle(...args);
  }
  return live.restoreEmployeeLateDayForJustification(...args);
}
