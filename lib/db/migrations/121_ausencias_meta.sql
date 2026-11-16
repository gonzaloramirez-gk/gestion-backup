-- 121: ausencias proyectadas a la plataforma (`auth_custom.ausencias`).
--
-- `person_platform_links` traduce `people.id` <-> `profiles.id` (el UUID que
-- usa la plataforma externa). Sin esta fila no se puede escribir una ausencia:
-- la ausencia se guarda igual en `ausencias_meta`, marcada, para no perder el
-- dato que cargó el supervisor.
--
-- `ausencias_meta` es el registro del tracker de cada fila escrita en
-- `auth_custom.ausencias`. `ausencia_id` NULL (o apuntando a una fila que ya
-- no existe) es lo que pinta el badge "No se cargó en plataforma": el badge se
-- deriva con un LEFT JOIN, no se guarda como bandera.
--
-- `fecha_desde` / `fecha_hasta` / `razon` SOLO se llenan mientras la ausencia
-- no está publicada: sin eso no habría dónde guardarla.
--
-- En SQLite (dev/Turso) no existe el schema `auth_custom`, así que
-- `ausencia_id` queda NULL y el badge muestra "No se cargó en plataforma".
--
-- Rollback: lib/db/rollback/121_ausencias_meta.down.sql.
CREATE TABLE IF NOT EXISTS person_platform_links (
  platform_user_id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ppl_person
  ON person_platform_links (person_id);

CREATE TABLE IF NOT EXISTS ausencias_meta (
  id TEXT PRIMARY KEY,
  ausencia_id TEXT UNIQUE,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  platform_user_id TEXT,
  person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  tipo TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  last_error TEXT,
  fecha_desde TEXT,
  fecha_hasta TEXT,
  razon TEXT,
  created_by TEXT,
  batch_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  cancelled_at TEXT,
  UNIQUE (source, external_id),
  CHECK (ausencia_id IS NOT NULL OR (fecha_desde IS NOT NULL AND fecha_hasta IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_ausencias_meta_person
  ON ausencias_meta (person_id, status);

CREATE INDEX IF NOT EXISTS idx_ausencias_meta_batch
  ON ausencias_meta (batch_id);

-- El listado del calendario filtra por las que no se publicaron: índice
-- parcial para que el scan sea proporcional a las pendientes, no a la tabla.
CREATE INDEX IF NOT EXISTS idx_ausencias_meta_unpublished
  ON ausencias_meta (id) WHERE ausencia_id IS NULL;
