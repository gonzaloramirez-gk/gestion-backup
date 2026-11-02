CREATE TABLE "tracker"."attendance_justifications" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"member_id" text NOT NULL,
	"date" date NOT NULL,
	"kind" text DEFAULT 'absence' NOT NULL,
	"justification_type" text,
	"motive" text NOT NULL,
	"author_user_id" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"voided_at" timestamp with time zone,
	CONSTRAINT "attendance_justifications_kind_check" CHECK (kind IN ('absence', 'late')),
	CONSTRAINT "attendance_justifications_status_check" CHECK (status IN ('active', 'voided'))
);
--> statement-breakpoint
CREATE TABLE "tracker"."manual_load_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"team_owner" text NOT NULL,
	"bu" text NOT NULL,
	"track" text NOT NULL,
	"activity" text NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "manual_load_profiles_person_scope_unique" UNIQUE("person_id","bu","track","activity")
);
--> statement-breakpoint
CREATE TABLE "tracker"."manual_task_loads" (
	"id" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"client_event_id" text NOT NULL,
	"work_date" date NOT NULL,
	"team_owner" text NOT NULL,
	"bu" text NOT NULL,
	"track" text NOT NULL,
	"activity" text NOT NULL,
	"quantity" integer NOT NULL,
	"found" integer,
	"not_found" integer,
	"hard_match" integer,
	"soft_match" integer,
	"no_match" integer,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"sync_status" text DEFAULT 'pending' NOT NULL,
	"sync_started_at" timestamp with time zone,
	"sync_attempts" integer DEFAULT 0 NOT NULL,
	"sheet_row" integer,
	"last_error" text,
	"synced_at" timestamp with time zone,
	CONSTRAINT "manual_task_loads_client_event_id_unique" UNIQUE("client_event_id"),
	CONSTRAINT "manual_task_loads_person_day_scope_unique" UNIQUE("person_id","work_date","bu","track","activity")
);
--> statement-breakpoint
CREATE TABLE "tracker"."reprimands" (
	"id" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"date" date NOT NULL,
	"note" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "tracker"."attempts" (
	"email" text,
	"play_date" date,
	"guesses_json" text,
	"attempts_used" integer,
	"won" integer,
	"score" integer,
	"hint_used" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone,
	CONSTRAINT "attempts_email_play_date_pk" PRIMARY KEY("email","play_date")
);
--> statement-breakpoint
CREATE TABLE "tracker"."daily_words" (
	"play_date" date PRIMARY KEY NOT NULL,
	"word" text NOT NULL,
	"hint" text
);
--> statement-breakpoint
CREATE TABLE "tracker"."events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "tracker"."events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"email" text,
	"play_date" date,
	"type" text,
	"detail_json" text,
	"created_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "tracker"."hints" (
	"email" text,
	"play_date" date,
	"created_at" timestamp with time zone,
	CONSTRAINT "hints_email_play_date_pk" PRIMARY KEY("email","play_date")
);
--> statement-breakpoint
CREATE TABLE "tracker"."league_meta" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text
);
--> statement-breakpoint
CREATE TABLE "tracker"."players" (
	"email" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "tracker"."plays" (
	"email" text,
	"play_date" date,
	"guesses_json" text,
	"updated_at" timestamp with time zone,
	CONSTRAINT "plays_email_play_date_pk" PRIMARY KEY("email","play_date")
);
--> statement-breakpoint
ALTER TABLE "tracker"."initiative_user_time_days" ADD COLUMN "net_seconds" integer;--> statement-breakpoint
ALTER TABLE "tracker"."initiative_user_time_days" ADD COLUMN "net_intervals_json" text;--> statement-breakpoint
ALTER TABLE "tracker"."initiative_user_time_days" ADD COLUMN "effective_union_seconds" integer;--> statement-breakpoint
ALTER TABLE "tracker"."initiative_user_time_days" ADD COLUMN "effective_intervals_json" text;--> statement-breakpoint
ALTER TABLE "tracker"."initiative_user_time_days" ADD COLUMN "net_effective_seconds" integer;--> statement-breakpoint
ALTER TABLE "tracker"."initiative_user_time_days" ADD COLUMN "net_effective_intervals_json" text;--> statement-breakpoint
ALTER TABLE "tracker"."reprimands" ADD CONSTRAINT "reprimands_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "tracker"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_attendance_justifications_lookup" ON "tracker"."attendance_justifications" USING btree ("user_id","member_id","date");--> statement-breakpoint
CREATE INDEX "idx_attendance_justifications_user_date" ON "tracker"."attendance_justifications" USING btree ("user_id","date","status");--> statement-breakpoint
CREATE INDEX "idx_attendance_justifications_member_kind" ON "tracker"."attendance_justifications" USING btree ("member_id","date","kind","status");--> statement-breakpoint
CREATE INDEX "idx_manual_load_profiles_person" ON "tracker"."manual_load_profiles" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "idx_manual_task_loads_sync" ON "tracker"."manual_task_loads" USING btree ("sync_status","updated_at");--> statement-breakpoint
CREATE INDEX "idx_manual_task_loads_day" ON "tracker"."manual_task_loads" USING btree ("work_date");--> statement-breakpoint
CREATE INDEX "idx_reprimands_person_date" ON "tracker"."reprimands" USING btree ("person_id","date");--> statement-breakpoint
CREATE INDEX "idx_reprimands_person_active" ON "tracker"."reprimands" USING btree ("person_id","date") WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX "idx_captcha_tasks_date_completed" ON "tracker"."captcha_tasks" USING btree ("art_date","completed_at");--> statement-breakpoint
CREATE INDEX "employee_login_days_login" ON "tracker"."employee_login_days" USING btree ("login_log_id");--> statement-breakpoint
CREATE INDEX "idx_initiative_deliveries_user_name" ON "tracker"."initiative_deliveries" USING btree ("rpc_username","rpc_full_name");--> statement-breakpoint
CREATE INDEX "idx_initiative_user_time_days_net_pending" ON "tracker"."initiative_user_time_days" USING btree ("source","art_date") WHERE net_seconds IS NULL;--> statement-breakpoint
CREATE INDEX "idx_initiative_user_time_days_effective_pending" ON "tracker"."initiative_user_time_days" USING btree ("source","art_date") WHERE net_effective_seconds IS NULL;