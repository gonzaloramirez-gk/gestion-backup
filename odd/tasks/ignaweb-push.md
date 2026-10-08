# Feature: ignaweb-push

## Objetivo
Push directo de la hoja `Input` de IgnaWeb al endpoint `POST /api/ingest/sheets`, **sin hoja espejo**. La hoja original ES el insumo: el Apps Script va container-bound a esa planilla, lee `Input`, filtra filas trabajadas (usuario + inicio + fin) y hace push delta contra una hoja de estado oculta propia. Misma lógica de tick que M6/Shipping (lock, delta por hash, paginado por cantidad con `fila` real, ACK sólo con confirmación del server), pero sin el paso de copia.

## Problema / por qué
- M6/Shipping copian a un espejo y empujan DESDE el espejo. IgnaWeb no tiene espejo: la propia hoja `Input` es la fuente. Eso elimina los 2 spreadsheet IDs del flujo (script container-bound) y el costo de la copia.
- Diferencia de forma: cada fila es UNA tarea; un usuario puede tener hasta 10 tareas por día (a veces menos), ~250 filas/día. Sin columna de resultado/estado.
- Riesgo verificado: el gate de duplicados del origen del server (`lib/services/sheets-ingest.ts:468-486`) sólo aplica **si hay `product_id`**. IgnaWeb no manda producto → NO colapsa; las 10 tareas del mismo usuario/día se conservan. El server usa `date = inicio.slice(0,10)`, así que la fecha sale del inicio (FECHA es opcional, sólo cross-check en el `.gs`).

## Modelo de la hoja `Input`
- Columnas relevantes: `Users` (operador), `TIMESTAMP_INIT` (inicio), `TIMESTAMP_FINISH` (fin). `FECHA` opcional (cross-check; el server toma el día de `inicio`). Cualquier otra columna (p.ej. una `Start` vacía) se ignora.
- Gate de fila trabajada: `Users` no vacío **y** `TIMESTAMP_INIT` + `TIMESTAMP_FINISH` válidos, mismo día, `fin > inicio`.
- Identidad/estado: `LOWER(users)|día|inicio|fin` + SHA-256 del contenido canónico. `fila` = nº de fila real de `Input` → `sort_order` del server.
- Nombres de columna configurables por Script Property (defaults a los de arriba) para no romper si el header real difiere.

## Scope (autorizado)
- Nuevo `apps-script/ignaweb-push.gs`: push-only, entry `ignawebPushTick()` con `LockService` (skip si hay otro tick), gate de horario configurable, lectura de `Input`, filtro, hash/delta vs hoja oculta `_push_state_ignaweb`, POST paginado por cantidad con `fila` real, ACK sólo con `done`/`200 ok` y sin colisiones sin reasignar, recorte `SYNC_FROM_DATE` 2026-08-13.
- `apps-script/README.md`: sección de setup IgnaWeb (propiedades `IGNAWEB_*`, trigger, cutover push-only).
- `docs/sheets-ingest.md`: sección del push IgnaWeb (sin cambio de server).
- `tests/ignaweb-push-parity.test.ts`: paridad filas+stats, **10 tareas mismo usuario/día insertan todas** (no colapsa), reenvío idéntico → 0, gate de resultado `done` por ausencia de extras.

## Constraints
- Sin cambios de server: `resolveIngestTask` resuelve por id o **título exacto**; el push necesita que la tarea/planilla IgnaWeb exista en el tracker (si no, 404). Crearla en la UI si falta.
- El script debe ir container-bound (`getActiveSpreadsheet()`) → cero spreadsheet IDs. `planilla` puede ser el título exacto (falla si hay títulos duplicados) o el task id.
- Sin columna de resultado: se omite `extras` de resultado → el server defaultea `done`.
- Un writer, single-thread. Comentarios en el estilo de los `.gs` vecinos (español, log tags `[ignaweb]`), identificadores en inglés.
- Secret sólo por Script Properties, nunca en código. La hoja de estado es la ÚNICA escritura del script a la planilla.

## Tasks
- [x] T1 — `apps-script/ignaweb-push.gs` (inline por bloqueo de delegación: `subagent` rechazado con `permission.rejected`; degradación transparente reportada)
  - Port del push de `apps-script/m6-sync-and-push.gs` sin la fase de copia. Config `IGNAWEB_*` por propiedades. Resolución de columnas por alias configurable. Filtro, clave+hash, state sheet, paginado por cantidad con `fila`, POST directo/intake, ACK condicional, gate de horario configurable (default: sin gate, por cadencia diaria).
  - Aceptación: lee `Input`, empuja sólo trabajadas nuevas, idempotente en reenvío, no ackea colisiones sin reasignar.
