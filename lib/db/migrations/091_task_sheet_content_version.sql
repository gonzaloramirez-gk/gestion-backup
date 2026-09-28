-- Separate semantic sheet-data changes from operational sync timestamps.
-- last_synced_at remains the exact timestamp shown/sorted by the current UI;
-- sheet_content_version only moves when inputs/results change.
ALTER TABLE tasks ADD COLUMN sheet_content_version INTEGER NOT NULL DEFAULT 0;
