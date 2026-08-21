-- Preferencias de notificación por usuario — profile notif prefs.
-- Una fila por usuario; prefs_json mapea clave de célula (o '*' = general) →
-- { notificationType: boolean }.
CREATE TABLE notification_prefs (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  prefs_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
