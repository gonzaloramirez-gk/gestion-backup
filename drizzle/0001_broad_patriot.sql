CREATE TABLE "tracker"."api_feedback_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"record_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "api_feedback_requests_user_key_unique" UNIQUE("user_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "tracker"."api_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"label" text,
	"created_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "api_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "tracker"."captcha_bot_config" (
	"id" text PRIMARY KEY NOT NULL,
	"channel_id" text,
	"enabled" integer DEFAULT 1 NOT NULL,
	"pending_threshold" integer DEFAULT 10 NOT NULL,
	"pending_above" integer DEFAULT 0 NOT NULL,
	"weekday_temporal" text DEFAULT '11:15' NOT NULL,
	"weekday_cierre" text DEFAULT '17:00' NOT NULL,
	"saturday_cut" text DEFAULT '12:00' NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "tracker"."captcha_bot_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"slot" text NOT NULL,
	"template_id" text,
	"text" text NOT NULL,
	"channel_id" text,
	"status" text NOT NULL,
	"error" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracker"."captcha_bot_templates" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"body" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracker"."captcha_email_links" (
	"email" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracker"."captcha_sync_state" (
	"art_date" text PRIMARY KEY NOT NULL,
	"session_cookie_0" text,
	"session_cookie_1" text,
	"updated_by" text,
	"updated_at" timestamp with time zone,
	"last_tick_at" timestamp with time zone,
	"last_status" text,
	"last_fetched" integer DEFAULT 0 NOT NULL,
	"last_inserted" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracker"."captcha_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"phone_id" text,
	"host" text,
	"provider" text,
	"completion_reason" text DEFAULT 'unknown' NOT NULL,
	"completed_by" text DEFAULT '' NOT NULL,
	"created_at" double precision,
	"claimed_at" double precision,
	"completed_at" double precision,
	"art_date" text DEFAULT '' NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"raw_json" text DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracker"."employee_late_warning_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"week_start" date NOT NULL,
	"local_date" date NOT NULL,
	"first_at" timestamp with time zone NOT NULL,
	"person_name" text NOT NULL,
	"email" text,
	"celula" text,
	"weekly_count" integer NOT NULL,
	"message" text NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"channel" text,
	"slack_ts" text,
	"attempted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "employee_late_warning_logs_person_week_unique" UNIQUE("person_id","week_start"),
	CONSTRAINT "employee_late_warning_logs_weekly_count_check" CHECK (weekly_count = 3),
	CONSTRAINT "employee_late_warning_logs_status_check" CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'uncertain'))
);
--> statement-breakpoint
CREATE TABLE "tracker"."employee_login_days" (
	"person_id" text NOT NULL,
	"local_date" date NOT NULL,
	"week_start" date NOT NULL,
	"first_at" timestamp with time zone NOT NULL,
	"login_log_id" text NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	CONSTRAINT "employee_login_days_person_id_local_date_pk" PRIMARY KEY("person_id","local_date"),
	CONSTRAINT "employee_login_days_state_check" CHECK (state IN ('pending', 'counted', 'excluded', 'error'))
);
--> statement-breakpoint
CREATE TABLE "tracker"."employee_warning_meta" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracker"."initiative_delivery_hourly" (
	"art_date" date NOT NULL,
	"schema_id" text NOT NULL,
	"rpc_username" text NOT NULL,
	"hour" integer NOT NULL,
	"seconds" integer NOT NULL,
	CONSTRAINT "initiative_delivery_hourly_art_date_schema_id_rpc_username_hour_pk" PRIMARY KEY("art_date","schema_id","rpc_username","hour")
);
--> statement-breakpoint
CREATE TABLE "tracker"."initiative_user_time_days" (
	"art_date" date NOT NULL,
	"source" text NOT NULL,
	"scope_id" text NOT NULL,
	"user_key" text NOT NULL,
	"union_seconds" integer NOT NULL,
	"intervals_json" text NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "initiative_user_time_days_art_date_source_scope_id_user_key_pk" PRIMARY KEY("art_date","source","scope_id","user_key"),
	CONSTRAINT "initiative_user_time_days_source_check" CHECK (source IN ('sheet', 'supabase'))
);
--> statement-breakpoint
CREATE TABLE "tracker"."task_recompute_queue" (
	"task_id" text NOT NULL,
	"date" date NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	CONSTRAINT "task_recompute_queue_task_id_date_pk" PRIMARY KEY("task_id","date")
);
--> statement-breakpoint
ALTER TABLE "tracker"."weekend_poll_reactions" DROP CONSTRAINT "weekend_poll_reactions_day_choice_check";--> statement-breakpoint
ALTER TABLE "tracker"."initiative_delivery_daily" ADD COLUMN "first_start_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tracker"."initiative_delivery_daily" ADD COLUMN "sum_valid_duration" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tracker"."weekend_poll_reactions" ADD COLUMN "available_days" text;--> statement-breakpoint
ALTER TABLE "tracker"."weekend_polls" ADD COLUMN "extra_date" date;--> statement-breakpoint
ALTER TABLE "tracker"."employee_late_warning_logs" ADD CONSTRAINT "employee_late_warning_logs_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "tracker"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracker"."employee_login_days" ADD CONSTRAINT "employee_login_days_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "tracker"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_api_tokens_token_hash" ON "tracker"."api_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_captcha_bot_messages_slot" ON "tracker"."captcha_bot_messages" USING btree ("slot");--> statement-breakpoint
CREATE INDEX "idx_captcha_bot_templates_kind" ON "tracker"."captcha_bot_templates" USING btree ("kind");--> statement-breakpoint
CREATE INDEX "idx_captcha_tasks_art_date" ON "tracker"."captcha_tasks" USING btree ("art_date");--> statement-breakpoint
CREATE INDEX "idx_captcha_tasks_completed_by" ON "tracker"."captcha_tasks" USING btree ("completed_by");--> statement-breakpoint
CREATE INDEX "idx_captcha_tasks_reason" ON "tracker"."captcha_tasks" USING btree ("completion_reason");--> statement-breakpoint
CREATE INDEX "employee_warning_logs_date" ON "tracker"."employee_late_warning_logs" USING btree ("local_date");--> statement-breakpoint
CREATE INDEX "employee_login_days_week" ON "tracker"."employee_login_days" USING btree ("person_id","week_start","state");--> statement-breakpoint
ALTER TABLE "tracker"."weekend_poll_reactions" ADD CONSTRAINT "weekend_poll_reactions_day_choice_check" CHECK (day_choice IN ('both', 'saturday', 'sunday', 'none', 'conflict', 'friday', 'monday'));