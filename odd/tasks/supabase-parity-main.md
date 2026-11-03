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
- [x] **T3b** Defectos de seguimiento del merge que `tsc` destapó: la rama **no compilaba**. (a)
      `app/analytics/page.tsx` quedó con `todayISO` importado dos veces (la línea de la rama + la de
      `main`) y `daysFromNow` sin uso: la resolución del merge tomó el cuerpo de `main` y dejó el
      import de la rama; (b) `lib/db/repos/initiatives-drizzle.ts` `toDeliveryDaily()` no mapeaba
      `first_start_at` / `sum_valid_duration`, que `main` ya exige en `InitiativeDeliveryDailyRow`
      (`lib/db/schema.ts:644`). Ninguno de los dos lo detectaban los tests: solo `tsc`/build.
- [x] **T4** Portar 095–106 a `drizzle-schema.ts` + migración `drizzle/`; `drizzle-schema-parity` y
      `sql-namespace-boundaries` verdes. Solo **forma**: 11 tablas + 3 columnas + `TABLE_NAMES`.
      Los dos tests de paridad comparan tablas/columnas/nullability/índices/CHECK, **no tipos**, y
      descubren el esperado del SQLite real (`sqlite_master` + `PRAGMA table_info`), no de un fixture.
- [x] **T4b** Paridad de **datos** de 095–106 en Postgres. **Hecha** (ver evidencia). El port de DDL no la cubre y
      `drizzle-kit generate` no emite `INSERT`/`UPDATE`. Faltan, verificado con evidencia:
      `101`/`102` (seed de 6 plantillas de `captcha_bot_templates` + split de ranking), `097`
      (activación/piso de `employee_warning_meta`), y el reset de los marcadores de backfill que
      hacen `103`/`104`/`105` (delivery) y `106` (delivery + sheet). Sin esto, un deploy Supabase
      queda con la tabla de plantillas vacía y con agregados que creen estar completos.
      Destino natural: los `scripts/supabase-slice-0N.sql` (convención del runbook: lo que Drizzle
      no modela) o un seed idempotente, a decidir en T4b.
- [x] **T5a** Repos Drizzle + facades de los 6 dominios nuevos (captcha-links, captcha-tasks,
      captcha-sync, captcha-slack-bot, employee-late-warnings, user-day-time).
- [x] **T5b** Enrutar los 35 call sites por los facades y `@/lib/db/query-switch`;
      `db-driver-boundaries` verde.
- [x] **T5d** Paridad de **concurrencia** libsql↔Postgres en los dos paths que dependen del escritor
      serializado de SQLite (hallazgo de la verificación de T5, no del tripwire):
      (a) `employee-late-warnings-drizzle.ts` — `finalizeEmployeeArrival` cuenta los días de la semana
      y decide el aviso del tercer día; en libsql la transacción serializa las escrituras, en Postgres
      dos transacciones concurrentes pueden contar 2 y 2, no emitir aviso, y dejar 3 días sin aviso;
      (b) `user-day-time-drizzle.ts` — el replace hace `DELETE` sobre una partición que puede estar
      vacía (no bloquea filas inexistentes), así que un `INSERT` competidor puede chocar por PK donde
      libsql serializa.
- [x] **T5c** Auditar la paridad **funcional** de los mapeos Drizzle que ya existían en la rama, no solo
      la que ve el tripwire. **Cerrada en dos partes:** T5c-1 arregló el productor de llegadas
      (`login-logs-drizzle` no capturaba, así que con `DB_DRIVER=supabase` `employee_login_days`
      nunca se llenaba y **todo** el dominio de avisos quedaba muerto en Postgres); T5c-2 barrió los
      pares `<X>.ts` vs `<X>-drizzle.ts` y encontró **11 divergencias más**, todas preexistentes.
      `db-driver-boundaries` verde **no** prueba equivalencia de comportamiento: lo confirma este
      barrido.
- [x] **T5e** Cerrar las divergencias del barrido T5c-2 (lista completa y priorizada en la evidencia
      de T5c). Son preexistentes, no las introdujo esta feature, pero son el objetivo mismo de la
      paridad: con `DB_DRIVER=supabase` la instancia paralela calcula distinto o pierde datos.
      **Decisión del usuario: las 11**, en cinco unidades ordenadas por impacto. **Cerradas las 11 y
      una doceava que apareció durante el trabajo.** Evidencia por hallazgo en la sección T5e.
- [x] **T6** Suite completa + typecheck + build en ambos drivers.
- [x] **T6b** Lint de la rama. `npx eslint` sobre los 32 archivos que cambiaron daba **112 errores**,
      todos `react-hooks/rules-of-hooks`: eslint interpreta el helper local `useSupabase()` de las
      facades como un hook de React. 43 los agregaron las facades nuevas de T5 y **69 ya estaban en
      `1c5e9e1`** (la rama los traía de antes). No lo detectan ni `tsc` ni el build. **Decisión del
      usuario: override acotado.** `eslint.config.mjs` apaga esa regla **solo** para
      `lib/db/repos/*-switch.ts`, con el motivo escrito al lado, en la misma forma que el override
      que ya existía para `components/ui/**`. Resultado: **112 errores → 0 errores**, exit 0, y quedan
      6 warnings preexistentes (4 parámetros `t` sin uso en `drizzle-schema.ts` y 2 imports sin uso en
      `lib/services/task-sheets.ts`) que no se tocaron a propósito para no ensuciar el diff.
- [x] **T7** Reporte de producción paralela Turso/Supabase (config, riesgos, runbook): apéndice F.
- [x] **T8** Commits por unidad de trabajo en la rama (sin push).

## Evidence

### T3b — seguimiento del merge (build roto)

`npx tsc --noEmit` sobre `1c5e9e1` daba **2 errores**, ninguno detectable por la suite:

- `app/analytics/page.tsx` **TS2300**: `todayISO` importado dos veces — la resolución del merge tomó
  el cuerpo de `main` (que ya lo importa en `:24`) y dejó la línea de import de la rama, que además
  traía `daysFromNow` **sin uso** en el cuerpo de `main`. Fix: se borró esa línea entera; el
  `daysFromNow` no se reubicó porque no se usa en el archivo resultante.
- `lib/db/repos/initiatives-drizzle.ts` **TS2739**: `toDeliveryDaily()` no mapeaba `first_start_at`
  ni `sum_valid_duration`, que `main` ya exige en `InitiativeDeliveryDailyRow` (`lib/db/schema.ts:644`,
  migraciones 103/104). Fix: se agregaron los dos campos espejando literalmente el path libsql
  (`lib/db/repos/initiatives.ts:513`), incluidos los fallbacks `?? null` y `Number(... ?? 0)`.

