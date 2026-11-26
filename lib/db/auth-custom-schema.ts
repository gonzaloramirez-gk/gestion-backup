/**
 * Read-only mirror of the platform's identity table, `auth_custom.profiles`.
 *
 * It deliberately lives OUTSIDE `lib/db/drizzle-schema.ts`: drizzle-kit diffs
 * that file to generate migrations, and declaring a schema/table we do not own
 * would make `generate` emit a CREATE for the other platform's table. This
 * module is imported only by the repos that join the identity.
 *
 * The tracker never writes here (alta/baja/rol are owned by the other
 * platform). Reads fall back to the local columns when a row has no profile
 * yet, so the migration can be applied before/after the backfill.
 */
import { pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const authCustom = pgSchema("auth_custom");

export const profiles = authCustom.table("profiles", {
  id: uuid("id").primaryKey(),
  username: text("username").notNull(),
  fullName: text("full_name"),
  role: text("role").notNull(),
  email: text("email").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }),
  avatarUrl: text("avatar_url"),
  slackId: text("slack_id"),
  deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "string" }),
});
