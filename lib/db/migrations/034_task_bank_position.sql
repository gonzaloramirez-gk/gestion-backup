ALTER TABLE task_bank ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_task_bank_position ON task_bank(position);