Evidencia: `npx tsc --noEmit` posterior = **salida vacía, 0 errores** (verificado dos veces, por el
worker y por el verificador independiente). `git diff HEAD -- app/analytics/page.tsx` = una sola
línea eliminada; el mapper quedó equivalente campo por campo (11 campos) contra el tipo y contra el
path libsql.

### T4 — port de 095–106 (11 tablas + 3 columnas)

`drizzle/0001_broad_patriot.sql` + `drizzle/meta/0001_snapshot.json` + entrada de journal, generados
con `drizzle-kit generate` (nunca escritos a mano). Declarados en `lib/db/drizzle-schema.ts`:

| Origen | Qué |
|---|---|
| 095 | `weekend_poll_reactions.available_days` (text) |
| 096 | `employee_warning_meta`, `employee_login_days`, `employee_late_warning_logs` |
| 098 | `captcha_tasks`, `captcha_sync_state` |
| 099 | `captcha_email_links` |
| 100 | `captcha_bot_config`, `captcha_bot_templates`, `captcha_bot_messages` |
| 103/104 | `initiative_delivery_daily.first_start_at`, `.sum_valid_duration` (int NOT NULL DEFAULT 0) |
| 105 | `initiative_delivery_hourly` (PK `art_date, schema_id, rpc_username, hour`) |
| 106 | `initiative_user_time_days` (PK `art_date, source, scope_id, user_key`, CHECK `source`) |

Criterio de aceptación, reproducido de forma independiente por el verificador (dos corridas cada uno,
cero skip):

| Comando | Resultado |
|---|---|
| `tests/drizzle-schema-parity.test.ts` | **11/11 pass, 0 fail** |
| `tests/sql-namespace-boundaries.test.ts` | **5/5 pass, 0 fail** |
| `npx tsc --noEmit` | **0 errores** |
| `drizzle-kit generate` (2ª corrida) | `No schema changes, nothing to migrate` → **drift 0** |

Auditoría de fidelidad del DDL (tabla por tabla contra 095–106): ninguna columna, PK, UNIQUE, índice
(con su nombre SQL exacto), CHECK ni DEFAULT faltante. Dos divergencias **deliberadas y documentadas**:

1. **PK `TEXT` nullable en SQLite → `NOT NULL` en Postgres** (8 tablas). SQLite permite `NULL` en una
   PK `TEXT` de tabla ordinaria; Postgres no puede. El contrato del test lo exime explícitamente
   (`tests/drizzle-schema-parity.test.ts:275-277`: solo falla el caso inverso). Riesgo residual real
   pero acotado: si en la data de producción existieran filas con PK `NULL`, la migración de datos
   las rechazaría. No hay evidencia de que existan; **queda como chequeo previo al cutover**.
2. `WITHOUT ROWID` (105/106) no tiene equivalente Postgres: **no portado a propósito**.

**Drift de arrastre (honesto, no error del port):** el `0000_snapshot` no contenía `api_tokens`,
`api_feedback_requests`, `task_recompute_queue` ni `weekend_polls.extra_date`, y su CHECK de
`day_choice` era el viejo de 5 valores; el `drizzle-schema.ts` de HEAD ya los declaraba. El `0001`
los crea/amplía. Verificado contra `drizzle/meta/0000_snapshot.json` y contra el schema de HEAD: es
diff real, y no colisiona con los `scripts/supabase-slice-0N.sql`.

### T5a/T5b — capa de switch de los 6 dominios nuevos + enrutamiento de 35 cruces

Cinco unidades commiteadas: `25f12e4` (repos Drizzle + facades de los 4 dominios captcha),
`d3c263f` (ruteo de los 23 cruces de captcha), `cf64a42` (employee-late-warnings + 5 cruces),
`08c963d` (user-day-time + 2 cruces) y `9f86afa` (6 símbolos nuevos en gap-justifications,
initiatives y task-sheets + los 5 cruces restantes). Se agregaron 10 archivos (`*-drizzle.ts` +
`*-switch.ts`) y se enrutaron 8 servicios/acciones/components. Los repos libsql originales y los
tests quedaron **intactos** (`git diff 1c5e9e1 -- tests/` vacío: ninguna excepción nueva, ningún
assert debilitado).

`db-driver-boundaries` quedó **verde por primera vez en la rama**: 0 cruces no listados, las mismas
16 excepciones justificadas (2 `libsql-infra` + 14 `shared-symbol`), 0 stale, 0 facades sin
`useSupabase()`. El verificador lo reprodujo dos veces y confirmó además que las 112 funciones async
de los nueve switches delegan en `live.<mismaFn>(...args)` en el path libsql — o sea, `DB_DRIVER=libsql`
no cambia de comportamiento por esta feature.

Tres divergencias las encontró **la revisión, no el tripwire** (el tripwire es estático: no puede ver
semántica de motores):

1. **Concurrencia (real, se arregla en T5d).** `finalizeEmployeeArrival` depende del escritor
   serializado de SQLite. En Postgres, dos transacciones concurrentes que cuentan días distintos ven
   `2` y `2`, ninguna emite el aviso del tercer día, y ambas commitean: **3 días contados sin aviso**.
   `SUM`/`COUNT` pasan por `Number(...)` porque Postgres devuelve `bigint` como string, y
   `coalesce(excess_date, gap_date)` necesitó `::text` porque no pasa por el mapper de Drizzle y
   postgres.js parsea el OID `date` a un `Date` de JS (habría dado una fecha con formato local en vez
   de `YYYY-MM-DD`).
2. **`user-day-time` con la misma raíz:** el replace borra una partición que puede estar vacía, así
   que no bloquea un `INSERT` competidor (misma familia que 1, también en T5d).
3. **Cobertura de facades incompleta (no bloquea).** Seis funciones de DB de `initiatives.ts` y
   `task-sheets.ts` no tienen contraparte en su switch (`listArchivedInitiatives`, `recomputeDeliveryDaily`,
   `recomputeHourlyStartsForDates`, `listSheetRowSpansByDates`, `listSheetRowIntervalsByMemberRange`,
   `listSheetRowIntervalsByTaskRange`). No son cruces: sus consumidores son scripts de mantenimiento o
   no existen, y los `recompute*` son internos. **No se agregaron porque nadie los importa hoy**
   (el tripwire está verde sin excepciones nuevas); si un consumidor los necesita, entran por el switch.
   También está excluido a propósito el helper de transacción de `employee-late-warnings`, cuyos
   handles son de libsql.

Riesgo residual declarado: `captcha-tasks-drizzle` no devuelve `raw_json` (el `SELECT *` de libsql sí
lo trae, pero no está en el tipo publicado y ningún consumidor lo lee).

