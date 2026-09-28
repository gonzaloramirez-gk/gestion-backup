-- Lossless, bounded read projection for delivery detail. The raw table stays
-- authoritative for sync, audit and recomputation. One JSON row contains at
-- most 256 events, avoiding both the 205k-row range read and huge JSON cells.
-- This migration backfills ONCE under the migration transaction; no per-boot
-- scan of production history is needed.
CREATE TABLE initiative_delivery_projection (
  art_date TEXT NOT NULL,
  schema_id TEXT NOT NULL,
  rpc_username TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  event_count INTEGER NOT NULL,
  events_json TEXT NOT NULL,
  PRIMARY KEY (art_date, schema_id, rpc_username, chunk_index)
) WITHOUT ROWID;

CREATE INDEX idx_initiative_delivery_projection_schema_date
  ON initiative_delivery_projection(schema_id, art_date);

-- A raw write and its projection refresh are separate batches. This marker is
-- set atomically WITH the raw write and cleared atomically WITH the refresh;
-- readers fall back to raw on any interrupted refresh instead of showing stale
-- numbers. A later sync repairs these partitions.
CREATE TABLE initiative_delivery_projection_dirty (
  schema_id TEXT NOT NULL,
  art_date TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (schema_id, art_date)
) WITHOUT ROWID;
CREATE INDEX idx_initiative_delivery_projection_dirty_date
  ON initiative_delivery_projection_dirty(art_date, dirty);

INSERT INTO initiative_delivery_projection
  (art_date, schema_id, rpc_username, chunk_index, event_count, events_json)
WITH numbered AS (
  SELECT *, (row_number() OVER (
    PARTITION BY art_date, schema_id, rpc_username ORDER BY event_id
  ) - 1) / 256 AS chunk_index
  FROM initiative_deliveries
)
SELECT art_date, schema_id, rpc_username, chunk_index, COUNT(*),
  json_group_array(json_array(
    event_id, schema_id, task_id, rpc_user_id, rpc_username, rpc_full_name,
    task_type, submitted_at, art_date, duration_seconds, attempt_number,
    team_owner, bu, track, activity
  ))
FROM numbered
GROUP BY art_date, schema_id, rpc_username, chunk_index;
