/**
 * tasks switched facade — same public API as ./tasks.
 *
 * Delegates to ./tasks-drizzle when DB_DRIVER=supabase, otherwise to
 * ./tasks (libsql, default). Generated at cutover; keep in lockstep with
 * ./tasks.ts (the behavioral source of truth).
 */
import * as live from "./tasks";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  NewTask,
  UpdateTask,
} from "./tasks";

export async function listTasks(...args: Parameters<typeof live.listTasks>): ReturnType<typeof live.listTasks> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.listTasksDrizzle(...args);
  }
  return live.listTasks(...args);
}

export async function listAllTasksWithSheetUrl(...args: Parameters<typeof live.listAllTasksWithSheetUrl>): ReturnType<typeof live.listAllTasksWithSheetUrl> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.listAllTasksWithSheetUrlDrizzle(...args);
  }
  return live.listAllTasksWithSheetUrl(...args);
}

export async function listArchivedTasksWithSheetUrl(...args: Parameters<typeof live.listArchivedTasksWithSheetUrl>): ReturnType<typeof live.listArchivedTasksWithSheetUrl> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.listArchivedTasksWithSheetUrlDrizzle(...args);
  }
  return live.listArchivedTasksWithSheetUrl(...args);
}

export async function listCompletedTasksInRange(...args: Parameters<typeof live.listCompletedTasksInRange>): ReturnType<typeof live.listCompletedTasksInRange> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.listCompletedTasksInRangeDrizzle(...args);
  }
  return live.listCompletedTasksInRange(...args);
}

export async function getTaskById(...args: Parameters<typeof live.getTaskById>): ReturnType<typeof live.getTaskById> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.getTaskByIdDrizzle(...args);
  }
  return live.getTaskById(...args);
}

export async function insertTask(...args: Parameters<typeof live.insertTask>): ReturnType<typeof live.insertTask> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.insertTaskDrizzle(...args);
  }
  return live.insertTask(...args);
}

export async function updateTaskById(...args: Parameters<typeof live.updateTaskById>): ReturnType<typeof live.updateTaskById> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.updateTaskByIdDrizzle(...args);
  }
  return live.updateTaskById(...args);
}

export async function deleteTaskById(...args: Parameters<typeof live.deleteTaskById>): ReturnType<typeof live.deleteTaskById> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.deleteTaskByIdDrizzle(...args);
  }
  return live.deleteTaskById(...args);
}

export async function markTaskCompleted(...args: Parameters<typeof live.markTaskCompleted>): ReturnType<typeof live.markTaskCompleted> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.markTaskCompletedDrizzle(...args);
  }
  return live.markTaskCompleted(...args);
}

export async function markTaskUncompleted(...args: Parameters<typeof live.markTaskUncompleted>): ReturnType<typeof live.markTaskUncompleted> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.markTaskUncompletedDrizzle(...args);
  }
  return live.markTaskUncompleted(...args);
}

export async function getLastSyncedAt(...args: Parameters<typeof live.getLastSyncedAt>): ReturnType<typeof live.getLastSyncedAt> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.getLastSyncedAtDrizzle(...args);
  }
  return live.getLastSyncedAt(...args);
}

export async function getDataVersion(...args: Parameters<typeof live.getDataVersion>): ReturnType<typeof live.getDataVersion> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.getDataVersionDrizzle(...args);
  }
  return live.getDataVersion(...args);
}

// Merge main→migrations-supabase: sin equivalente Drizzle todavía; cae al
// repo libsql (re-adapt al switch pendiente). Funciona con el driver
// default; NO usar con DB_DRIVER=supabase hasta adaptarla.
export async function getSyncStatus(...args: Parameters<typeof live.getSyncStatus>): ReturnType<typeof live.getSyncStatus> {
  return live.getSyncStatus(...args);
}

export async function setTaskLastSyncedAt(...args: Parameters<typeof live.setTaskLastSyncedAt>): ReturnType<typeof live.setTaskLastSyncedAt> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.setTaskLastSyncedAtDrizzle(...args);
  }
  return live.setTaskLastSyncedAt(...args);
}

export async function setTaskSheetCsvHash(...args: Parameters<typeof live.setTaskSheetCsvHash>): ReturnType<typeof live.setTaskSheetCsvHash> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.setTaskSheetCsvHashDrizzle(...args);
  }
  return live.setTaskSheetCsvHash(...args);
}

export async function setTaskSyncError(...args: Parameters<typeof live.setTaskSyncError>): ReturnType<typeof live.setTaskSyncError> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.setTaskSyncErrorDrizzle(...args);
  }
  return live.setTaskSyncError(...args);
}

export async function setTaskArchived(...args: Parameters<typeof live.setTaskArchived>): ReturnType<typeof live.setTaskArchived> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.setTaskArchivedDrizzle(...args);
  }
  return live.setTaskArchived(...args);
}

export async function updateTaskSheetColumnMap(...args: Parameters<typeof live.updateTaskSheetColumnMap>): ReturnType<typeof live.updateTaskSheetColumnMap> {
  if (useSupabase()) {
    const mod = await import("./tasks-drizzle");
    return mod.updateTaskSheetColumnMapDrizzle(...args);
  }
  return live.updateTaskSheetColumnMap(...args);
}