### T5c — paridad funcional (el tripwire no la ve)

**T5c-1 (arreglado, commit `89cca4e`).** `login-logs-drizzle` solo insertaba el login; `login-logs.ts`
(libsql) captura la llegada en la misma transacción. Con `DB_DRIVER=supabase`, `employee_login_days`
nunca recibía una fila: sin llegadas no hay conteo semanal, no hay aviso del tercer día y el dominio
entero queda muerto en Postgres. Se resolvió con un `captureEmployeeArrivalDrizzle(tx, …)` reutilizable
en el repo de late-warnings, llamado dentro de la transacción del insert, con la semántica de libsql:
commit de los dos o de ninguno, login previo del mismo día ART marca `excluded` con su `first_at`, piso
de activación con early-return, y captura fallida que reinserta el login solo para no perderlo. Acá no
va advisory lock porque libsql tampoco lo usa: es un upsert de una fila, no el agregado semanal.

**T5c-2 (barrido, hallazgos abiertos como T5e).** Todas las siguientes son **preexistentes en la
rama**, no las introdujo esta feature, y ninguna la puede ver el tripwire. Rutas relativas a
`lib/db/repos/`. "Confirmado" = diferencia demostrable en el código; el escenario de reproducción
contra Postgres no está verificado.

*Pérdida o valores incorrectos, en silencio:*

1. **La proyección de entregas no escribe dos columnas calculadas.** `initiatives.ts:819-833` inserta
   `first_start_at` y `sum_valid_duration`; `initiative-delivery-projection-drizzle.ts:500-512` los
   omite después de borrar la partición, así que quedan NULL y 0 por default (103/104). `/analytics`
   consume justo esos campos (`lib/services/initiative-times.ts:451-452`). **Es el writer, no el mapper.**
2. **No mantiene las uniones diarias de plataforma.** `initiatives.ts:854-869` hace DELETE+INSERT de
   `initiative_user_time_days` con `foldDeliveryUserDayUnion`; `initiative-delivery-projection-drizzle.ts:515-581`
   no escribe esas uniones. Quedan vacías con entregas nuevas y obsoletas al borrar entregas; el
   selector de actividad las lee (`lib/services/initiative-times.ts:152-172`).
3. **Borrar una tarea deja tiempo huérfano.** `tasks.ts:159` borra las uniones `source='sheet'`,
   `scope_id=id`; `tasks-drizzle.ts:197-209` borra otros hijos y la tarea pero no esas filas, y la
   tabla no declara FK al task. Una tarea borrada sigue aportando pares y tiempo a analytics.
4. **Reemplazo de reuniones sin atomicidad.** `meetings.ts:58-100` lee, borra e inserta en una
   transacción con rollback; `meetings-drizzle.ts:42-70` va en autocommit: si falla el segundo INSERT
   quedan borradas las reuniones previas y persistida parte del reemplazo. Aun sin fallo, un lector
   intermedio ve cero reuniones.
5. **Day-stats de planilla sin batch.** `task-sheets.ts:913-931` aplica hasta 500 upserts en un batch
   atómico; `task-sheets-drizzle.ts:759-773` los ejecuta uno por uno sin transacción: un error a mitad
   deja el prefijo aplicado.

*Escrituras condicionales y carreras:*

6. **El backfill evalúa la condición en `SELECT` y escribe por id.** `task-sheets.ts:465-479` la lleva
   en el propio UPDATE; `task-sheets-drizzle.ts:419-443` no: A selecciona una fila legacy, B la
   normaliza, A la sobrescribe con su payload viejo y encima cuenta el `updated`.
7. **`COALESCE` atómico traducido a valores preleídos.** `vacations.ts:433-435` preserva el motivo de
   rechazo vigente cuando el argumento es NULL; `vacations-drizzle.ts:411-422` escribe el motivo leído
   antes, así que una aprobación concurrente puede **borrar un rechazo recién escrito**. Misma
   transformación en `daily-guardia.ts:128-131` vs `daily-guardia-drizzle.ts:97-115`.
8. **Reemplazos de partición sin lock.** `gap-excess-buckets.ts:148-155` y `initiative-metrics.ts:68-90`
   serializan DELETE+upsert en batch; sus pares Drizzle tienen transacción pero **ningún lock de
   partición**: con la partición vacía, A y B borran sin bloquear filas, insertan claves distintas y
   ambas commitean → queda `A ∪ B` en vez del último reemplazo (y por PK si las claves coinciden).
   Es la misma raíz que T5d.
9. **`MAX(position)+1` fuera del INSERT.** `task-assignments.ts:63-68` lo calcula inside;
   `task-assignments-drizzle.ts:35-57` separa SELECT e INSERT sin lock: dos asignaciones leen el mismo
   máximo y persisten la misma posición (el conflicto cubre task/person/date, no posición).
10. **Conflicto de saludo convertido en éxito falso.** `slack-assign-state.ts:28-33` hace INSERT
    normal y el segundo competidor falla por PK; `slack-assign-state-drizzle.ts:30-35` hace
    DO NOTHING, ignora si insertó y devuelve igual `greetedBefore:false`: dos avisos concurrentes
    reportan "primer saludo" y el contador queda en 0.
11. **`getDataVersion` con fórmula distinta.** `tasks.ts:252-264` suma content-version, COUNT y MAX de
    creación y excluye el sync operacional; `tasks-drizzle.ts:256-268` usa MAX de `last_synced_at` y
    omite esos tres. Impacto acotado hoy: `lib/db/read-cache.ts:29` todavía importa el repo libsql.

**No auditado (NO VERIFICADO), por proporcionalidad:** los pares `api-tokens`, `attendance`, `boards`,
`captcha-*`, `holidays`, `notification-prefs`, `notifications`, `people`, `peopleforce`, `rpc-links`,
`seguimiento-prefs`, `slack-person-links`, `task-bank`, `timeoff`, `tracking`, `users`, `vacation-config`;
los nombres `task-bank`, `tracking` y `peopleforce` quedan como candidatos relevantes, no descartados.

### T5e — las 11 divergencias de comportamiento del barrido (más una)

Cinco unidades. En todas el contrato fue el `libsql`, que no se tocó: los cambios viven solo en los
`*-drizzle.ts`.

