CREATE TABLE "Gestion_supervisores"."captcha_user_day_stats" (
	"art_date" date NOT NULL,
	"email" text NOT NULL,
	"taken" integer DEFAULT 0 NOT NULL,
	"completed" integer DEFAULT 0 NOT NULL,
	"timed_out" integer DEFAULT 0 NOT NULL,
	"banned" integer DEFAULT 0 NOT NULL,
	"other" integer DEFAULT 0 NOT NULL,
	"reason_counts" text DEFAULT '{}' NOT NULL,
	"first_claimed_at" timestamp with time zone,
	"first_completed_at" timestamp with time zone,
	"last_completed_at" timestamp with time zone,
	"half_hour_completed" text DEFAULT '[]' NOT NULL,
	"half_hour_any" text DEFAULT '[]' NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "captcha_user_day_stats_art_date_email_pk" PRIMARY KEY("art_date","email")
);
