CREATE TABLE "Gestion_supervisores"."sync_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."sync_state" ENABLE ROW LEVEL SECURITY;