| Unidad | Commit | Hallazgos | Qué se hizo |
|---|---|---|---|
| T5e-1 | `2d81277` | 1, 2 | La proyección de entregas escribe `first_start_at` y `sum_valid_duration` y mantiene las uniones de `initiative_user_time_days` (mismo fold, mismo predicado `source='supabase'` + `scope_id` + `art_date`, misma transacción). |
| T5e-2 | `32fbddc` | 4, 5 | Reuniones y day-stats de planilla vuelven a tener la unidad atómica del libsql: una transacción para el reemplazo, una por chunk de 500 para los day-stats. |
| T5e-3 | `a5b7f5f` | 6, 7, 10 | La condición de escritura volvió al `WHERE` (backfill de timestamps, con el `updated` contando solo lo que `RETURNING` reporta); `COALESCE`/`CASE` contra la columna viva en vacaciones y daily-guardia; el conflicto de saludo vuelve a propagarse como en libsql. |
| T5e-4 | `7a89ab2` | 8, 9 + reuniones | Advisory lock de scope en los reemplazos de partición (task, iniciativa) y en `MAX(position)+1` (persona+fecha); el de reuniones apareció en T5e-2. Semilla distinta por dominio, un solo lock por transacción. |
| T5e-5 | `00b9323` | 3, 11 + 12 | El borrado de tareas limpia las uniones `source='sheet'` de su task (ninguna FK lo hacía) y `getDataVersion` replica la fórmula del libsql; el pre-chequeo del borrado se reemplazó por `DELETE … RETURNING`, que es el `changes > 0` del libsql. |

Hallazgo 12, que **no estaba en el barrido** y lo encontró la comparación sentencia por sentencia de
T5e-5: el borrado del path Postgres pre-chequeaba con un `SELECT` y devolvía `true` aunque la fila
desapareciera antes del `DELETE`, donde el `libsql` devuelve `false` por `changes>0`.

Dos divergencias que se dejaron **deliberadamente** y quedan documentadas en el código:

- El orden del borrado de tareas difiere: el libsql borra padre→hijos en autocommit, el Drizzle
  hijos→padre dentro de una transacción. El orden del Drizzle es el más seguro (un lector nunca ve la
  tarea sin sus hijos) y ya estaba así.
- `postedAt` del daily-guardia usa `CASE WHEN ${status} = 'posted' THEN ${now} ELSE posted_at END`
  sin cast explícito. Es el mismo patrón que el `libsql`; si en la instancia real Postgres no infiere
  el tipo del parámetro, el fix mínimo es un `::timestamptz` que no cambia el contrato.

**Límite de esta evidencia:** ninguno de estos arreglos se pudo ejercitar contra un Postgres vivo (no
hay runner para el driver `supabase` en la suite: `tests/helpers/db.ts` monta libsql). La equivalencia
está argumentada por construcción contra el contrato `libsql` y por los tripwires estructurales, no por
una prueba de integración. Es el hueco de verificación más grande que queda abierto.

### T4b — paridad de **datos** en Postgres

El DDL no alcanza: `drizzle-kit generate` emite forma, no filas. Y del lado Postgres **no hay backfill de
arranque** (`getDrizzleDb()` solo construye cliente y ORM; los backfills viven en `lib/db/connection.ts`,
que es el camino libsql), así que copiar los datos es la **única** vía para que esos agregados existan en
el otro motor.

| Qué | Resultado |
|---|---|
| `scripts/supabase-slice-05.sql` (nuevo) | Seeds de plantillas de captcha (101), split de ranking (102) y activación de avisos (097), en la convención de los slices 01-04, idempotente y con los tres `UPDATE` condicionados al valor previo al split. |
| Marcadores de 103-106 | **Deliberadamente NO se reproducen**, y el archivo dice por qué: los lee solo el arranque libsql, así que en Postgres nadie actuaría sobre el reset, y escribir `backfill-complete` de antemano sería exactamente la staleness silenciosa que esas migraciones existen para evitar. |
| `scripts/migrate-data-to-supabase.ts` | de **60 a 82 specs** (de 84 tablas; las 2 exclusiones están escritas con motivo: la cola de recompute, efímera, y la tabla de marcadores de agregados). |
| Columnas que faltaban en specs viejos | **8**, todas con dato de negocio. La peor: `initiatives.archived_at` — en el cutover **toda iniciativa archivada se habría leído como activa**. También las dos tolerancias máximas, `tasks.sheet_content_version`, `weekend_polls.extra_date` y las tres de anclaje de `gap_justifications`. |
| Dos hallazgos que no estaban en la lista original | `initiative_delivery_daily` **entera** no tenía spec (no eran "dos columnas"), y `gap_excess_buckets`, `initiative_daily_gap_stats`, `task_hourly_starts` e `initiative_user_metrics` tampoco: son justo lo que lee `/analytics`. |

**Orden de aplicación obligatorio** (el inverso conserva los defaults del seed en vez de las plantillas
reales): DDL de `./drizzle` → slices 01-04 (RLS/PostgREST/GRANTs) → migración de datos → `slice-05`.

### Verificación final del bloque (T5c + T5e + T4b)

Gate medido: `db-driver-boundaries` **7/7**, `sql-namespace-boundaries` **5/5**,
`drizzle-schema-parity` **11/11**, `tsc` **0 errores**, `npm run build` con driver default **y** con
`DB_DRIVER=supabase` **exit 0**, y la suite completa **2114 tests / 2107 pass / 5 fail / 2 skipped**, con
los 5 rojos atribuidos (2 preexistentes de `main` y 3 del flake de proceso de libsql en Windows; ninguno
nuevo). Los 19 repos `*-drizzle` que la rama tocó tienen su hermano libsql **sin modificar**
(`git diff --stat 1c5e9e1 -- <hermano>` vacío en los 19).

La revisión encontró **cuatro divergencias residuales** que se cerraron después (retorno de vacaciones con
cancelación concurrente, atomicidad de los chunks del backfill, borrado de hijos cuando el padre no existe,
y reaplicación del slice sobre plantillas editadas), más un comentario que sobreafirmaba sobre el doble
saludo: el caller atrapa el conflicto y manda un saludo de fallback igual, así que propagarlo da paridad,
no prevención.

**El límite más grande que queda, dicho sin maquillar: nada de esto se ejercitó contra un Postgres vivo.**
La suite no tiene runner para `DB_DRIVER=supabase` (`tests/helpers/db.ts` monta libsql). Toda la paridad de
T5c/T5e está argumentada por construcción contra el contrato libsql y por los tripwires estructurales. Lo
primero que hay que hacer con la instancia real es un smoke de escritura y una comparación de **valores**,
no de conteos.

### T6 — suite, typecheck y build en ambos drivers

