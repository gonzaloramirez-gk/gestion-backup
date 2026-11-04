CREATE TABLE "Gestion_supervisores"."peopleforce_leave_cancellations" (
	"pf_id" text PRIMARY KEY NOT NULL,
	"cancelled_by" text,
	"cancelled_at" timestamp with time zone NOT NULL,
	"reason" text
);
--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_country" text;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_asn" text;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_org" text;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_is_vpn" integer;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_is_proxy" integer;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_verdict" text;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_score" double precision;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_confidence" double precision;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_signals" text;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_request_id" text;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN "ip_risk" text;