- [x] T2 — Docs (`apps-script/README.md` + `docs/sheets-ingest.md`) (junto a T1, mismo writer)
  - Setup, propiedades, trigger, cutover push-only (`SHEET_PULL_DISABLED_TITLES`), y por qué no hay espejo.
- [x] T3 — Paridad (`tests/ignaweb-push-parity.test.ts`) (junto a T1)
  - 10 filas mismo usuario/día → 10 insertadas; reenvío byte-idéntico → 0; sin producto no aplica gate de duplicados.
- [x] T4 — Verificación y cierre (direct inline)
  - `node --import tsx --test --test-force-exit tests/ignaweb-push-parity.test.ts`, `npx tsc --noEmit`, `npx eslint` en lo tocado.

## Delivery
- Estrategia: `single-pr`; el `.gs` + docs + test probablemente > 400 líneas authored → avisar antes del siguiente commit si se pasa.
- Commits work-unit en rama de feature con tests al lado del comportamiento. Push/PR/merge los decide el usuario.

## Progress
- 2026-10-08: creado tras explore. Hallazgos: gate de duplicados no aplica sin producto; alias `TIMESTAMP_INIT/FINISH` ya existen server-side; Ignaweb hoy sólo existe como célula de guardias, no como tarea. Next: T1.
- 2026-10-08: T1–T4 completas. Delegación a subagent bloqueada (`permission.rejected`) → implementación inline transparente. Archivos: `apps-script/ignaweb-push.gs` (nuevo), README + sheets-ingest docs, `tests/ignaweb-push-parity.test.ts`. Sin commitear (arbol con otra feature en vuelo).
- 2026-10-08 (primer run real vs worker): filtro OK (250/250 kept, 0 skipped). POST dio `202 enqueued=yes` y luego "claves SIN guardar": la ventana de polling (4×1.5s ≈ 6s) era menor al drain del worker (`INGEST_POLL_MS` ~15s) → nunca ackea y reenvía cada tick. Fix: ventana configurable por `IGNAWEB_STATUS_POLL_ATTEMPTS`/`_INTERVAL_MS`/`_DRAIN_DEADLINE_MS`, defaults worker-friendly (8×5s, deadline 120s). Sin cambio de server.
- 2026-10-08 (UI vacía tras push OK): la tarea `IgnaWeb` se creó **sin `sheetUrl`**. `/seguimiento` sólo monta la agregada si `task.sheetUrl && sheetsPure` (`app/seguimiento/page.tsx:980`) y `/tasks/[id]` redirige sin `sheetUrl` (`app/tasks/[id]/page.tsx:44-46`) → con la tarea sin planilla sólo se ve la fila bare, aunque el push haya insertado. Fix: setear el URL de la hoja `Input` en la tarea + `SHEET_PULL_DISABLED_TITLES=IgnaWeb` (push-only). Pendiente verificar si las 250 filas mapearon a miembros (si no, quedan `omitidas`).

## Ruta declarada
- T1: inline (delegación bloqueada por el runtime) — degradación transparente reportada.
- T2/T3: inline, junto a T1.
- T4: direct inline (un batch de checks).

## Verification evidence
- 2026-10-08 (rama `feature/evaluacion-local`, cambios SIN commitear a pedido: hay otra feature en vuelo):
  - `node --import tsx --test --test-force-exit tests/ignaweb-push-parity.test.ts` → 4/4 pass.
    Cubre: 10 tareas mismo usuario/día entran todas (sin producto no colapsa), 11ª también,
    tarea nueva se agrega sin reinsertar, reenvío byte-idéntico → 0, `fila` no contigua → sort_order real.
  - `npx tsc --noEmit` → limpio.
  - `npx eslint tests/ignaweb-push-parity.test.ts` → limpio.
- Degradación: `subagent` rechazado (`permission.rejected`) → implementación inline transparente (no silenciosa).
- 2026-10-08 (run real vs worker, prod): filtro 250/250 kept; 1er intento dio `202` + "claves SIN guardar" (ventana de polling menor al drain). Fix aplicado (ventana 8×5s/deadline 120s) → 2do run: `http=202 enqueued=yes` y a los ~19s `state sheet updated (250 keys)` + `done: sent=250 insertadas=0`. Convergió. Pendiente usuario: verificar las 250 filas en la app + crear el trigger diario.
