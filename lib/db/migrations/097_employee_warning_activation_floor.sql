-- Durable rollout floor also applies when migration 096 was already installed.
-- Preserve a later deployment activation; never backfill earlier arrivals.
UPDATE employee_warning_meta
SET value = '2026-10-08T03:00:00.000Z'
WHERE key = 'activated_at'
  AND julianday(value) < julianday('2026-10-08T03:00:00.000Z');
