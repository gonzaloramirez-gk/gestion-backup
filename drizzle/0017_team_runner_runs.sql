CREATE TABLE IF NOT EXISTS "Gestion_supervisores"."team_runner_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"player_key" text NOT NULL,
	"player_name" text NOT NULL,
	"score" integer NOT NULL,
	"run_key" text NOT NULL,
	"played_date" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_team_runner_runs_run_key" ON "Gestion_supervisores"."team_runner_runs" USING btree ("run_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_team_runner_runs_score" ON "Gestion_supervisores"."team_runner_runs" USING btree ("score" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_team_runner_runs_player" ON "Gestion_supervisores"."team_runner_runs" USING btree ("player_key","score" DESC);
