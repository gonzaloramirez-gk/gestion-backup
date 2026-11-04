-- drizzle-kit creates the ledger's schema (`migrations.schema` in
-- drizzle.config.ts) BEFORE applying the migrations, so a bare CREATE SCHEMA
-- aborts with 42P06 on a fresh database. IF NOT EXISTS keeps this file
-- self-contained for a plain `psql -f` apply at the same time.
CREATE SCHEMA IF NOT EXISTS "Gestion_supervisores";
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."attendance" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text DEFAULT 'user-admin' NOT NULL,
	"member_id" text NOT NULL,
	"date" date NOT NULL,
	"marked_at" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attendance_member_date_unique" UNIQUE("member_id","date")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."boards" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"scene_json" text DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."check_ins" (
	"id" text PRIMARY KEY NOT NULL,
	"member_id" text NOT NULL,
	"checkin_date" date NOT NULL,
	"semaphore" text,
	"note" text,
	"created_at" timestamp with time zone NOT NULL,
	"user_id" text,
	CONSTRAINT "check_ins_semaphore_check" CHECK (semaphore IN ('green', 'yellow', 'red'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."daily_guardia_fun_facts" (
	"id" text PRIMARY KEY NOT NULL,
	"fact_text" text NOT NULL,
	"fact_hash" text NOT NULL,
	"lang" text DEFAULT 'es' NOT NULL,
	"source" text,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"use_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "daily_guardia_fun_facts_fact_hash_unique" UNIQUE("fact_hash")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."daily_guardia_posts" (
	"calendar_date" date PRIMARY KEY NOT NULL,
	"business_day_index" integer NOT NULL,
	"supers_group_key" text NOT NULL,
	"supers_label" text NOT NULL,
	"ignaweb_group_key" text NOT NULL,
	"ignaweb_label" text NOT NULL,
	"fun_fact_id" text,
	"slack_channel_id" text NOT NULL,
	"slack_ts" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"rendered_text" text,
	"requested_by" text DEFAULT 'worker' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"posted_at" timestamp with time zone,
	"fun_fact_attempted" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "daily_guardia_posts_status_check" CHECK (status IN ('pending', 'posted', 'skipped', 'error'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"member_id" text NOT NULL,
	"rating" integer NOT NULL,
	"content" text NOT NULL,
	"category" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_sequence" integer,
	"user_id" text,
	CONSTRAINT "feedback_rating_check" CHECK (rating >= 1 AND rating <= 5),
	CONSTRAINT "feedback_category_check" CHECK (category IN ('praise', 'coaching', 'concern'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."gap_excess_buckets" (
	"id" text PRIMARY KEY NOT NULL,
	"scope_key" text NOT NULL,
	"task_id" text NOT NULL,
	"bucket_date" date NOT NULL,
	"period" text NOT NULL,
	"excess_seconds" integer NOT NULL,
	"cap_seconds" integer DEFAULT 3600 NOT NULL,
	"computed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."gap_justifications" (
	"id" text PRIMARY KEY NOT NULL,
	"task_id" text NOT NULL,
	"member_id" text NOT NULL,
	"person_id" text,
	"gap_date" date NOT NULL,
	"window_from" text NOT NULL,
	"window_to" text NOT NULL,
	"minutes" integer NOT NULL,
	"motive" text NOT NULL,
	"link" text,
	"author_user_id" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"voided_at" timestamp with time zone,
	"anchor_kind" text DEFAULT 'window' NOT NULL,
	"excess_date" date,
	"excess_period" text,
	CONSTRAINT "gap_justifications_status_check" CHECK (status IN ('active', 'voided'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."holiday_removals" (
	"date" date PRIMARY KEY NOT NULL,
	"removed_at" date NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."holidays" (
	"date" date PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"type" text DEFAULT 'feriado' NOT NULL,
	"source" text DEFAULT 'api' NOT NULL,
	CONSTRAINT "holidays_source_check" CHECK (source IN ('api', 'override', 'fallback', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."holidays_cache_meta" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."ingest_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"planilla" text NOT NULL,
	"payload" text DEFAULT '{}' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"result" text,
	CONSTRAINT "ingest_jobs_status_check" CHECK (status IN ('pending', 'running', 'done', 'error'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."initiative_daily_gap_stats" (
	"art_date" date NOT NULL,
	"schema_id" text NOT NULL,
	"rpc_username" text NOT NULL,
	"bache_seconds" integer NOT NULL,
	"bache_count" integer NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "initiative_daily_gap_stats_art_date_schema_id_rpc_username_pk" PRIMARY KEY("art_date","schema_id","rpc_username")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."initiative_deliveries" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "Gestion_supervisores"."initiative_deliveries_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"event_id" integer NOT NULL,
	"schema_id" text NOT NULL,
	"task_id" text NOT NULL,
	"rpc_user_id" text,
	"rpc_username" text NOT NULL,
	"rpc_full_name" text,
	"task_type" text,
	"submitted_at" timestamp with time zone NOT NULL,
	"art_date" date NOT NULL,
	"duration_seconds" double precision NOT NULL,
	"attempt_number" integer DEFAULT 1 NOT NULL,
	"team_owner" text,
	"bu" text,
	"track" text,
	"activity" text,
	CONSTRAINT "initiative_deliveries_schema_id_event_id_pk" PRIMARY KEY("schema_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."initiative_delivery_daily" (
	"art_date" date NOT NULL,
	"schema_id" text NOT NULL,
	"rpc_username" text NOT NULL,
	"done_count" integer NOT NULL,
	"retry_count" integer NOT NULL,
	"sum_duration" double precision NOT NULL,
	"rpc_full_name" text,
	"last_submitted_at" timestamp with time zone,
	CONSTRAINT "initiative_delivery_daily_art_date_schema_id_rpc_username_pk" PRIMARY KEY("art_date","schema_id","rpc_username")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."initiative_delivery_daily_meta" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."initiative_delivery_projection" (
	"art_date" date NOT NULL,
	"schema_id" text NOT NULL,
	"rpc_username" text NOT NULL,
	"chunk_index" integer NOT NULL,
	"event_count" integer NOT NULL,
	"events_json" text NOT NULL,
	CONSTRAINT "initiative_delivery_projection_art_date_schema_id_rpc_username_chunk_index_pk" PRIMARY KEY("art_date","schema_id","rpc_username","chunk_index")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."initiative_delivery_projection_dirty" (
	"schema_id" text NOT NULL,
	"art_date" date NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"dirty" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "initiative_delivery_projection_dirty_schema_id_art_date_pk" PRIMARY KEY("schema_id","art_date")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."initiative_user_metrics" (
	"initiative_id" text NOT NULL,
	"user_key" text NOT NULL,
	"source" text NOT NULL,
	"tasks_done" integer NOT NULL,
	"sum_task_seconds" integer NOT NULL,
	"avg_task_seconds" double precision NOT NULL,
	"bache_seconds" integer NOT NULL,
	"bache_days" integer NOT NULL,
	"avg_bache_seconds" double precision NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "initiative_user_metrics_initiative_id_user_key_pk" PRIMARY KEY("initiative_id","user_key")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."initiatives" (
	"schema_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"team_owner" text,
	"bu" text,
	"track" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"max_gap_tolerance_seconds" integer DEFAULT 120 NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."login_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"person_id" text,
	"email" text NOT NULL,
	"logged_in_at" timestamp with time zone NOT NULL,
	"ip" text,
	"location" text,
	"user_agent" text,
	"matched" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."members" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text DEFAULT 'user-admin' NOT NULL,
	"name" text NOT NULL,
	"role" text DEFAULT '' NOT NULL,
	"display_color" text DEFAULT '#0a84ff' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"joined_at" timestamp with time zone NOT NULL,
	"notes" text,
	"checkin_freq_days" integer DEFAULT 30 NOT NULL,
	"last_checkin_at" timestamp with time zone,
	"next_checkin_at" timestamp with time zone NOT NULL,
	"person_id" text,
	CONSTRAINT "members_status_check" CHECK (status IN ('active', 'recess')),
	CONSTRAINT "members_checkin_freq_check" CHECK (checkin_freq_days > 0)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."notification_prefs" (
	"user_id" text PRIMARY KEY NOT NULL,
	"prefs_json" text DEFAULT '{}' NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"recipient_user_id" text,
	"recipient_role" text,
	"type" text NOT NULL,
	"severity" text NOT NULL,
	"metadata" text DEFAULT '{}' NOT NULL,
	"unique_key" text NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "notifications_unique_key_unique" UNIQUE("unique_key"),
	CONSTRAINT "notifications_role_check" CHECK (recipient_role IN ('supervisor', 'pm')),
	CONSTRAINT "notifications_severity_check" CHECK (severity IN ('info', 'warning', 'critical')),
	CONSTRAINT "notifications_recipient_check" CHECK ((recipient_user_id IS NULL) <> (recipient_role IS NULL))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."people" (
	"id" text PRIMARY KEY NOT NULL,
	"canonical_name" text NOT NULL,
	"display_name" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"google_sub" text,
	"google_email" text,
	"email_verified" integer,
	"given_name" text,
	"family_name" text,
	"picture" text,
	"hd" text,
	"locale" text,
	"google_refresh_token" text,
	"google_calendar_linked_at" timestamp with time zone,
	CONSTRAINT "people_canonical_name_unique" UNIQUE("canonical_name")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."peopleforce_leaves" (
	"id" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"member_id" text NOT NULL,
	"leave_type" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"half_day" text,
	"official" integer DEFAULT 1 NOT NULL,
	"employee_email" text NOT NULL,
	"employee_name" text,
	"comment" text,
	"approvals_json" text DEFAULT '[]' NOT NULL,
	"attachments_json" text DEFAULT '[]' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "peopleforce_leaves_half_day_check" CHECK (half_day IN ('morning', 'afternoon') OR half_day IS NULL),
	CONSTRAINT "peopleforce_leaves_official_check" CHECK (official IN (0, 1)),
	CONSTRAINT "peopleforce_leaves_range_check" CHECK (ends_on >= starts_on)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."peopleforce_sync_meta" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."peopleforce_unmatched" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_name" text NOT NULL,
	"email" text NOT NULL,
	"leave_type" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."person_meetings" (
	"id" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"google_event_id" text NOT NULL,
	"title" text,
	"start" timestamp with time zone NOT NULL,
	"end" timestamp with time zone NOT NULL,
	"date_art" date NOT NULL,
	"status" text DEFAULT 'confirmed' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "person_meetings_person_event_unique" UNIQUE("person_id","google_event_id")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."rpc_person_links" (
	"rpc_username" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."schema_migrations" (
	"version" text PRIMARY KEY NOT NULL,
	"applied_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."seed_runs" (
	"name" text PRIMARY KEY NOT NULL,
	"applied_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."seguimiento_prefs" (
	"user_id" text PRIMARY KEY NOT NULL,
	"schemas_json" text DEFAULT '[]' NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."slack_assign_greeted" (
	"person_id" text NOT NULL,
	"date" date NOT NULL,
	"followups" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "slack_assign_greeted_person_id_date_pk" PRIMARY KEY("person_id","date")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."slack_person_links" (
	"slack_user_id" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."snippets" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"content" text NOT NULL,
	"usage_count" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_sequence" integer,
	"last_used_sequence" integer,
	"user_id" text
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_assignments" (
	"id" text PRIMARY KEY NOT NULL,
	"task_id" text NOT NULL,
	"person_id" text NOT NULL,
	"assign_date" date NOT NULL,
	"assigned_by" text NOT NULL,
	"link_snapshot" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "task_assignments_task_person_date_unique" UNIQUE("task_id","person_id","assign_date")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_bank" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"link" text NOT NULL,
	"description" text,
	"scope" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "task_bank_scope_check" CHECK (scope IN ('shared', 'private'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_daily_stats" (
	"task_id" text NOT NULL,
	"member_id" text NOT NULL,
	"date" date NOT NULL,
	"result" text NOT NULL,
	"count" integer NOT NULL,
	"avg_elapsed_seconds" integer,
	"min_elapsed_seconds" integer,
	"max_elapsed_seconds" integer,
	"rows_with_elapsed" integer DEFAULT 0,
	"total_gap_seconds" integer DEFAULT 0,
	"max_gap_seconds" integer DEFAULT 0,
	"gap_count" integer DEFAULT 0,
	"coverage_start" text,
	"coverage_end" text,
	"gap_windows_json" text,
	CONSTRAINT "task_daily_stats_task_id_member_id_date_result_pk" PRIMARY KEY("task_id","member_id","date","result")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_day_first_rows" (
	"task_id" text NOT NULL,
	"member_id" text NOT NULL,
	"date" date NOT NULL,
	"timestamp_start" text NOT NULL,
	"timestamp_end" text NOT NULL,
	"elapsed_seconds" integer,
	"result" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "task_day_first_rows_task_id_member_id_date_pk" PRIMARY KEY("task_id","member_id","date")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_goals" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"task_id" text NOT NULL,
	"name" text NOT NULL,
	"target" integer NOT NULL,
	"type" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"member_ids" text DEFAULT '[]',
	"start_date" date,
	"end_date" date,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "task_goals_target_check" CHECK (target > 0),
	CONSTRAINT "task_goals_type_check" CHECK (type IN ('daily', 'weekly', 'monthly')),
	CONSTRAINT "task_goals_status_check" CHECK (status IN ('active', 'archived'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_group_members" (
	"id" text PRIMARY KEY NOT NULL,
	"group_id" text NOT NULL,
	"person_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "task_group_members_group_person_unique" UNIQUE("group_id","person_id")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_groups" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "task_groups_owner_name_unique" UNIQUE("owner_user_id","name")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_hourly_starts" (
	"task_id" text NOT NULL,
	"member_id" text NOT NULL,
	"date" date NOT NULL,
	"hour" integer NOT NULL,
	"starts" integer NOT NULL,
	CONSTRAINT "task_hourly_starts_task_id_member_id_date_hour_pk" PRIMARY KEY("task_id","member_id","date","hour")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_open_events" (
	"id" text PRIMARY KEY NOT NULL,
	"assignment_id" text NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"ip" text,
	"user_agent" text
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_progress" (
	"id" text PRIMARY KEY NOT NULL,
	"task_id" text NOT NULL,
	"value" integer NOT NULL,
	"progress_date" date NOT NULL,
	"note" text,
	"created_at" timestamp with time zone,
	"created_sequence" integer,
	"user_id" text,
	CONSTRAINT "task_progress_value_check" CHECK (value >= 0 AND value <= 100)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_sheet_derived" (
	"task_id" text PRIMARY KEY NOT NULL,
	"payload" text NOT NULL,
	"gap_threshold_seconds" integer NOT NULL,
	"computed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_sheet_members" (
	"task_id" text NOT NULL,
	"member_id" text NOT NULL,
	"sheet_user" text NOT NULL,
	CONSTRAINT "task_sheet_members_task_id_member_id_pk" PRIMARY KEY("task_id","member_id")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."task_sheet_rows" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "Gestion_supervisores"."task_sheet_rows_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"task_id" text NOT NULL,
	"member_id" text NOT NULL,
	"date" date NOT NULL,
	"result" text NOT NULL,
	"timestamp_start" text,
	"timestamp_end" text,
	"elapsed_seconds" integer,
	"sort_order" integer NOT NULL,
	"detail_json" text,
	"offering_att_valor_decision" text,
	"rival_att_valor_decision" text,
	"product_id" text
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"created_by" text DEFAULT 'user-admin' NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"priority" text DEFAULT 'medium' NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"due_date" date,
	"completed_at" timestamp with time zone,
	"sheet_url" text,
	"last_synced_at" timestamp with time zone,
	"last_sync_error" text,
	"gap_threshold_seconds" integer DEFAULT 120 NOT NULL,
	"archived_at" timestamp with time zone,
	"sheet_column_map" text,
	"sheet_csv_hash" text,
	"created_at" timestamp with time zone NOT NULL,
	"max_gap_tolerance_seconds" integer DEFAULT 120 NOT NULL,
	"sheet_content_version" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "tasks_priority_check" CHECK (priority IN ('low', 'medium', 'high')),
	CONSTRAINT "tasks_status_check" CHECK (status IN ('queued', 'in-progress', 'done'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."time_off" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text DEFAULT 'user-admin' NOT NULL,
	"member_id" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"type" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"note" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "time_off_type_check" CHECK (type IN ('vacation', 'license', 'sickness', 'holiday', 'sanction')),
	CONSTRAINT "time_off_status_check" CHECK (status IN ('pending', 'approved', 'rejected')),
	CONSTRAINT "time_off_range_check" CHECK (end_date >= start_date)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."tracking_evaluations" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text DEFAULT 'user-admin' NOT NULL,
	"record_id" text NOT NULL,
	"area_id" text NOT NULL,
	"score" integer NOT NULL,
	"max_score" integer DEFAULT 5 NOT NULL,
	"weight" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tracking_evaluations_record_area_unique" UNIQUE("record_id","area_id"),
	CONSTRAINT "tracking_evaluations_area_check" CHECK (area_id IN ('compliance', 'quality', 'communication', 'proactivity', 'teamwork', 'attitude')),
	CONSTRAINT "tracking_evaluations_score_check" CHECK (score >= 1 AND score <= 5),
	CONSTRAINT "tracking_evaluations_max_score_check" CHECK (max_score >= 1),
	CONSTRAINT "tracking_evaluations_weight_check" CHECK (weight >= 1)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."tracking_records" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text DEFAULT 'user-admin' NOT NULL,
	"member_id" text NOT NULL,
	"rating" integer,
	"content_html" text NOT NULL,
	"record_date" date NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_sequence" integer NOT NULL,
	"updated_at" timestamp with time zone,
	CONSTRAINT "tracking_records_rating_check" CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."tracking_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text DEFAULT 'user-admin' NOT NULL,
	"record_id" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"progress" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tracking_tasks_progress_check" CHECK (progress >= 0 AND progress <= 100)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."users" (
	"id" text PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" text DEFAULT 'supervisor' NOT NULL,
	"celula" text,
	"slack_email" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "users_username_unique" UNIQUE("username")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."vacation_blocks" (
	"request_id" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"excl_end" date,
	CONSTRAINT "vacation_blocks_request_id_start_date_pk" PRIMARY KEY("request_id","start_date"),
	CONSTRAINT "vacation_blocks_range_check" CHECK (end_date >= start_date)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."vacation_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"member_id" text NOT NULL,
	"celula" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"blocks" integer NOT NULL,
	"status_supervisor" text DEFAULT 'pending' NOT NULL,
	"status_pm" text DEFAULT 'pending' NOT NULL,
	"rejection_reason" text,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "vacation_requests_blocks_check" CHECK (blocks BETWEEN 1 AND 3),
	CONSTRAINT "vacation_requests_status_supervisor_check" CHECK (status_supervisor IN ('pending', 'approved', 'rejected')),
	CONSTRAINT "vacation_requests_status_pm_check" CHECK (status_pm IN ('pending', 'approved', 'rejected')),
	CONSTRAINT "vacation_requests_range_check" CHECK (end_date >= start_date)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."vacation_supervisor_blocks" (
	"request_id" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"excl_end" date,
	CONSTRAINT "vacation_supervisor_blocks_request_id_start_date_pk" PRIMARY KEY("request_id","start_date"),
	CONSTRAINT "vacation_supervisor_blocks_range_check" CHECK (end_date >= start_date)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."vacation_supervisor_config" (
	"user_id" text PRIMARY KEY NOT NULL,
	"max_blocks" integer DEFAULT 2 NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "vacation_supervisor_config_max_blocks_check" CHECK (max_blocks BETWEEN 2 AND 3)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."vacation_supervisor_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"celula" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "vacation_supervisor_requests_status_check" CHECK (status IN ('pending', 'approved', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."vacation_user_config" (
	"member_id" text PRIMARY KEY NOT NULL,
	"seniority_years" integer DEFAULT 0 NOT NULL,
	"max_blocks" integer DEFAULT 2 NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "vacation_user_config_max_blocks_check" CHECK (max_blocks BETWEEN 2 AND 3)
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."weekend_assignments" (
	"id" text PRIMARY KEY NOT NULL,
	"date" date NOT NULL,
	"person_id" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone NOT NULL,
	"is_on_duty" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "weekend_assignments_date_person_unique" UNIQUE("date","person_id")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."weekend_board_state" (
	"id" text PRIMARY KEY NOT NULL,
	"payload" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"weekend_key" text,
	"cleaned_weekend_key" text
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."weekend_channels" (
	"celula" text PRIMARY KEY NOT NULL,
	"channel_id" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."weekend_drafts" (
	"weekend_key" text PRIMARY KEY NOT NULL,
	"saturday_date" date NOT NULL,
	"sunday_date" date NOT NULL,
	"payload" text NOT NULL,
	"updated_by" text,
	"updated_by_name" text,
	"updated_at" timestamp with time zone NOT NULL,
	"version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."weekend_manual_candidates" (
	"id" text PRIMARY KEY NOT NULL,
	"celula" text NOT NULL,
	"person_id" text NOT NULL,
	"day_choice" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "weekend_manual_candidates_celula_person_unique" UNIQUE("celula","person_id"),
	CONSTRAINT "weekend_manual_candidates_day_choice_check" CHECK (day_choice IN ('both', 'saturday', 'sunday', 'none'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."weekend_poll_reactions" (
	"id" text PRIMARY KEY NOT NULL,
	"poll_id" text NOT NULL,
	"slack_user_id" text NOT NULL,
	"person_id" text,
	"day_choice" text NOT NULL,
	"conflict" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "weekend_poll_reactions_poll_user_unique" UNIQUE("poll_id","slack_user_id"),
	CONSTRAINT "weekend_poll_reactions_day_choice_check" CHECK (day_choice IN ('both', 'saturday', 'sunday', 'none', 'conflict'))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."weekend_polls" (
	"id" text PRIMARY KEY NOT NULL,
	"channel_id" text NOT NULL,
	"message_ts" text NOT NULL,
	"saturday_date" date,
	"sunday_date" date,
	"raw_text" text NOT NULL,
	"scanned_at" timestamp with time zone NOT NULL,
	CONSTRAINT "weekend_polls_channel_ts_unique" UNIQUE("channel_id","message_ts")
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."weekend_quotas" (
	"date" date PRIMARY KEY NOT NULL,
	"slots" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."weekend_sync_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"payload" text DEFAULT '{}' NOT NULL,
	"requested_by" text,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"result" text,
	CONSTRAINT "weekend_sync_requests_kind_check" CHECK (kind IN ('scan', 'post')),
	CONSTRAINT "weekend_sync_requests_status_check" CHECK (status IN ('pending', 'running', 'done', 'error'))
);
--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."attendance" ADD CONSTRAINT "attendance_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "Gestion_supervisores"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."check_ins" ADD CONSTRAINT "check_ins_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "Gestion_supervisores"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."feedback" ADD CONSTRAINT "feedback_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "Gestion_supervisores"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."initiative_deliveries" ADD CONSTRAINT "initiative_deliveries_schema_id_initiatives_schema_id_fk" FOREIGN KEY ("schema_id") REFERENCES "Gestion_supervisores"."initiatives"("schema_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD CONSTRAINT "login_logs_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."members" ADD CONSTRAINT "members_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."notification_prefs" ADD CONSTRAINT "notification_prefs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "Gestion_supervisores"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."notifications" ADD CONSTRAINT "notifications_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "Gestion_supervisores"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."peopleforce_leaves" ADD CONSTRAINT "peopleforce_leaves_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."person_meetings" ADD CONSTRAINT "person_meetings_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."rpc_person_links" ADD CONSTRAINT "rpc_person_links_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."seguimiento_prefs" ADD CONSTRAINT "seguimiento_prefs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "Gestion_supervisores"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."slack_assign_greeted" ADD CONSTRAINT "slack_assign_greeted_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."slack_person_links" ADD CONSTRAINT "slack_person_links_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."task_assignments" ADD CONSTRAINT "task_assignments_task_id_task_bank_id_fk" FOREIGN KEY ("task_id") REFERENCES "Gestion_supervisores"."task_bank"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."task_assignments" ADD CONSTRAINT "task_assignments_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."task_assignments" ADD CONSTRAINT "task_assignments_assigned_by_users_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "Gestion_supervisores"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."task_bank" ADD CONSTRAINT "task_bank_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "Gestion_supervisores"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."task_group_members" ADD CONSTRAINT "task_group_members_group_id_task_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "Gestion_supervisores"."task_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."task_group_members" ADD CONSTRAINT "task_group_members_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."task_groups" ADD CONSTRAINT "task_groups_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "Gestion_supervisores"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."task_open_events" ADD CONSTRAINT "task_open_events_assignment_id_task_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "Gestion_supervisores"."task_assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."task_progress" ADD CONSTRAINT "task_progress_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "Gestion_supervisores"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."time_off" ADD CONSTRAINT "time_off_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "Gestion_supervisores"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."tracking_evaluations" ADD CONSTRAINT "tracking_evaluations_record_id_tracking_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "Gestion_supervisores"."tracking_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."tracking_records" ADD CONSTRAINT "tracking_records_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "Gestion_supervisores"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."tracking_tasks" ADD CONSTRAINT "tracking_tasks_record_id_tracking_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "Gestion_supervisores"."tracking_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."vacation_blocks" ADD CONSTRAINT "vacation_blocks_request_id_vacation_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "Gestion_supervisores"."vacation_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."vacation_requests" ADD CONSTRAINT "vacation_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "Gestion_supervisores"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."vacation_requests" ADD CONSTRAINT "vacation_requests_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "Gestion_supervisores"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."vacation_supervisor_blocks" ADD CONSTRAINT "vacation_supervisor_blocks_request_id_vacation_supervisor_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "Gestion_supervisores"."vacation_supervisor_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."vacation_supervisor_config" ADD CONSTRAINT "vacation_supervisor_config_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "Gestion_supervisores"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."vacation_supervisor_requests" ADD CONSTRAINT "vacation_supervisor_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "Gestion_supervisores"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."vacation_user_config" ADD CONSTRAINT "vacation_user_config_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "Gestion_supervisores"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."weekend_assignments" ADD CONSTRAINT "weekend_assignments_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."weekend_manual_candidates" ADD CONSTRAINT "weekend_manual_candidates_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."weekend_poll_reactions" ADD CONSTRAINT "weekend_poll_reactions_poll_id_weekend_polls_id_fk" FOREIGN KEY ("poll_id") REFERENCES "Gestion_supervisores"."weekend_polls"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."weekend_poll_reactions" ADD CONSTRAINT "weekend_poll_reactions_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_attendance_date" ON "Gestion_supervisores"."attendance" USING btree ("date");--> statement-breakpoint
CREATE INDEX "idx_attendance_user" ON "Gestion_supervisores"."attendance" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_boards_user_updated" ON "Gestion_supervisores"."boards" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "idx_checkins_member_date" ON "Gestion_supervisores"."check_ins" USING btree ("member_id","checkin_date");--> statement-breakpoint
CREATE INDEX "idx_daily_guardia_fun_facts_last_used" ON "Gestion_supervisores"."daily_guardia_fun_facts" USING btree ("last_used_at");--> statement-breakpoint
CREATE INDEX "idx_daily_guardia_posts_status" ON "Gestion_supervisores"."daily_guardia_posts" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_feedback_member_date" ON "Gestion_supervisores"."feedback" USING btree ("member_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_feedback_created_order" ON "Gestion_supervisores"."feedback" USING btree ("member_id","created_at","created_sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_gap_excess_buckets_key" ON "Gestion_supervisores"."gap_excess_buckets" USING btree ("task_id","scope_key","bucket_date","period");--> statement-breakpoint
CREATE INDEX "idx_gap_excess_buckets_range" ON "Gestion_supervisores"."gap_excess_buckets" USING btree ("bucket_date","task_id");--> statement-breakpoint
CREATE INDEX "idx_gap_justifications_lookup" ON "Gestion_supervisores"."gap_justifications" USING btree ("task_id","member_id","gap_date");--> statement-breakpoint
CREATE INDEX "idx_gap_justifications_person_lookup" ON "Gestion_supervisores"."gap_justifications" USING btree ("task_id","person_id","gap_date");--> statement-breakpoint
CREATE INDEX "idx_gap_justifications_excess_lookup" ON "Gestion_supervisores"."gap_justifications" USING btree ("task_id","excess_date","excess_period");--> statement-breakpoint
CREATE INDEX "idx_ingest_jobs_status" ON "Gestion_supervisores"."ingest_jobs" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "idx_initiative_gap_stats_schema_date" ON "Gestion_supervisores"."initiative_daily_gap_stats" USING btree ("schema_id","art_date");--> statement-breakpoint
CREATE INDEX "idx_initiative_deliveries_schema_date" ON "Gestion_supervisores"."initiative_deliveries" USING btree ("schema_id","art_date");--> statement-breakpoint
CREATE INDEX "idx_initiative_deliveries_user_date" ON "Gestion_supervisores"."initiative_deliveries" USING btree ("rpc_username","art_date");--> statement-breakpoint
CREATE INDEX "idx_initiative_deliveries_art_date" ON "Gestion_supervisores"."initiative_deliveries" USING btree ("art_date","schema_id");--> statement-breakpoint
CREATE INDEX "idx_initiative_deliveries_submitted_at" ON "Gestion_supervisores"."initiative_deliveries" USING btree ("submitted_at");--> statement-breakpoint
CREATE INDEX "idx_initiative_deliveries_seq" ON "Gestion_supervisores"."initiative_deliveries" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "idx_initiative_delivery_daily_schema_date" ON "Gestion_supervisores"."initiative_delivery_daily" USING btree ("schema_id","art_date","rpc_username","done_count","retry_count","sum_duration","rpc_full_name","last_submitted_at");--> statement-breakpoint
CREATE INDEX "idx_initiative_delivery_projection_schema_date" ON "Gestion_supervisores"."initiative_delivery_projection" USING btree ("schema_id","art_date");--> statement-breakpoint
CREATE INDEX "idx_initiative_delivery_projection_dirty_date" ON "Gestion_supervisores"."initiative_delivery_projection_dirty" USING btree ("art_date","dirty");--> statement-breakpoint
CREATE INDEX "idx_initiatives_name_lower" ON "Gestion_supervisores"."initiatives" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "idx_login_person" ON "Gestion_supervisores"."login_logs" USING btree ("person_id","logged_in_at");--> statement-breakpoint
CREATE INDEX "idx_login_logs_matched_at" ON "Gestion_supervisores"."login_logs" USING btree ("matched","logged_in_at");--> statement-breakpoint
CREATE INDEX "idx_members_next_checkin" ON "Gestion_supervisores"."members" USING btree ("next_checkin_at");--> statement-breakpoint
CREATE INDEX "idx_members_name" ON "Gestion_supervisores"."members" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "idx_members_role" ON "Gestion_supervisores"."members" USING btree (lower("role"));--> statement-breakpoint
CREATE INDEX "idx_members_user" ON "Gestion_supervisores"."members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_members_person_id" ON "Gestion_supervisores"."members" USING btree ("person_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_members_person_celula" ON "Gestion_supervisores"."members" USING btree ("person_id","user_id") WHERE person_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_notifications_user_created" ON "Gestion_supervisores"."notifications" USING btree ("recipient_user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_notifications_role_created" ON "Gestion_supervisores"."notifications" USING btree ("recipient_role","created_at");--> statement-breakpoint
CREATE INDEX "idx_people_canonical" ON "Gestion_supervisores"."people" USING btree ("canonical_name");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_people_google_sub" ON "Gestion_supervisores"."people" USING btree ("google_sub");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_people_google_email" ON "Gestion_supervisores"."people" USING btree ("google_email");--> statement-breakpoint
CREATE INDEX "idx_people_google_email_lower" ON "Gestion_supervisores"."people" USING btree (lower("google_email"));--> statement-breakpoint
CREATE INDEX "idx_people_display_name_lower" ON "Gestion_supervisores"."people" USING btree (lower("display_name"));--> statement-breakpoint
CREATE INDEX "idx_pf_leaves_person_range" ON "Gestion_supervisores"."peopleforce_leaves" USING btree ("person_id","starts_on","ends_on");--> statement-breakpoint
CREATE INDEX "idx_person_meetings_person_date" ON "Gestion_supervisores"."person_meetings" USING btree ("person_id","date_art");--> statement-breakpoint
CREATE INDEX "idx_rpc_person_links_person" ON "Gestion_supervisores"."rpc_person_links" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "idx_slack_person_links_person" ON "Gestion_supervisores"."slack_person_links" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "idx_snippets_title" ON "Gestion_supervisores"."snippets" USING btree ("title");--> statement-breakpoint
CREATE INDEX "idx_snippets_created_order" ON "Gestion_supervisores"."snippets" USING btree ("created_at","created_sequence");--> statement-breakpoint
CREATE INDEX "idx_snippets_usage_order" ON "Gestion_supervisores"."snippets" USING btree ("last_used_at","last_used_sequence");--> statement-breakpoint
CREATE INDEX "idx_assign_date" ON "Gestion_supervisores"."task_assignments" USING btree ("assign_date");--> statement-breakpoint
CREATE INDEX "idx_assign_person_date" ON "Gestion_supervisores"."task_assignments" USING btree ("person_id","assign_date");--> statement-breakpoint
CREATE INDEX "idx_task_assignments_person_date_position" ON "Gestion_supervisores"."task_assignments" USING btree ("person_id","assign_date","position");--> statement-breakpoint
CREATE INDEX "idx_task_bank_position" ON "Gestion_supervisores"."task_bank" USING btree ("position");--> statement-breakpoint
CREATE INDEX "idx_task_bank_title_lower" ON "Gestion_supervisores"."task_bank" USING btree (lower("title"));--> statement-breakpoint
CREATE INDEX "idx_task_stats_period" ON "Gestion_supervisores"."task_daily_stats" USING btree ("task_id","member_id","date");--> statement-breakpoint
CREATE INDEX "idx_task_daily_stats_result_date" ON "Gestion_supervisores"."task_daily_stats" USING btree ("result","date");--> statement-breakpoint
CREATE INDEX "idx_task_day_first_rows_task_date" ON "Gestion_supervisores"."task_day_first_rows" USING btree ("task_id","date");--> statement-breakpoint
CREATE INDEX "idx_sheet_goals_user" ON "Gestion_supervisores"."task_goals" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_task_group_members_group" ON "Gestion_supervisores"."task_group_members" USING btree ("group_id");--> statement-breakpoint
CREATE INDEX "idx_task_groups_owner" ON "Gestion_supervisores"."task_groups" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "idx_task_groups_name_lower" ON "Gestion_supervisores"."task_groups" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "idx_task_hourly_starts_task_date" ON "Gestion_supervisores"."task_hourly_starts" USING btree ("task_id","date");--> statement-breakpoint
CREATE INDEX "idx_open_assignment" ON "Gestion_supervisores"."task_open_events" USING btree ("assignment_id","opened_at");--> statement-breakpoint
CREATE INDEX "idx_progress_task_date" ON "Gestion_supervisores"."task_progress" USING btree ("task_id","progress_date");--> statement-breakpoint
CREATE INDEX "idx_progress_created_order" ON "Gestion_supervisores"."task_progress" USING btree ("task_id","progress_date","created_at","created_sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_sheet_rows_dedup" ON "Gestion_supervisores"."task_sheet_rows" USING btree ("task_id","member_id","date","sort_order");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_sheet_rows_unique" ON "Gestion_supervisores"."task_sheet_rows" USING btree ("task_id","member_id","date","result","sort_order");--> statement-breakpoint
CREATE INDEX "idx_sheet_rows_task_date" ON "Gestion_supervisores"."task_sheet_rows" USING btree ("task_id","date","member_id","sort_order");--> statement-breakpoint
CREATE INDEX "idx_sheet_rows_date_member" ON "Gestion_supervisores"."task_sheet_rows" USING btree ("date","member_id");--> statement-breakpoint
CREATE INDEX "idx_tasks_due" ON "Gestion_supervisores"."tasks" USING btree ("due_date");--> statement-breakpoint
CREATE INDEX "idx_tasks_created_by" ON "Gestion_supervisores"."tasks" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "idx_tasks_completed" ON "Gestion_supervisores"."tasks" USING btree ("created_by","completed_at");--> statement-breakpoint
CREATE INDEX "idx_timeoff_member" ON "Gestion_supervisores"."time_off" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "idx_timeoff_start" ON "Gestion_supervisores"."time_off" USING btree ("start_date");--> statement-breakpoint
CREATE INDEX "idx_timeoff_user" ON "Gestion_supervisores"."time_off" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_tracking_evaluations_record" ON "Gestion_supervisores"."tracking_evaluations" USING btree ("record_id");--> statement-breakpoint
CREATE INDEX "idx_tracking_evals_user" ON "Gestion_supervisores"."tracking_evaluations" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_tracking_member_order" ON "Gestion_supervisores"."tracking_records" USING btree ("member_id","record_date","created_at","created_sequence");--> statement-breakpoint
CREATE INDEX "idx_tracking_record_date" ON "Gestion_supervisores"."tracking_records" USING btree ("record_date");--> statement-breakpoint
CREATE INDEX "idx_tracking_user" ON "Gestion_supervisores"."tracking_records" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_tracking_tasks_record" ON "Gestion_supervisores"."tracking_tasks" USING btree ("record_id");--> statement-breakpoint
CREATE INDEX "idx_tracking_tasks_user" ON "Gestion_supervisores"."tracking_tasks" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_users_role" ON "Gestion_supervisores"."users" USING btree ("role");--> statement-breakpoint
CREATE INDEX "idx_users_username_lower" ON "Gestion_supervisores"."users" USING btree (lower("username"));--> statement-breakpoint
CREATE INDEX "idx_users_celula_lower" ON "Gestion_supervisores"."users" USING btree (lower("celula"));--> statement-breakpoint
CREATE INDEX "idx_vacation_blocks_dates" ON "Gestion_supervisores"."vacation_blocks" USING btree ("start_date","end_date");--> statement-breakpoint
CREATE INDEX "idx_vacation_blocks_request" ON "Gestion_supervisores"."vacation_blocks" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "idx_vac_sup_req_celula" ON "Gestion_supervisores"."vacation_supervisor_requests" USING btree ("celula","status");--> statement-breakpoint
CREATE INDEX "idx_weekend_assignments_date" ON "Gestion_supervisores"."weekend_assignments" USING btree ("date");--> statement-breakpoint
CREATE INDEX "idx_weekend_assignments_person" ON "Gestion_supervisores"."weekend_assignments" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "idx_weekend_drafts_dates" ON "Gestion_supervisores"."weekend_drafts" USING btree ("saturday_date","sunday_date");--> statement-breakpoint
CREATE INDEX "idx_weekend_manual_candidates_celula" ON "Gestion_supervisores"."weekend_manual_candidates" USING btree ("celula");--> statement-breakpoint
CREATE INDEX "idx_weekend_poll_reactions_person" ON "Gestion_supervisores"."weekend_poll_reactions" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "idx_weekend_polls_channel" ON "Gestion_supervisores"."weekend_polls" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "idx_weekend_sync_requests_status" ON "Gestion_supervisores"."weekend_sync_requests" USING btree ("status","created_at");