| Medición | Resultado |
|---|---|
| `npm test` | 654 suites, **2104 tests / 2095 pass / 7 fail / 2 skipped** |
| `drizzle-schema-parity` / `sql-namespace-boundaries` / `db-driver-boundaries` | **11/11, 5/5, 7/7** |
| `npx tsc --noEmit` | **0 errores** |
| `npm run build` (driver default `libsql`) | **exit 0**, Next 16.3.0 / Turbopack, 5/5 páginas estáticas |
| `npm run build` (`DB_DRIVER=supabase`) | **exit 0**, sin errores de conexión ni prerenderizado de rutas de datos |

Los 7 rojos, atribuidos reintentando cada archivo **en aislamiento** (y con `--test-concurrency=1`
cuando seguía rojo):

| Test | Aislado | Atribución |
|---|---|---|
| `peopleforce-timeline` | 16/13/3 | **preexistente en `main`** (test idéntico, diff vacío) |
| `task-sheets-repair-convergence` | 7/5/1 | **preexistente en `main`** (assert en `:162`; el test no cambió) |
| `employee-late-warning-safety` | 8/8 | **flake de proceso** (muere sin subtest rojo: firma del crash nativo de libsql en Windows) |
| `ingest-jobs` | 12/12 | **flake de proceso** |
| `slack-notifications` | 22/22 | **flake de proceso** (el `ECONNRESET` viene de un mock en `:253`, no de la red) |
| los otros 2 | — | mismo patrón, no se reproducen en aislamiento |

Es decir: **0 rojos nuevos atribuibles a esta feature**, 2 preexistentes de `main` y el resto el flake
nativo documentado. El build no ve nada de esto porque la suite no corre dentro del build.

**Lint (T6b):** los 112 errores son todos la misma falsa positiva — eslint lee `useSupabase()` como hook
de React. No es un defecto funcional y no está en el criterio de aceptación de la sección E, pero deja
la rama sin poder pasar un gate de lint. Hay además 6 warnings preexistentes (4 parámetros `t` sin uso
en `drizzle-schema.ts` y 2 imports sin uso en `lib/services/task-sheets.ts`).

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

## Follow-ups (fuera de alcance de esta feature)

- **El nombre `useSupabase()` de las facades es deuda técnica.** No es un hook de React, pero se
  llama como uno, y por eso hubo que apagar `react-hooks/rules-of-hooks` para
  `lib/db/repos/*-switch.ts` (T6b). La limpieza de raíz es renombrarlo (p. ej. `isSupabaseDriver()`) en
  las ~37 facades **y actualizar el regex del tripwire** en `tests/db-driver-boundaries.test.ts`: hoy
  busca literalmente `useSupabase()`, así que un rename sin tocar el test dejaría el assert de
  "facades unwired" mirando la nada. Va en un cambio propio, no dentro de esta feature.
- **`initiative_delivery_hourly` sin writer.** La migración `105` documenta que la tabla la puebla un
  backfill, pero no se encontró ningún writer/backfill que la llene en `lib/db/` (solo aparece en el
  DDL). Es un posible gap de `main`, no de esta rama: **no se toca acá**. Verificar aparte si la
  tabla es de solo lectura futura o si falta el productor.
- **Backfills de arranque contra Postgres.** `main` los acaba de acotar y gatear off-Vercel
  (`e4839ea`) por un incidente 500 en producción. Con `DB_DRIVER=supabase` no hay evidencia de que
  `lib/db/connection.ts` los corra: `getDrizzleDb()` solo crea el cliente/ORM. El runbook del
  apéndice asume que el deploy Supabase necesita sus marcadores escritos; confirmarlo antes del
  cutover (lo cubre T4b).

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

### F. Estado medido al cerrar esta sesión (T7)

**Lo que quedó listo para que pruebes en paralelo**

- La rama `migrations-supabase` está nivelada con `main` y **compila**: más de una veintena de commits
  sobre el merge (el número exacto se lee con `git log --oneline 1c5e9e1..HEAD`, porque cada commit de
  documentación lo mueve), árbol limpio, **sin push**.
- Los tres tripwires estructurales verdes: forma (11/11), namespace de SQL crudo (5/5) y capa de switch
  (7/7, con 0 cruces no listados y las mismas 16 excepciones justificadas).
- `npm run build` verde con **ambos** drivers.
- Suite sin rojos nuevos: 2114/2107, con los 5 fallos atribuidos (2 de `main`, 3 del flake nativo de libsql
  en Windows).
- Los **19 repos Postgres** que la rama ya tenía, más los 10 que se agregaron, quedaron con la misma
  semántica que su contraparte libsql en los 12 puntos donde divergían, y las 4 divergencias residuales
  que destapó la revisión final.
- La migración de datos cubre **82 de 84** tablas y **607 de 609** columnas mapeadas (las dos que faltan son
  identidades generadas por Postgres: nombrarlas rompería el INSERT).

**Los cinco pasos del runbook, en orden**

1. `npx drizzle-kit migrate` con `SUPABASE_DB_URL_DIRECT` → crea el schema `tracker` y las tablas.
2. Slices `01` a `04` a mano en el SQL Editor (RLS, PostgREST, GRANTs).
3. `scripts/migrate-data-to-supabase.ts` → copia los datos de Turso.
4. `scripts/supabase-slice-05.sql` a mano → los seeds y la activación que el DDL no lleva.
5. Dos deploys con **dos workers** (uno por driver) y **un dueño de la escritura decidido antes de empezar**.

**Riesgos que no están cerrados**

- **Nada se probó contra Postgres vivo** (arriba). Es el riesgo número uno, y es de verificación, no de código.
- **PK `TEXT` nullable en SQLite → `NOT NULL` en Postgres** (8 tablas): si en producción existieran filas con
  PK `NULL`, la migración las rechaza. No hay evidencia de que existan; **chequearlo antes del cutover**.
- **Dos workers sí o sí.** Si el web apunta a Supabase y el worker sigue en Turso, el web escribe Postgres y
  el worker SQLite: split-brain, y del lado del worker no hay tripwire.
- **`DB_DRIVER` desconocido tira excepción a propósito**: verificar la variable antes de cada deploy.
- El override de eslint para `lib/db/repos/*-switch.ts` y el nombre `useSupabase()` quedan como deuda
  (ver Follow-ups).
- `initiative_delivery_hourly` no tiene writer conocido en `lib/db/` (posible gap de `main`, ver Follow-ups).

---

# Ronda 2 — merge de `main` (113 commits desde `e4839ea`)

## Qué entró

`git merge main` sobre `8e3ffe4`: **294 archivos**, **23 hunks de conflicto en 14 archivos**. Igual que en
la ronda 1, ningún conflicto fue de fondo: la rama había cambiado el especificador de import a los facades
y `main` reescribió esas mismas zonas con features nuevas (captcha-celula, exclusive-times, times por
iniciativa, carga manual, apercibimientos, wordle, IP intel, desactivación de licencias PF).

