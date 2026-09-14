-- 069_capa1_read_indexes.sql — CAPA 1 Turso read trim (no behavior change).
--
-- Missing indexes behind the hottest billed reads (audit 2026-09-14):
--   - members(person_id): auto-match lookups (getMemberByPersonInCelula,
--     getMemberByPersonGlobal) + the person_id JOIN in listMembersGlobalWithPerson.
--   - login_logs(matched, logged_in_at): PM first-logins / access rows filter
--     matched=1 over a logged_in_at range (existing idx_login_person starts
--     with person_id, useless for these).
--   - initiative_deliveries(submitted_at): MAX(submitted_at) in getDataVersion
--     (polled by every open tab).
--   - task_daily_stats(result, date): PM gap stats + analytics series filter
--     result='done' over a date range (existing idx_task_stats_period starts
--     with task_id, useless for the cross-task PM query).
CREATE INDEX IF NOT EXISTS idx_members_person_id ON members (person_id);
CREATE INDEX IF NOT EXISTS idx_login_logs_matched_at ON login_logs (matched, logged_in_at);
CREATE INDEX IF NOT EXISTS idx_initiative_deliveries_submitted_at ON initiative_deliveries (submitted_at);
CREATE INDEX IF NOT EXISTS idx_task_daily_stats_result_date ON task_daily_stats (result, date);
