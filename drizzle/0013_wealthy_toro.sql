CREATE TABLE "Gestion_supervisores"."ausencias_meta" (
	"id" text PRIMARY KEY NOT NULL,
	"ausencia_id" uuid,
	"source" text NOT NULL,
	"external_id" text NOT NULL,
	"platform_user_id" uuid,
	"person_id" text NOT NULL,
	"tipo" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_error" text,
	"fecha_desde" date,
	"fecha_hasta" date,
	"razon" text,
	"created_by" text,
	"batch_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "ausencias_meta_ausencia_id_unique" UNIQUE("ausencia_id"),
	CONSTRAINT "ausencias_meta_source_external" UNIQUE("source","external_id"),
	CONSTRAINT "ausencias_meta_publish_check" CHECK (ausencia_id IS NOT NULL OR (fecha_desde IS NOT NULL AND fecha_hasta IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "Gestion_supervisores"."person_platform_links" (
	"platform_user_id" uuid PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."ausencias_meta" ADD CONSTRAINT "ausencias_meta_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Gestion_supervisores"."person_platform_links" ADD CONSTRAINT "person_platform_links_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "Gestion_supervisores"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_ausencias_meta_person" ON "Gestion_supervisores"."ausencias_meta" USING btree ("person_id","status");--> statement-breakpoint
CREATE INDEX "idx_ausencias_meta_batch" ON "Gestion_supervisores"."ausencias_meta" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "idx_ppl_person" ON "Gestion_supervisores"."person_platform_links" USING btree ("person_id");