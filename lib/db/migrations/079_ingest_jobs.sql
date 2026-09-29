-- 079: async ingest queue for Sheets pushes (worker VPS intake).
--
-- Apps Script POSTs to the worker sidecar (node:http, no framework); the
-- worker enqueues (fast 202) and drains via ingestSheetPush — the same
-- pipeline as POST /api/ingest/sheets, minus the Vercel compute.
-- Mirror of weekend_sync_requests (062): global FIFO by created_at, a
-- per-planilla lock so the same planilla never processes twice in parallel
-- (single worker: SELECT + conditional UPDATE is enough), and an attempts
-- budget for transient failures. payload stores the validated ingest body
-- as JSON; result is a short human-readable summary (truncated on write).
CREATE TABLE IF NOT EXISTS ingest_jobs (
  id TEXT PRIMARY KEY,
  planilla TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','error')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  result TEXT
);
CREATE INDEX IF NOT EXISTS idx_ingest_jobs_status ON ingest_jobs(status, created_at);
