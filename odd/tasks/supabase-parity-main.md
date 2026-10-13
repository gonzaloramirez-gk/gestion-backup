# Feature: Paridad Supabase ↔ main actual (`migrations-supabase`)

## Objective

Nivelar la rama `migrations-supabase` con `main` (66 commits adelante desde el merge-base `f327591`)
y completar la paridad del motor Postgres, para poder sostener **dos producciones en paralelo**:
una con `DB_DRIVER=libsql` (Turso, la actual) y otra con `DB_DRIVER=supabase`.

## Problem

1. **6 conflictos de merge**, y en los 6 el conflicto es de forma, no de fondo: la rama solo cambió
   líneas de import (`./X` → `./X-switch`) y `main` reescribió esa misma zona con features nuevas
   (`app/analytics/page.tsx` +391/-89 vs +3/-3; `lib/actions/pm-dashboard-core.ts` +217/-40 vs +6/-6;
   `lib/actions/profile.ts` +50/-0 vs +1/-1; `lib/actions/tasks.ts` +37/-10 vs +1/-1;
   `lib/services/slack-weekend-poll.ts` +27/-4 vs +3/-3; `scripts/sync-worker.ts` +59/-0 vs +3/-3).
2. **12 migraciones SQLite que la rama no tiene**, y sus tablas/columnas no existen en
   `lib/db/drizzle-schema.ts` ni en `drizzle/`:

   ```
   095_weekend_available_days          096/097 employee_late_warning*
   098..102 captcha_* (tasks, email_links, slack_bot, templates seed, ranking split)
   103..106 initiative_delivery_daily (first_start, valid_bruto, hourly, user_time_days)
   ```

   Es decir: `drizzle-schema-parity` en rojo y, con `DB_DRIVER=supabase`, esas features o tiran
   excepción o escriben en el lugar equivocado.
3. Los servicios nuevos de `main` (captcha, late-warnings, analytics de tiempos por iniciativa,
   weekend available days) importan repos y SQL crudo en lugar de los facades `*-switch` y
   `@/lib/db/query-switch`: `db-driver-boundaries` y `sql-namespace-boundaries` en rojo.
4. `node_modules` no tiene `drizzle-orm`, `drizzle-kit` ni `postgres` (fue instalado para `main`).

## Scope

**In:** merge de `main`; resolución de los 6 conflictos enrutando por facades; portar 095–106 a
`drizzle-schema.ts` + migración `drizzle/`; enrutar los servicios nuevos por el driver switch;
dejar los tres tests de límite en verde; reporte de puesta en producción paralela.

**Out:** aplicar la migración de datos contra el Supabase real; deploy; `git push`; cambiar lógica de
negocio de `main`; resolver el borrado de `odd/tasks/guardias-historial-y-feriados.md`.

## Constraints

- `DB_DRIVER` sin setear o `libsql` debe quedar **byte-for-byte idéntico**: los facades delegan en el
  repo original.
- Ningún valor desconocido de `DB_DRIVER` puede caer en silencio a libsql (split-brain).
- Toda tabla nueva vive en el schema Postgres `tracker`, nunca en `public`.
- El borrado intencional `odd/tasks/guardias-historial-y-feriados.md` quedó en `stash@{0}`:
  **no mezclarlo** en ningún commit de esta feature.
- Sin `git push`.

## Tasks

- [x] **T1** Merge de `main` en `migrations-supabase`, resolviendo los 6 conflictos por facades.
- [x] **T2** Instalar deps y capturar el baseline RED de la suite con evidencia.
- [x] **T3** Atribuir los fallos no estructurales (¿`main`, merge o entorno?).
- [ ] **T4** Portar 095–106 a `drizzle-schema.ts` + migración `drizzle/`; `drizzle-schema-parity` y
      `sql-namespace-boundaries` verdes.
- [ ] **T5a** Repos Drizzle + facades de los 6 dominios nuevos (captcha-links, captcha-tasks,
      captcha-sync, captcha-slack-bot, employee-late-warnings, user-day-time).
- [ ] **T5b** Enrutar los 35 call sites por los facades y `@/lib/db/query-switch`;
      `db-driver-boundaries` verde.
- [ ] **T6** Suite completa + typecheck + build en ambos drivers.
- [ ] **T7** Reporte de producción paralela Turso/Supabase (config, riesgos, runbook).
- [ ] **T8** Commits por unidad de trabajo en la rama (sin push).

