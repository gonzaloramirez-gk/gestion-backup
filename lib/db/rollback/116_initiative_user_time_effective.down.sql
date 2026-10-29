-- Rollback 116: tiempo efectivo por (día, iniciativa, usuario).
DROP INDEX IF EXISTS idx_initiative_user_time_days_effective_pending;
ALTER TABLE initiative_user_time_days DROP COLUMN net_effective_intervals_json;
ALTER TABLE initiative_user_time_days DROP COLUMN net_effective_seconds;
ALTER TABLE initiative_user_time_days DROP COLUMN effective_intervals_json;
ALTER TABLE initiative_user_time_days DROP COLUMN effective_union_seconds;
