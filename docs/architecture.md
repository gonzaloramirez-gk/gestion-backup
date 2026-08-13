# Arquitectura y Reglas de Negocio

Documento vivo: **cada feature o cambio se documenta acá**, corto, breve y claro.
Formato por entrada: qué se hizo, cómo, y las reglas de negocio que lo gobiernan.

---

## Feature: central-tasks-global-people (2026-08)

**Qué resuelve**: el histórico por usuario se perdía porque Google Sheets se reinicia a diario (el cliente se lleva los datos). Además, las tareas pertenecían a un solo supervisor, fragmentando el seguimiento de personas que rotan entre iniciativas. Ahora hay identidad global de personas, auto-match de planillas por célula, y tareas centralizadas.

**Qué se implementó**:

1. **Identidad global de personas** — tabla `people` (migración `027_global_people.sql`) con id canónico = nombre normalizado. Cada `members` apunta a su persona vía `members.person_id`. Backfill idempotente en `lib/db/backfill-people.ts` (corre en el boot). Normalización en `lib/domain/person.ts` (`normalizePersonName`).
2. **Auto-match en el sync** — al procesar la planilla, el nombre de la hoja se normaliza y se busca la persona **dentro de la célula del creador de la tarea**. Si matchea exacto, se vincula (persiste en `task_sheet_members`, visible y editable). Si no matchea, queda sin asignar para mapeo manual.
3. **Resolución global de nombres** — las vistas resuelven el nombre del miembro vía `people` (ya no aparece "Miembro eliminado" para gente de otras células).
4. **Tareas centralizadas** — `tasks.user_id` → `tasks.created_by` (auditoría, sin filtro de tenant). Cualquier supervisor puede editar cualquier tarea. El supervisor ve **solo su roster** dentro de la tarea; la PM ve todo con **filtro por célula** (read-only).
5. **Primera tarea del día persistida** (migración `026_task_day_first_rows.sql`) — si el cliente borra de la planilla la primera fila (not_found a reprocesar), el inicio real de jornada sobrevive.

### Reglas de negocio

- **Una persona = una célula**, pero puede rotar entre tareas/iniciativas (M6, Shipping, Ignaweb).
- **Id canónico de persona** = `nombre.apellido` normalizado: minúsculas, sin acentos, sin dominio de email, espacios/guiones → puntos. Ej: "Ana Videla" → `ana.videla`. Misma persona física → mismo id canónico, en cualquier célula o planilla.
- **Invariante**: a lo sumo UN member por (persona, célula) — índice parcial UNIQUE `idx_members_person_celula`.
- **Homónimos en la misma célula**: quedan sin vincular (`person_id = NULL`) y se loguean para resolución manual. Nunca se auto-mapea una ambigüedad.
- **Auto-match es por célula** (scoped al creador de la tarea): un homónimo de otra célula no contamina el match.
- **Mapeo manual siempre gana**: el link de `task_sheet_members` cargado a mano prevalece sobre el auto-match.
- **La PM ve todo** (todas las células, todas las tareas) con filtro por célula, en modo solo lectura.
- **El supervisor ve solo su gente** dentro de cada tarea; los que no participaron ese día simplemente no tienen filas.
- **Frecuencia de sync por tarea**: M6 cada 5 min (la hoja es del cliente, hay que capturar antes de que la reinicie); las demás (Shipping, Ignaweb) 1 vez/día — solo histórico + analíticas.
- **Los stats quedan keyed por `member_id`** — no se re-migra histórico; los datos viejos siguen válidos.
- **Límite Turso free**: 10M de filas escritas/mes — con sync diario para las planillas grandes, el presupuesto se mantiene (~4,5M/mes con M6 a 5 min).

### Pendientes conocidos (post-merge)

- Guard de rol en server actions de tareas (`requireRole("supervisor")`) — hoy la read-only de PM es solo UI.
- Herramienta admin para resolver homónimos (merge/split de personas).
- Frecuencia de sync configurable por tarea (`sync_interval_minutes`).

---

## Feature: soporte de formato tag_dataset (2026-08-13)

**Qué resuelve**: la planilla `tag_dataset` usa columnas y formato de fecha/hora distintos a M6. El sync ahora la importa como tarea nueva sin tocar los formatos existentes.

**Qué se implementó** (en `lib/services/task-sheets.ts`):
1. **Aliases de columnas**: `Date` (fecha), `Decision` (resultado), `Timestamp_Init`/`Timestamp_Finish` (timestamps).
2. **Formato de timestamp `dd/mm/yyyy HH:MM:SS`** en `normalizeTimestamp`, `parseElapsed` y el nuevo helper `parseTimestampMs` (naive, construido en UTC para que la resta no dependa del TZ del server).

### Reglas de negocio

- `task_status` = `done` → cuenta; `in_progress` y cualquier otro valor → se descarta (solo importan los done).
- `Decision`: `Hard_Match` → hard_match, `No_Match` → not_found, `Soft_Match` → soft_match (igual que 1688).
- La planilla ya entrega hora local argentina — sin offset (igual que M6 tras el fix de UTC-4).

### Pendientes conocidos

- Ninguno — verificado con el ejemplo real `12/08/2026 09:33:34 → 09:37:42` = 248s.

---

## Plantilla para futuras features

```markdown
## Feature: <nombre> (fecha)

**Qué resuelve**: <problema en 1-2 líneas>

**Qué se implementó**:
1. <cambio 1 — archivo/tabla principal>
2. <cambio 2>

### Reglas de negocio

- <regla 1>
- <regla 2>

### Pendientes conocidos

- <si aplica>
```
