/**
 * meetings switched facade — same public API as ./meetings.
 *
 * Delegates to ./meetings-drizzle when DB_DRIVER=supabase, otherwise to
 * ./meetings (libsql, default). Generated at cutover; keep in lockstep with
 * ./meetings.ts (the behavioral source of truth).
 */
import * as live from "./meetings";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  Meeting,
  MeetingInput,
} from "./meetings";

export async function replaceMeetingsForDay(...args: Parameters<typeof live.replaceMeetingsForDay>): ReturnType<typeof live.replaceMeetingsForDay> {
  if (useSupabase()) {
    const mod = await import("./meetings-drizzle");
    return mod.replaceMeetingsForDayDrizzle(...args);
  }
  return live.replaceMeetingsForDay(...args);
}

export async function listMeetingsByPersonAndDay(...args: Parameters<typeof live.listMeetingsByPersonAndDay>): ReturnType<typeof live.listMeetingsByPersonAndDay> {
  if (useSupabase()) {
    const mod = await import("./meetings-drizzle");
    return mod.listMeetingsByPersonAndDayDrizzle(...args);
  }
  return live.listMeetingsByPersonAndDay(...args);
}

export async function listMeetingsByPersonsAndDates(...args: Parameters<typeof live.listMeetingsByPersonsAndDates>): ReturnType<typeof live.listMeetingsByPersonsAndDates> {
  if (useSupabase()) {
    const mod = await import("./meetings-drizzle");
    return mod.listMeetingsByPersonsAndDatesDrizzle(...args);
  }
  return live.listMeetingsByPersonsAndDates(...args);
}

export async function listMeetingsInWindow(...args: Parameters<typeof live.listMeetingsInWindow>): ReturnType<typeof live.listMeetingsInWindow> {
  if (useSupabase()) {
    const mod = await import("./meetings-drizzle");
    return mod.listMeetingsInWindowDrizzle(...args);
  }
  return live.listMeetingsInWindow(...args);
}

export async function listMeetingsByPersonsInRange(...args: Parameters<typeof live.listMeetingsByPersonsInRange>): ReturnType<typeof live.listMeetingsByPersonsInRange> {
  if (useSupabase()) {
    const mod = await import("./meetings-drizzle");
    return mod.listMeetingsByPersonsInRangeDrizzle(...args);
  }
  return live.listMeetingsByPersonsInRange(...args);
}

export async function listPersonsWithCalendar(...args: Parameters<typeof live.listPersonsWithCalendar>): ReturnType<typeof live.listPersonsWithCalendar> {
  if (useSupabase()) {
    const mod = await import("./meetings-drizzle");
    return mod.listPersonsWithCalendarDrizzle(...args);
  }
  return live.listPersonsWithCalendar(...args);
}

export async function personHasCalendar(...args: Parameters<typeof live.personHasCalendar>): ReturnType<typeof live.personHasCalendar> {
  if (useSupabase()) {
    const mod = await import("./meetings-drizzle");
    return mod.personHasCalendarDrizzle(...args);
  }
  return live.personHasCalendar(...args);
}
