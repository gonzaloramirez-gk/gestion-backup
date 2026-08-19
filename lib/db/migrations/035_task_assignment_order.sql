ALTER TABLE task_assignments ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_task_assignments_person_date_position ON task_assignments (person_id, assign_date, position);
