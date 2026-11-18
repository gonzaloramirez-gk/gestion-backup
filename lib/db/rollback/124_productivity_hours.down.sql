-- Rollback 124: drop de las horas de productividad.
-- Los intervalos son declarativos (no derivables de otra tabla): este DROP los
-- pierde. Es el rollback esperado de la feature, no un borrado accidental.
DROP INDEX IF EXISTS idx_productivity_hours_person_date;
DROP INDEX IF EXISTS uniq_productivity_hours_open_person;
DROP TABLE IF EXISTS productivity_hours;

DROP INDEX IF EXISTS idx_productivity_hours_members_person;
DROP INDEX IF EXISTS uniq_productivity_hours_members_active_email;
DROP TABLE IF EXISTS productivity_hours_members;