## Evidence

### T1 — merge (commit `1c5e9e1`)

`git merge main` sobre `3714d4e` produjo exactamente los 6 conflictos previstos, todos de forma: la
rama solo cambiaba el especificador de import (`./X` → `./X-switch`) y `main` reescribió la misma zona
con features nuevas. Resolución: se tomó el contenido de `main` y se enrutaron los imports por los
facades donde ya existían (`users`, `initiatives`, `members`, `task-sheets`, `tasks`, `weekend`,
`ingest-jobs`, `task-recompute-queue`, `@/lib/db/query-switch`). Los dominios nuevos sin facade
(`captcha-sync`) quedaron crudos a propósito: los enruta T5b. Sin marcadores de conflicto residuales
(`git grep -E '^(<<<<<<<|=======|>>>>>>>)'` vacío). El import crudo de `members` en `scripts/sync-worker.ts`
se preservó: ya venía así en la rama, no es de este merge.

### T2 — baseline RED (2098/2110)

`npm test` en `1c5e9e1`: 654 suites, **2110 tests, 2098 pass, 10 fail, 2 skipped**. Los 3 fallos
estructurales, con la aserción textual:

- `tests/drizzle-schema-parity.test.ts` → *tables in SQLite but missing from lib/db/drizzle-schema.ts*:
  `captcha_bot_config`, `captcha_bot_messages`, `captcha_bot_templates`, `captcha_email_links`,
  `captcha_sync_state`, `captcha_tasks`, `employee_late_warning_logs`, `employee_login_days`,
  `employee_warning_meta`, `initiative_delivery_hourly`, `initiative_user_time_days`.
- `tests/sql-namespace-boundaries.test.ts` → las mismas tablas referenciadas por SQL crudo y no
  declaradas en el schema Postgres.
- `tests/db-driver-boundaries.test.ts` → **35 cruces** fuera de la capa de switch, la mayoría de
  `app/captchas/*`, `lib/services/captcha-*.ts`, `lib/services/employee-late-warnings.ts`,
  `lib/services/initiative-times.ts` y `lib/services/task-sheets.ts`.

### T3 — atribución de los fallos no estructurales

Medido ejecutando cada archivo suelto en `main` (`e4839ea`, worktree temporal) y en `1c5e9e1`:

| Test | `main` | `migrations-supabase` | Veredicto |
|---|---|---|---|
| `ingest-jobs` | 12/12/0 | 12/12/0 | no reproducido: pasa en aislamiento |
| `peopleforce-timeline` | 16/13/3 | 16/13/3 | **preexistente en `main`** |
| `slack-notifications` | 18/17/1 | 22/22/0 | entorno (red: `ECONNRESET` / `fetch failed`) |
| `task-sheets-repair-convergence` | fail | fail (`default writer still emits sync notifications`) | **preexistente en `main`** |

**Ninguno lo introdujo el merge**, y **`main` tampoco está verde**: dos fallos ya vienen de él. Por eso
el criterio de aceptación de esta feature es *"sin rojos nuevos respecto de `main`"*, no "suite 100% verde".

## Bloqueo de delegación (contexto de sesión)

La sesión está rooteada en `C:\Users\Gonza`, que no es un repositorio git. Verificado:
`session_worktree_register` → *Select an existing worktree in the same Git clone as this session*;
`subagent_run` con `workspace_root` → *Writer bootstrap requires the original safe project root*;
con `repository_root` → *repository_root must select a canonical independent Git repository*.
Consecuencia: desde esa sesión solo se puede trabajar **inline**; no hay worker ni verificador
independiente. Relanzar Pi con el cwd en este repositorio destraba las tres cosas.

## Apéndice: puesta en producción paralela (Turso + Supabase)

### A. Qué es autoritativo para qué

- La **forma de las tablas** (columnas, tipos, índices, constraints) se declara en
  `lib/db/drizzle-schema.ts` y en ningún otro lado. `npx drizzle-kit generate` produce el historial SQL
  en `drizzle/`, que coincide *por construcción*.
- Los `scripts/supabase-slice-0N.sql` **no son una segunda fuente de forma**. Solo cargan lo que el
  lenguaje de Drizzle no modela: **RLS** (sección de `slice-04`), **exposición PostgREST y GRANTs**
  (pasos comentados). Se aplican **a mano en el SQL Editor de Supabase**, una vez por entorno.