## Cómo se resolvió

- **Facades donde ya existían**: `people`, `users`, `members`, `attendance`, `task-sheets`, `initiatives`,
  `meetings`, `peopleforce`, `timeoff`, `login-logs`, `daily-guardia`, `employee-late-warnings`,
  `gap-justifications` y `@/lib/db/query-switch`.
- **Cuatro funciones se portaron a Drizzle** para no abrir cruces nuevos en dominios ya migrados:
  `updateIpIntel` (migración 108), el dominio `peopleforce_leave_cancellations` (107:
  `getPeopleForceLeaveById`, `listCancelledPfLeaveIds`, `cancelPeopleForceLeave`,
  `reactivatePeopleForceLeave`), `recomputeInitiativeGapStatsForDates` (cruce de schemas, con la misma
  cobertura por usuario-día y una transacción por corrida) y `exclude/restoreEmployeeLateDayForJustification`.
- **`drizzle/0003_abnormal_mysterio.sql`** generado con `drizzle-kit generate` (nunca escrito a mano):
  tabla `peopleforce_leave_cancellations` + las 11 columnas `ip_*` de `login_logs`.
- **Worker**: el shell quedó en el registro (`lib/services/sync-jobs.ts`). `main` traía tres pasos nuevos y
  se portaron al registro en vez de re-inlinearlos: `bache-acc` (tick, 15 min), `manual-loads` (timer de
  30 s **sin** ventana laboral) y `captcha` con backoff 429 sobre un timer de 60 s.
- **Dominios de `main` sin port, crudos a propósito** (misma regla que T1): `manual-loads`,
  `attendance-justifications`, `reprimands`, `captcha-celula`, `captcha-public`, `exclusive-times`,
  `bache-accumulated` y `wordle`.

## Estado medido

| Medición | Resultado |
|---|---|
| `npx tsc --noEmit` | **0 errores** |
| `npm test` | **2614 tests**; 7 archivos rojos |
| `drizzle-schema-parity` | rojo: 9 tablas y varias columnas de 107–118 fuera del schema Postgres |
| `sql-namespace-boundaries` | rojo: las mismas 9 tablas referenciadas por SQL crudo en `main` |
| `db-driver-boundaries` | rojo: **29 cruces nuevos**, todos de dominios de `main` sin facade |
| `bache-cross-surface-parity` | **23/23 en aislamiento** (flake bajo carga) |
| `ingest-jobs` | **12/12 en aislamiento** (flake de proceso) |
| `slack-notifications`, `task-sheets-repair-convergence` | rojos también con los tests **idénticos a `main`** |

Los tres tripwires estructurales quedan rojos por el **gap de paridad**, no por la resolución del merge:
el árbol compila y no se abrió ningún cruce en un dominio que ya tuviera facade.

## Pendiente (ronda 2 de paridad)

- Portar **107–118** a `drizzle-schema.ts` + `drizzle-kit generate`: `attendance_justifications`,
  `manual_load_profiles`, `manual_task_loads`, `reprimands`, las 7 de wordle (`attempts`, `daily_words`,
  `hints`, `plays`, `events`, `players`, `league_meta`), las 6 columnas de `initiative_user_time_days`
  (114/116), las 3 de `reprimands` (118) y los índices de 115.
- Repos Drizzle + facades de `manual-loads`, `attendance-justifications` y `reprimands`; decidir qué pasa
  con `wordle`, que hoy abre su propia base por `lib/db/connection`.
- Enrutar los 29 cruces y ampliar `scripts/migrate-data-to-supabase.ts` con las tablas nuevas.

---

# Ronda 2 — ejecución (ORM + producción)

## Specs

- **S1** `tests/drizzle-schema-parity.test.ts` verde: toda tabla/columna que existe en SQLite existe
  en `lib/db/drizzle-schema.ts` con la misma nulabilidad, y `TABLE_NAMES` coincide con lo declarado.
- **S2** `tests/sql-namespace-boundaries.test.ts` verde: ninguna tabla usada por SQL crudo queda fuera
  del schema Postgres.
- **S3** `tests/db-driver-boundaries.test.ts` verde: **0 cruces nuevos** y **0 facades sin cablear**;
  las 16 excepciones justificadas (`shared-symbol`/`libsql-infra`) siguen siendo las mismas.
- **S4** Con `DB_DRIVER` sin setear o `libsql` el comportamiento es idéntico: los facades delegan en el
  repo original y los repos `*-drizzle` no los importa ningún camino vivo salvo el switch.
- **S5** Toda función que un consumidor importe de un dominio migrado existe en su `*-switch` con rama
  `useSupabase()` y contraparte Drizzle real (nada de fallbacks silenciosos a libsql).
- **S6** `npx tsc --noEmit` 0 errores; `npm run build` exit 0 con driver default y con
  `DB_DRIVER=supabase`; suite sin rojos nuevos respecto de `main`.
- **S7** `scripts/migrate-data-to-supabase.ts` cubre las tablas nuevas (specs de columnas reales).
- **S8** Buenas prácticas Postgres: índices que cubren los read paths reales, índices parciales para las
  colas de backfill y para la baja lógica, y ninguna consulta nueva que dependa de scans completos.

## Tasks

- [x] **T1** Portar 109–118 a `lib/db/drizzle-schema.ts` (+ `TABLE_NAMES`) y regenerar `drizzle/`
      con `drizzle-kit generate`; `drizzle-schema-parity` y `sql-namespace-boundaries` verdes.
- [x] **T2** `attendance-justifications`: repo Drizzle + facade; rutear `lib/services/attendance.ts` y
      `lib/services/pm-dashboard.ts`.
- [x] **T3** `reprimands`: repo Drizzle + facade; rutear `lib/services/reprimands.ts`.
- [x] **T4** `manual-loads`: repo Drizzle (perfiles + cargas + outbox con claim atómico) + facade;
      rutear las 5 superficies.
- [x] **T5** `wordle`: portar store/league/ranking a Drizzle + facade; `lib/wordle/db.ts` deja de
      importar el engine libsql directo.
- [x] **T6** Rutear los cruces restantes (analytics scope, pm-dashboard-core, captcha-celula,
      captcha-public, bache-accumulated, exclusive-times).
- [x] **T7** Specs de datos para las tablas nuevas + revisión de índices/RLS con las reglas de
      Supabase Postgres.
- [x] **T8** Verificación completa (tripwires, tsc, build ambos drivers, suite) y cierre del documento.

## Evidencia (ronda 2)

