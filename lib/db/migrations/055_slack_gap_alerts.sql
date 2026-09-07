-- 055: Slack por supervisor + tracker de ausencias viva (baches > 25 min).
--
-- users.slack_email: email corporativo del supervisor para resolverlo en
-- Slack (users.lookupByEmail) y avisarle los baches de SU célula. NO es
-- unique a propósito: instancias de test pueden compartir la misma cuenta
-- de Slack — el env dedupea por Slack user id resuelto.
ALTER TABLE users ADD COLUMN slack_email TEXT;

-- Estado del tracker de ausencias: una fila por (persona, día ART). El
-- worker la consulta en cada tick (5 min): primer aviso al superar 25 min
-- efectivos (sin almuerzo ni reuniones), re-aviso cada +5 min acumulados.
-- Si la persona retoma actividad (episode_start cambia), el episodio se
-- resetea — una nueva ausencia arranca de cero.
CREATE TABLE IF NOT EXISTS slack_absence_alerts (
  person_id TEXT NOT NULL,
  art_date TEXT NOT NULL,
  display_name TEXT NOT NULL,
  celulas TEXT,
  episode_start TEXT NOT NULL,
  task_label TEXT NOT NULL,
  last_alerted_seconds INTEGER NOT NULL DEFAULT 0,
  alert_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (person_id, art_date)
);