- Todo objeto vive en el schema Postgres **`tracker`**, nunca en `public`: (1) la plataforma host ya es
  dueña de `public.initiatives`; (2) ~63 sitios de SQL crudo referencian tablas **sin calificar**
  (`FROM tasks`) y resuelven por `search_path`, que `lib/db/drizzle.ts` fija a `tracker` en el paquete
  de arranque de la conexión. `tests/sql-namespace-boundaries.test.ts` es el tripwire.

### B. Variables de entorno, por deploy

Deploy libsql (el actual): `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN`; sin ellos cae a `file:data/tracker.db`.

Deploy Supabase: `DB_DRIVER=supabase` más

| Variable | Rol y trampa |
|---|---|
| `SUPABASE_DB_URL` | Conexión del proceso web. Debe ser **session-mode pooler o directa**: postgres.js pipelinea por defecto y el transaction-mode pooler no preserva estado de sesión. |
| `SUPABASE_DB_URL_DIRECT` | Conexión directa para migraciones (`drizzle-kit`). Requerida. |
| `DATABASE_URL` | Último fallback de las dos anteriores. |
| `SUPABASE_DB_MAX_CONNECTIONS` | Default 5, **por instancia**. Contra el techo de `max_connections` + backends de Supavisor. |
| `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | Solo para los slices 01-02 (holidays, vía PostgREST). **Server-only**: `lib/db/supabase.ts` bypassa RLS con la service role key y nunca debe llegar al browser. |

**Trampa de configuración:** un valor desconocido de `DB_DRIVER` **tira excepción a propósito** en vez de
caer a libsql. Un typo (`postgres`, `1`, ` Supabase` con mayúscula queda bien porque se normaliza) en las
env vars de un deploy = aplicación caída. Es el comportamiento correcto (preferís caída ruidosa a
split-brain silencioso), pero significa **verificar la variable antes de cada deploy**, no después.

### C. El punto ciego que más riesgo tiene: el worker de la VPS

`scripts/sync-worker.ts` es **otro proceso, con su propio `DB_DRIVER`**. Si el web apunta a Supabase y el
worker sigue en Turso, el web escribe en Postgres y el worker en SQLite: **split-brain**, exactamente lo
que el switch está diseñado para impedir, y del lado del worker no hay ningún tripwire de driver.
Para la prueba paralela hacen falta **dos workers** (uno por motor) o un worker al que se le pase el
driver correcto por entorno. Es el riesgo #1 del plan y no aparece en ningún test.

### D. Datos, no solo esquema

El esquema es la mitad del trabajo. Para que la instancia Supabase sea testeable de verdad hay que:

1. Aplicar el DDL (`drizzle-kit` + slices, incluida la sección RLS) sobre un proyecto Supabase nuevo.
2. Copiar la data real de Turso con `scripts/migrate-data-to-supabase.ts`, y verificar con
   `scripts/verify-*`.
3. Decidir **quién es dueño de la escritura durante la prueba**. Con dos deploys escribiendo a bases
   distintas, la data diverge en cuanto alguien escribe en ambos; al terminar la prueba hay que elegir
   una base y descartar la otra, o reconciliar. Definí eso **antes** de empezar, no después.
4. Ojo con los **backfills de arranque**: `main` acaba de cambiarlos (`e4839ea`, lecturas bounded y
   gated off-Vercel) por un incidente 500 en prod. Con el driver Postgres, esos mismos backfills corren
   contra Supabase al primer arranque de cada instancia.

### E. Criterio de aceptación de la prueba paralela

- `drizzle-schema-parity`, `sql-namespace-boundaries` y `db-driver-boundaries` **verdes**.
- `npm test` **sin rojos nuevos** respecto de `main` (dos ya vienen rojos de `main`, ver T3).
- Build verde en **ambos** drivers.
- Smoke contra la instancia real: `scripts/verify-cutover-smoke.ts`, `verify-driver-switch.ts`,
  `verify-drizzle-repos.ts`, `verify-query-switch-parity.ts`.
- Un **dominio con escritura** ejercitado de verdad en los dos deploys y comparado, no solo lecturas.
- Verificar que cada proceso (web **y** worker) reporta el driver que creés que usa.