| Medición | Resultado |
|---|---|
| `drizzle-schema-parity` | **11/11** (9 tablas + 6 columnas nuevas; `TABLE_NAMES` en sync) |
| `sql-namespace-boundaries` | **5/5** |
| `db-driver-boundaries` | **7/7** — 16 excepciones justificadas, **0 cruces nuevos**, **0 facades sin cablear** |
| `npx tsc --noEmit` | **0 errores** |
| `npm run build` (driver default y `DB_DRIVER=supabase`) | **exit 0** en los dos |
| `npx eslint` sobre los archivos tocados | **0 errores** |
| `tests/wordle-*.test.ts` | **163/163** |
| Suite completa | rojos solo los 3 ya atribuidos: `ingest-jobs` (12/12 aislado), `slack-notifications` y `task-sheets-repair-convergence` (tests idénticos a `main`) |
| `drizzle-kit generate` (2ª corrida) | `No schema changes, nothing to migrate` → **drift 0** |

Decisiones de paridad que valen la pena registrar:

- **`attendance_justifications`**: el create (anular previa + insertar) va en **una transacción** con
  advisory lock por (member, día, kind). libsql dependía del escritor serializado de SQLite; Postgres no.
- **`manual_task_loads`**: el claim del outbox usa `FOR UPDATE SKIP LOCKED` dentro de la transacción
  (candidato + UPDATE de propiedad), en vez del SELECT + UPDATE condicional del libsql.
- **`reprimands`**: índice **parcial** `WHERE deleted_at IS NULL` para la lista activa (118).
- **`initiative_user_time_days`**: índices parciales de las colas de backfill de 114/116
  (`WHERE net_seconds IS NULL` / `net_effective_seconds IS NULL`), y el repo de sheet ahora **persiste**
  `net_seconds`/`net_intervals_json` (antes los descartaba: la columna quedaba NULL en Postgres).
- **`wordle`**: `getWordleDb()` devuelve `null` bajo Supabase, así que el deploy Postgres **no abre
  Turso**; el seed del calendario de palabras corre en los dos motores.
- **Datos**: el script de migración cubre las 11 tablas nuevas. `events` queda excluida con motivo
  escrito (nadie la escribe y su PK es identity); el slice 04 habilita RLS en las 12 tablas nuevas.
- **Riesgo residual documentado**: `isDatedWord` compara `UPPER(word)`; SQLite solo mayusculiza ASCII,
  Postgres respeta el locale. Para palabras con Ñ el path Postgres acepta y el libsql no (bug
  preexistente del libsql, no una regresión).

## Ensayo local del cutover (sin tocar producción)

Cluster **descartable** (PostgreSQL 17.5, `initdb -A trust` en `%TEMP%`, puerto 55432). Nunca se tocó
el Supabase de producción: la instancia es local y se borra al terminar.

Dos defectos del camino de cutover que aparecieron recién acá (nada de esto lo ve la suite, que corre
en libsql):

1. **`drizzle-kit migrate` abortaba en una base limpia.** El config pone
   `migrations.schema: "tracker"`, así que drizzle-kit crea ese schema (y el ledger) **antes** de
   aplicar, y el `CREATE SCHEMA "tracker"` de `0000` fallaba con `42P06`. Pasa a
   `CREATE SCHEMA IF NOT EXISTS`, que además mantiene el archivo aplicable con `psql -f`.
2. **El cliente no podía hablar con un Postgres sin TLS.** `ssl: "require"` fijo devolvía
   `ECONNRESET` (el server registra "paquete de inicio de largo incorrecto"). Se agregó
   `SUPABASE_DB_SSL` (`require` | `prefer` | `disable`, **default `require`**) validado como
   `DB_DRIVER`: un typo tira excepción, no baja el transporte en silencio.

Orden del runbook confirmado en el ensayo: DDL (`drizzle-kit migrate`) → slices 01 a 04 (RLS/PostgREST/
GRANTs) → copia de datos → **slice 05 al final** (siembra los datos que el DDL no lleva y debe pisar lo
copiado, no al revés).

### Hallazgos del ensayo (todos corregidos)

| Síntoma | Causa | Fix |
|---|---|---|
| `drizzle-kit migrate` aborta en base limpia | el ledger (`migrations.schema: "tracker"`) crea el schema antes; `CREATE SCHEMA` de 0000 → 42P06 | `IF NOT EXISTS` |
| `ECONNRESET` al conectar | `ssl: "require"` fijo, sin TLS local | `SUPABASE_DB_SSL` (`require`/`prefer`/`disable`) |
| 5 checks de `verify-drizzle-repos` en rojo | el driver heredaba el TZ del **servidor** y devolvía `...-03` en vez de ISO UTC | `timezone: "UTC"` en el startup packet |
| copia de `initiative_deliveries` fallaba | `event_id` llega a **4.5e15**; era `integer` (int4) | `bigint` (int8) + migración 0005 |
| copia de `sum_valid_duration` / `bache_seconds` fallaba | SQLite guarda REAL en columnas INTEGER; Postgres las rechaza | `int0()` (redondeo explícito en la copia) |
| `captcha_bot_templates` quedaba en 11 en vez de 9 | el seed de slice-05 usa ids fijos y el instance real trae ids de la UI | seed solo si la tabla está **vacía** |
| el script de datos decía "Failed query" sin motivo | el driver pone el motivo en `cause` | se imprime `cause` |
| reanudar tras una corrida abortada daba falso FAIL | la paridad asumía tabla vacía | acepta `after === sqlite` |
| `verify-drizzle-tables` reportaba 0 tablas | consultaba `public` (script previo a la decisión de namespace) | consulta `tracker` |
| `verify-query-switch-parity` SS1 | int8 vuelve como string en SQL crudo | probe castea a texto |

### Resultado verificado en local (PostgreSQL 17.5, datos reales de `data/tracker.db`)

| Medición | Resultado |
|---|---|
| `drizzle-kit migrate` + slices 01-05 | **OK** (97 tablas, 5 migraciones en el ledger) |
| `migrate-data-to-supabase.ts` | **90 tablas, 0 fallas** — 649.560 deliveries, 3.859 stats, 11 tablas nuevas incluidas |
| `verify-drizzle-repos` | **251/251 PASS** |
| `verify-query-switch-parity` | **37/37 PASS** |
| `verify-drizzle-tables` | **PASS** (97 tablas) |
| `verify-cutover-smoke` | **13/13 PASS** |
| `verify-drizzle-write-cas` | **14/14 PASS** |
| `verify-driver-switch` | **PASS** |
| tripwires (`parity` / `sql-namespace` / `db-driver`) | **verdes** |

## Harness diferencial de comportamiento (paso 1 de la puesta en producción)

