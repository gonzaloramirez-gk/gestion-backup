ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN IF NOT EXISTS "ipwho_country" text;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN IF NOT EXISTS "ipwho_asn" text;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN IF NOT EXISTS "ipwho_org" text;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."login_logs" ADD COLUMN IF NOT EXISTS "ipwho_location" text;
