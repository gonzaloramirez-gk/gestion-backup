-- Exact availability for per-day holiday polls; NULL preserves historical choices.
ALTER TABLE weekend_poll_reactions ADD COLUMN available_days TEXT;