`scripts/verify-behavior-parity.ts` corre las **mismas** funciones de solo lectura por los **dos**
drivers sobre bases con los mismos datos, y compara la salida valor por valor:

| Superficie | Función |
|---|---|
| Baches del rango | `loadBachesOverview(desde, hasta, [celula])` |
| Reporte de seguimiento | `getCelulaRangeReport(celula, desde, hasta, schemaId)` |
| Timeline de un día | `getMemberDayTimeline(supervisor, artDate, schemaId, memberId)` |
| Tiempo neto/efectivo por persona | `getUserTimes({ memberId, range })` |
| Tiempo exclusivo (sin doble conteo) | `getExclusiveDailyTimes({ range })` |
| Ventanas de bache del PM (con justificaciones) | `getBacheWindowsCore(taskId, memberId, desde, hasta, viewer, personId)` |

Por qué dos procesos: el driver es global al proceso (el switch cachea clientes en `globalThis`), así
que cambiarlo en caliente probaría el cache, no el driver. El padre descubre los parámetros una vez
(desde el libsql, la fuente de verdad), lanza un hijo por driver y diffea.

Detalles que lo hacen confiable: comparación numérica con tolerancia (default 0.001 s, porque los
segundos son flotantes), serialización estable (claves ordenadas, `Map`/`Set` normalizados), y los
campos que se generan **en runtime** (`calculadoEn`) se marcan como volátiles: no se comparan porque
no vienen de la base. `--self-check` corre libsql dos veces para probar que el harness es determinista
(verificado: PASS).

### Resultado (datos reales, tres rangos)

`PASS` en `2026-09-01..05`, `2026-10-20..24` y `2026-10-27..31`: las seis superficies coinciden.

Encontró **dos divergencias reales** que ningún test veía, ambas corregidas:

1. **`preloadRpcMatchesDrizzle` no completaba el nombre real** desde `initiative_deliveries`. Los
   llamadores de baches y tiempos exclusivos pasan `rpcFullName: null`, así que sin ese paso el usuario
   quedaba `unlinked`: su identidad canónica (`user:ext_x`) se separaba de las filas de planilla del
   mismo (`person:<id>`), y `usuarioKey` caía al `memberId`. **538 de 728 filas** de
   `getExclusiveDailyTimes` salían distintas. Ahora el matcher replica el paso que tenía el libsql.
2. **El watermark `datosHasta` comparaba texto crudo** de `computed_at`: microsegundos `+00:00` en
   libsql, milisegundos `Z` en Postgres. Eso cambiaba el `snapshotId` (hash del snapshot). Ahora
   compara el instante ISO y el id coincide.

Después de ambas correcciones el harness da **0 diferencias** en los tres rangos.

### Paso 2 — smoke de wordle contra Postgres

`scripts/verify-wordle.ts` juega un día sintético completo por el **entry point real**
(`getWordleDb`, el mismo que usan las rutas y las acciones de admin) y limpia todo lo que crea
(fecha `2099-01-02`, email `smk-wordle@probe.local`):

```
getWordleDb resolves · getLeagueSettings · upsertDailyWord · getDailyWordByDate · isDatedWord
getPlay · getAttempt (con solution del JOIN) · hasHint · getTotals · listDailyLeaderboard
deleteDayPlays · cleanup
```
Resultado: **12/12 PASS** en `DB_DRIVER=supabase`. Es el dominio que no tenía ninguna verificación.

### Paso 3 — smoke del worker contra Postgres

`npx tsx scripts/sync-worker.ts --once` con `DB_DRIVER=supabase` y **sin credenciales de Turso**:
arranca, corre el registro completo de jobs contra Postgres (sync, supabase, rollover, meetings,
holidays, peopleforce, weekend, parte diario, ingest, cargas manuales) y termina con
`--once: terminado`, exit 0. Los jobs sin credenciales externas se saltean con log explícito
(`skip (sin PEOPLEFORCE_API_KEY)`, `daily-guardia: error (missing SLACK_BOT_TOKEN)`), que es el
comportamiento documentado.

Esto destapó un **bloqueo de despliegue**: el worker exigía `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN`
**siempre**, así que un deploy con `DB_DRIVER=supabase` no podía ni arrancar. Ahora valida las
credenciales del driver que realmente usa, y loguea cuál es.

## Migración de datos 1:1 (verificada por contenido)

La copia (`scripts/migrate-data-to-supabase.ts`) ahora:
- **Lee de producción** cuando `TURSO_DATABASE_URL` está seteada (solo lectura; nunca escribe en Turso);
  si no, usa la réplica local `data/tracker.db`.
- **Carga en bloque**: una transacción por tabla, chunks de 1000 filas y `synchronous_commit=off`
  durante esa transacción. Una tabla que falla se revierte entera.
- No redondea: `bache_seconds` y `sum_valid_duration` pasaron a `double precision` (migración `0006`),
  porque el fold produce fracciones y la columna `integer` **las rechazaba también en escritura** — no
  era solo un problema de la copia.

La prueba de fidelidad es `scripts/verify-data-parity.ts`: lee **todas** las filas de los dos lados,
canonicaliza con la misma función y compara dos checksums conmutativos de 64 bits por tabla (conteo +
contenido, independiente del orden). Reglas de canonicalización: números a 6 decimales (float8 vs
REAL), bigint como número (postgres.js lo devuelve string), timestamps sin zona interpretados como UTC,
fechas solas comparadas como día, y **columnas identity excluidas** (`deliveries.seq`, `task_sheet_rows.id`:
Postgres las regenera).

Resultado en el ensayo: **PASS 94/94**, con tres avisos honestos:

```
WARN tracking_records: el origen tiene `focus`, `next_follow_up_date` que el schema no declara (no se copian)
WARN tracking_tasks:   el origen tiene `due_date`, `owner`, `status` que el schema no declara (no se copian)
WARN initiative_deliveries: el destino tiene `seq` sin origen (identity, se regenera)
```
Los cinco campos de `tracking_*` son **drift de producción**: existen en la base real pero ninguna
migración ni tipo del código los declara, y nada los lee. Se pierden, y queda escrito.

La verificación por contenido encontró **cuatro huecos reales** en la copia, todos corregidos:
`login_logs` no llevaba las 11 columnas `ip_*` (108), e `initiative_user_time_days` no llevaba las 6 de
net/effective (114/116) — o sea que el histórico de riesgo de IP y los tiempos netos llegaban vacíos.








## Log

- **L2 (2026-11-02)** Pedido del usuario: migrar todo al ORM y dejar la rama potable para producción,
  optimizada, cubriendo aristas y con buenas prácticas de Supabase.

