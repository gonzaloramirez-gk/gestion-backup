/**
 * Domain barrel — re-exports every pure type of the tracker.
 *
 * `lib/domain/*` has zero dependencies by design (REQ-CC-001):
 * importing types from here is always safe, server or client.
 */

export * from "./member"
export * from "./person"
export * from "./task"
export * from "./tracking"
export * from "./attendance"
export * from "./timeoff"
export * from "./reprimands"
export * from "./date"
export * from "./user"
export * from "./board"
export * from "./goal"
export * from "./sheet"
export * from "./notification"
export * from "./holidays"
export * from "./vacations"
export * from "./seguimiento"
export * from "./ip-intel"
