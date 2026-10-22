-- Rollback 114: tiempo neto por (día, iniciativa, usuario).
DROP INDEX IF EXISTS idx_initiative_user_time_days_net_pending;
ALTER TABLE initiative_user_time_days DROP COLUMN net_intervals_json;
ALTER TABLE initiative_user_time_days DROP COLUMN net_seconds;
