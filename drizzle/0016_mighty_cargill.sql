CREATE TABLE "Gestion_supervisores"."productivity_hours" (
	"id" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"started_date" date NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"closed_reason" text,
	"source" text DEFAULT 'self' NOT NULL,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"voided_at" timestamp with time zone,
	CONSTRAINT "productivity_hours_closed_check" CHECK (ended_at IS NULL OR ended_at > started_at),
	CONSTRAINT "productivity_hours_reason_check" CHECK (closed_reason IS NULL OR closed_reason IN ('user', 'auto_day_end', 'revoked', 'auto_stale')),
	CONSTRAINT "productivity_hours_source_check" CHECK (source IN ('self', 'supervisor', 'pm'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."productivity_hours_members" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"person_id" text,
	"added_by_user_id" text NOT NULL,
	"added_at" timestamp with time zone NOT NULL,
	"revoked_by_user_id" text,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_productivity_hours_open_person" ON "Gestion_supervisores"."productivity_hours" USING btree ("person_id") WHERE ended_at IS NULL AND voided_at IS NULL;--> statement-breakpoint
CREATE INDEX "idx_productivity_hours_person_date" ON "Gestion_supervisores"."productivity_hours" USING btree ("person_id","started_date");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_productivity_hours_members_active_email" ON "Gestion_supervisores"."productivity_hours_members" USING btree (lower("email")) WHERE "Gestion_supervisores"."productivity_hours_members"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_productivity_hours_members_person" ON "Gestion_supervisores"."productivity_hours_members" USING btree ("person_id");