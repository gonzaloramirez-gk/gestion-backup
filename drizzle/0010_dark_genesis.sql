DROP TABLE "Gestion_supervisores"."initiative_daily_gap_stats" CASCADE;--> statement-breakpoint
DROP TABLE "Gestion_supervisores"."initiative_delivery_daily_meta" CASCADE;--> statement-breakpoint
DROP TABLE "Gestion_supervisores"."initiative_delivery_hourly" CASCADE;--> statement-breakpoint
DROP TABLE "Gestion_supervisores"."initiative_delivery_projection_dirty" CASCADE;--> statement-breakpoint
DROP TABLE "Gestion_supervisores"."task_progress" CASCADE;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."initiative_delivery_daily" ADD COLUMN "bache_seconds" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."initiative_delivery_daily" ADD COLUMN "bache_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."initiative_delivery_daily" ADD COLUMN "computed_at" timestamp with time zone DEFAULT now() NOT NULL;