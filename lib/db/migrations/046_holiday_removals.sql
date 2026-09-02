-- Feriados cancelados por la PM (046): el sync diario no los vuelve a insertar.
CREATE TABLE IF NOT EXISTS holiday_removals (
  date TEXT PRIMARY KEY,
  removed_at TEXT NOT NULL
);
