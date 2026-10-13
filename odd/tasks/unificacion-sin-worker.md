# Feature: Unificación en Next.js + Supabase, sin worker

## Objective

Que el sistema corra con **un solo stack** — Next.js contra Supabase — sin el proceso
`scripts/sync-worker.ts`. El trabajo que hoy hace el daemon (ticks, drenadores, jobs de horario fijo)
pasa a ser un conjunto de **tareas acotadas y reanudables** disparadas por un scheduler dentro de
Supabase.

Se construye sobre `supabase-parity-main` (cerrada): esa feature dejó el motor Postgres con paridad
funcional contra libsql, los tripwires verdes y el runbook de datos. Esta feature **quita el proceso**,
no el motor.

## Problem

1. **El worker es un daemon, y el daemon es lo único que sostiene varias responsabilidades.** Corre un
   tick cada 5 min con ventanas horarias y **locks en memoria** (`sync-worker.ts:560-578`,
   `ingest-intake.ts:441-481`), y drena **"hasta vaciar"** sin techo. Un runtime serverless no existe
   entre invocaciones: sin locks durables y sin presupuesto por invocación, esos carriles no se pueden
   mudar tal cual.
2. **Varias responsabilidades quedan huérfanas sin él.** Verificado en el mapa: la cola de ingesta, la
   de recompute, el reclaim, los scans de Slack, el detector de baches de Supabase y "en reunión ahora"
   **no tienen otro consumidor**. La UI seguiría *encolando* trabajo que nadie ejecuta.
3. **El riesgo #1 del plan paralelo desaparece si hay un solo motor.** Con dos deploys escribiendo en
   dos bases, el web podía quedar en Postgres y el worker en SQLite (split-brain, sin tripwire del lado
   del worker). Unificando, por construcción no puede pasar.
4. **Ataduras al motor viejo.** `sync-worker.ts:650` exige `TURSO_*` **incluso con driver Supabase**, e
   importa repos de miembros en crudo.

## Decisiones tomadas por el usuario

| Decisión | Elegido | Consecuencia |
|---|---|---|
| Turso/libsql | **Mantener el switch como rollback**, borrarlo después | La rama queda de un solo motor en la práctica, pero con vuelta atrás mientras el path Drizzle no se haya ejecutado nunca. El borrado de los ~38 repos libsql es un commit mecánico **posterior** a validar Supabase. |
| Scheduler | **Supabase `pg_cron` + `pg_net`** | Vive junto a los datos y no depende del plan de Vercel. **Ojo:** `pg_net` dispara y olvida, así que el cron **no puede detectar solape** — el anti-solape tiene que ser durable, en la base. |
| Trabajo pesado de una vez | **One-offs a mano desde script** | Full-history RPC, backfills históricos y migración de datos no se automatizan. |
| Ingesta de planilla | **Directo a Next** (`/api/ingest/sheets`, que ya inserta y encola el recompute) | El cron drena el recompute. **Cambia el contrato del ACK en los `.gs`.** |

## Scope

**In:** extraer los carriles del worker a servicios reutilizables; presupuesto por invocación y
reanudabilidad en los drenadores; locks durables; endpoints de job acotados; slice de Supabase con
`pg_cron` + `pg_net` y sus cadencias; apuntar los Apps Script a Next y adaptar el ACK; retirar el
daemon conservando un CLI para one-offs; trocear el backfill que todavía lee todo.

**Out:**
- Borrar el switch y los repos libsql (decisión: después de validar).
- **Soketi / realtime de guardias**: es un **segundo proceso** además del worker
  (`/api/guardias/realtime-auth`, `/realtime-config`). Si el objetivo es "un solo stack", entra en la
  cuenta, pero **no está decidido**. Queda como ítem abierto, no se toca acá.
- Cambiar lógica de negocio: esto es reubicar *cuándo y dónde* corre el trabajo, no *qué* hace.
- Deploy y cutover.

## Constraints

- **`backfill-initiative-metrics.ts:42-47` todavía lee TODAS las entregas**: es la misma forma del
  incidente de 500 (19 MB). Tiene que quedar troceado **antes** de que algo lo dispare cerca de una
  función. No se puede asumir que "ya está arreglado" como los otros backfills.
- El comportamiento con `DB_DRIVER=libsql` no cambia en ningún paso de esta feature (sigue siendo el
  rollback).
- Los endpoints de cron van protegidos por `CRON_SECRET` y con `maxDuration` explícito: hoy
  `vercel.json` no declara ninguno.
- Nada de secretos en la base en texto plano si se puede evitar: el secreto del cron se lee por
  `current_setting`, no de una tabla.
- Sin `git push`.

## Tasks

- [x] **U1** Auditar el tick y los endpoints de cron existentes (ver evidencia U1).
- [x] **U2a** Crear el registro de jobs (nombre, `isDue`, `run(presupuesto)`) y mover los 11 pasos del
      tick, dejando el daemon como un loop sobre el registro. El path libsql queda idéntico: mismas
      ventanas, mismo orden, mismo `try/catch` por paso. **Hecha** (`844e5ec`).
- [x] **U2b** Mover al registro los timers independientes (ingesta, parte diario, bot de captcha,
      pendientes, ranking). **Hecha** — sin cambiar la concurrencia (ver evidencia U2b).
- [ ] **U3** Presupuesto por invocación y **seguridad al corte**. Con cron, cortar a la mitad deja de ser
      la excepción y pasa a ser lo normal, así que cada lugar que hoy no es crash-safe se vuelve un bug
      de datos. **Orden deliberado: primero U3a (hacer seguro el corte), después U3b (introducir el
      corte con presupuesto).** Al revés se mete la pérdida antes de tener la red.
- [x] **U3a-1** Cadena de planilla: el `INSERT` de filas y su encolado de recompute **no son atómicos**
      (`sheets-ingest.ts:554-571`, y el reenvío de duplicados **no encola**), y el `DELETE` de la cola
      **no compara `requested_at`** (`task-recompute-queue-drizzle.ts:95-105`), así que puede borrar una
      fecha reencolada mientras calculaba. **Hecha** (ver evidencia U3a-1).
- [x] **U3a-2** Derivados de datos: el rollover **archiva antes de insertar** el reemplazo
      (`task-sheets.ts:5065-5077`) y el calendar **persiste los eventos antes** de recalcular, así que
      un corte pierde `changedPersonIds` (`google-meetings.ts:106,143`). **Hecha** (`283aa2e`).
- [x] **U3a-1b** Cerrar el mismo agujero de `requested_at` en el repo libsql de la cola: libsql **sigue
      siendo el driver default** hasta el cutover, así que no era teórico, y el re-encolado del calendar
      solo sirve si sobrevive a una limpieza concurrente. **Hecha** (`526e28d`).
- [x] **U3a-3** Avisos externos: el ranking **reserva el slot antes de enviar**
      (`captcha-slack-bot.ts:265-266`) y el parte diario y los pendientes **postean antes de marcar**, así
      que un corte los duplica o los deja irrecuperables. **Hecha** (ver evidencia U3a-3).
- [x] **U3b-1** Presupuesto en los dos drenadores (ingesta por carril y recompute) y en el pull de
      planillas: **Hecha** (`fce5c8a`).
- [x] **U3b-2** Presupuesto en las colecciones sin cola propia (calendar por persona, baches por célula):
      **Hecha** (`b95f8ee`).

**Residuos de equidad que deja U3b, y que U5 tiene que tener en cuenta al elegir los presupuestos:**
(a) el recompute recorre las tareas en orden de `taskId`, así que una tarea con llegada continua de
fechas sucias puede monopolizar; (b) el calendar y los baches **no tienen marcador de staleness por
unidad** (el `google_calendar_linked_at` es la fecha de vinculación, no de refresh, y la detección de
baches es stateless sobre hoy), así que con un presupuesto chico se visita siempre el mismo prefijo y la
equidad depende de que el barrido avance. Nada se pierde en ninguno de los dos: lo que no se procesa
queda pendiente o se vuelve a visitar. Verificación de U3b-2: `tsc` 0, tripwires 23/23 y 299/299 de los
dominios de meetings y baches.
- [x] **U4a** Los dos claims que no excluían (`141ce0d`): la cola manual de guardias toma la propiedad
      del resultado del `UPDATE` condicional **en los dos motores**, y el parte diario pasa a tener
      **dueño único** con el contrato del claim ensanchado a `DailyGuardiaPost | undefined`
      (tambien en libsql) y el consumidor dejando de publicar una fila que no reclamó.
- [x] **U4b** **Cerrar la regresión que dejó U4a, con la lease del parte diario.** **Hecha** (ver
      evidencia U4b).
      `existing ?? claim(...)` se fue también el accidente que recuperaba un parte cuyo proceso murió
      **entre reclamar y publicar**: hoy esa caída **pierde el día** en vez de duplicarlo, y el atajo
      viejo lo recuperaba. El arreglo es una lease de claim, y necesita **una columna que el schema no
      tiene**: `daily_guardia_posts.posting_at` (timestamptz nullable), escrita **en el propio INSERT**
      y renovada al reclamar, con la regla de retoma "abandonada si la lease venció". No sirve reusar
      `created_at`: la fila puede crearse mucho antes de la corrida de las 08:59 (la reserva del parte),
      así que no marca cuándo se reclamó. Incluye: schema en los dos motores, las dos migraciones, el
      spec de migración de datos (el checker exige toda columna real mapeada) y el `CHECK` intacto.
- [ ] **U4c** Locks durables por job, para que el solape de invocaciones no ejecute trabajo de más, más
      las dos carreras que U3a-3 destapó: el lease del ranking **no excluye solape** (dos invocaciones
      pueden leer el mismo slot vencido y publicar las dos) y `pending_above` es un booleano **sin dueño**
      (dos polls concurrentes leen `false` y postean los dos). Decidir el mecanismo con evidencia:
      `pg_try_advisory_lock` sobre una conexión reservada cuesta un slot del pool (hay un tope de
      conexiones por instancia), y una tabla de locks es durable pero es schema nuevo. Preferí reusar lo
      que ya existe (el claim con `running` + reclaim de `ingest_jobs`) y, si hace falta schema, PARAR y
      reportar la forma exacta en vez de agregarlo.
- [ ] **U5** Endpoints de job acotados, con presupuesto y `maxDuration`, protegidos por `CRON_SECRET`.
- [ ] **U6** Slice de Supabase con `pg_cron` + `pg_net`: extensiones, secreto por `ALTER DATABASE`, y
      una entrada de cron por job con su cadencia (incluidos los de horario fijo: parte diario desde
      08:59, ranking captcha 11:15/17:00 y sábado 12:00, encuestas Slack). Idempotente.
- [ ] **U7** Apuntar los Apps Script a `/api/ingest/sheets` y adaptar el ACK al contrato nuevo.
      Ojo con el CRLF de los `.gs`.
- [ ] **U8** Retirar el daemon: sacar el loop, conservar el CLI de one-offs, y sacar la exigencia de
      `TURSO_*` y los imports crudos.
- [ ] **U9** Trocear `backfill-initiative-metrics` por partición, con el patrón de los backfills
      bounded de `main`.
- [ ] **U10** Verificación: suite, `tsc`, build, los `verify-*` contra instancia real, y el gate de RDD.

## Evidence

### U1 — auditoría del tick, los endpoints y la descomposición

**Hallazgo estructural 1: `/api/cron/sync` corre 1 de los 11 pasos del tick.**Los cuatro endpoints que
existen (`sync`, `rollover`, `holidays`, `peopleforce`) cubren el paso 1 (pull de planillas), el
rollover, feriados y PeopleForce. Los otros siete (iniciativas por RPC, baches de plataforma, calendar,
captcha, "en reunión ahora", encuestas de Slack y cola de guardias) **no tienen endpoint** y hay que
crearlos, más los cinco timers. Ninguno de los cuatro declara `maxDuration`.

**Hallazgo estructural 2 (el que cambia el plan): con cron, cortar a la mitad es lo normal, no la
excepción.** Hoy el daemon itera hasta terminar; con invocaciones acotadas, cada job se corta por
diseño. Todo lugar que no sea crash-safe deja de ser un caso raro y pasa a ser pérdida o duplicación de
trabajo, en el camino normal. Los seis puntos concretos están en U3.

**Hallazgo 3: dos exclusiones que no excluyen.** La cola manual de guardias relee `running` sin
verificar quién ganó el `UPDATE` (`weekend-drizzle:790-795`) y el parte diario entrega la misma fila a
ambos callers (`daily-guardia-drizzle:53-80`). Se van a notar más con invocaciones concurrentes (U4).

**Dato a confirmar con el usuario:** `isWorkDay` (`lib/domain/date.ts:56,171-190`) **incluye sábado y
domingo**, así que el rollover de objetivos diarios corre también los fines de semana, aunque sus propios
comentarios digan lo contrario. No lo toco: puede ser lo correcto (hay actividad de finde) con el
comentario viejo, o al revés. **Necesita tu lectura.**

**Descomposición propuesta** (presupuestos propuestos, no medidos; cada corte preserva checkpoint):

| Job | Cadencia | Presupuesto | Lock durable / dependencia | Endpoint |
|---|---|---|---|---|
| ingest-drain + reclaim | 1 min continuo | 3 jobs / 30 s | por planilla (claims ya existen) | Nuevo |
| recompute | 1 min | 1 tarea-fecha / 45 s | por tarea + generación; después de inserts/Calendar | Nuevo |
| sheets-pull | 5 min laboral | 1 tarea / 120 s | por tarea; encola recompute durable | Adaptar `sync` |
| rpc-incremental | 5 min laboral | 1 schema, 2 ventanas / 75 s | por schema; **prohibir fallback full automático** | Nuevo |
| baches plataforma | 15 min laboral | 1 célula / 45 s | por célula; requiere Sheets/RPC frescos | Nuevo |
| rollover | diario desde 09 ART | 20 objetivos / 30 s | por objetivo; archive+create atómicos | Adaptar `rollover` |
| calendar | 20 min laboral | 1 persona / 30 s | por persona; encola recompute atómico | Nuevo |
| meetings-now | 5 min laboral | lote 30 s | dedupe en BD; Calendar fresco | Nuevo |
| captcha-sync | 10 min laboral | 75 s | por día | Nuevo |
| holidays / PeopleForce | diario | 30 / 60 s | por job; snapshot completo de PF | Adaptar los existentes |
| weekend-scan | slots del tick | 1 poll / 45 s | por poll; timeout y persistencia juntos | Nuevo |
| weekend-manual | 1 min continuo | 1 pedido / 45 s | claim con dueño + reclaim; outbox para el post | Nuevo |
| parte-diario | 1 min desde 08:59 L-V | 1 fecha / 30 s | por fecha; outbox | Nuevo |
| captcha-pending | 2 min en ventana | 45 s | edge/config; outbox | Nuevo |
| captcha-ranking | cortes configurados + gracia | 90 s | slot recuperable; sync fresco adentro | Nuevo |
| full-history / backfills | **manual** | **no acotable tal cual** | fuera del cron | CLI |

Orden que **no** se puede romper al partirlo: ingestar → encolar → recomputar; calendar → recompute →
meetings-now; sheets+iniciativas → baches (si corre antes, alerta falsa); completed fresco → ranking.

### U2a/U2b — el registro de jobs

`lib/services/sync-jobs.ts` declara cada unidad como `SyncJob { name, isDue(ctx), run(ctx) }`:
**11 jobs de tick** (`sync`, `supabase`, `supa-gaps`, `rollover`, `meetings`, `captcha`,
`meetings-now`, `holidays`, `peopleforce`, `weekend-poll`, `weekend-queue`) más
**4 de timer** (`ingest` 15 s, `daily-guardia` 60 s, `captcha-pending`, `captcha-ranking`) y un
`runSyncJobByName(name, now)` para invocar uno solo por nombre, que es lo que va a usar el cron.

El daemon quedó como un loop sobre el registro más **un `setInterval` por timer, en paralelo al tick,
igual que antes**: los cuerpos se movieron, la concurrencia no. El estado de módulo viajó con su lane
(los diez flags de cadencia más `ingestInFlightByPlanilla` y `INGEST_MAX_LANES`); no hay closures
cruzadas entre pasos.

Dos decisiones que quedaron tomadas acá y conviene no revertir sin pensarlas:

- **Captcha se expone como dos jobs, no uno.** "Cuándo le toca" difiere: los pendientes tienen cadencia
  fija de 2 minutos y el ranking depende del minuto del corte. El daemon conserva **un** timer de 60 s
  que llama a los dos en orden con el **mismo** instante, así que no cambia ni el orden ni la semántica
  temporal, y U6 los puede poner como dos entradas de cron con cadencias distintas.
- **El marcado en memoria sigue marcándose donde estaba** (varios lanes marcan *antes* de correr). Es
  deliberado: el orden de marcado es parte de U3/U4 y cambiarlo acá habría metido un cambio de
  comportamiento dentro de una mudanza.

**Corrección documental (decisión del usuario):** el usuario confirmó que el rollover de objetivos
**debe** correr sábado y domingo (hay actividad real de fin de semana). El código estaba bien y los
comentarios mentían: se corrigieron `isWorkDay`, `WORK_HOURS`, `WORK_WEEKEND_DAYS` y `WEEKEND_HOURS` en
`lib/domain/date.ts`, el comentario del lane de rollover y la cabecera del worker. Son **solo
comentarios**: el diff de `date.ts` no tiene una sola línea que no esté dentro de un bloque de
comentario. Importa porque un comentario que dice "L-V" sobre una guarda que incluye el finde es
justo lo que hace que alguien lo "arregle" y rompa la actividad de fin de semana.

Verificación: `tsc` 0, los tres tripwires 23/23, y los tests de los dominios movidos verdes
(92/92 en la corrida limpia; el flake de proceso de `ingest-jobs` aparece y desaparece con
`--test-concurrency=1`). Carga del registro verificada por inspección: 11 de tick + 4 de timer, y un
nombre desconocido no rompe.

### U3a-1 — cadena de planilla: el corte ya no pierde el recompute

Dos agujeros, los dos casi inalcanzables mientras el daemon iteraba hasta terminar y los dos normales
con invocaciones acotadas:

1. **El encolado era condicional.** El push insertaba las filas y después encolaba sus fechas, y encolaba
   **solo si el push había traído filas nuevas**. Un corte entre las dos escrituras dejaba las filas
   confirmadas y las fechas sin encolar, y el reenvío que debía curarlo —el Apps Script reenviando la
   página tras un timeout— traía solo duplicados, que por diseño no encolaban. Esas fechas no se
   recalculaban nunca: la planilla se veía y los derivados no. El encolado ahora es incondicional por
   página, e idempotente porque la cola está indexada por tarea y fecha, así que cualquier reenvío cura
   el estado.
2. **La limpieza no comparaba `requested_at`.** Se listaban las fechas, se calculaban (tarda) y el
   `DELETE` final borraba igual una fecha reencolada durante el cálculo: ese recompute se perdía. Ahora
   el listado registra el `requested_at` que vio y la limpieza solo borra lo que sigue en o por debajo de
   ese snapshot.

**Invariante que ahora se sostiene:** *para toda fecha de una página, o el insert no commiteó, o esa
fecha está en la cola — porque este push la encoló incondicionalmente, o porque cualquier reenvío de la
página la vuelve a encolar.* No queda ningún estado posterior a un corte en el que las filas estén
confirmadas y la fecha no pueda reencolarse.

**Contrato del ACK intacto:** `fechasRecalculadas` sigue significando "este push trajo trabajo nuevo",
así que un reenvío duplicado devuelve `[]`. Lo que cambió es estado interno de la cola.

**Cambio de comportamiento deliberado, con el costo escrito:** el test que afirmaba
"push duplicado no reencola" (`tests/task-recompute-queue.test.ts`) codificaba una **optimización**
—no recalcules si nada cambió— y ahora afirma la invariante de durabilidad manteniendo la aserción del
contrato. El trade: un recompute extra por cada reenvío duplicado, aceptado a cambio de no saltear uno
en silencio. El reenvío es el camino de **recuperación**, no el normal.

**Lo ideal no era alcanzable:** la atomicidad del insert+encolado. `insertSheetRowsDrizzle` no es una
sola transacción (hace un `SELECT`, un `INSERT` por fila y backfills por chunk) y los dos repos no
comparten handle de transacción: el `enqueue` vive en otro repo del switch. Queda como deuda con la
razón escrita.

**Divergencia deliberada con el camino libsql (documentada, no arreglada):** el hermano
`lib/db/repos/task-recompute-queue.ts:86-95` tiene **el mismo agujero** en `clearRecomputeDates` (borra
por `(task_id, date)` sin guarda de `requested_at`). No se tocó: el camino que va a correr es Postgres, y
cambiar el libsql en esta unidad habría mezclado dos intenciones. Si el rollback a Turso se usara de
verdad, ese agujero sigue ahí.

### U3a-2 / U3a-1b / U3a-3 — el resto de la seguridad al corte, y una política de avisos

**U3a-2 (rollover + calendar, `283aa2e`).** El rollover archivaba el objetivo vencido y **después** creaba
el reemplazo: un corte en el medio dejaba el día sin objetivo activo y las métricas midiendo contra nada.
Ahora el reemplazo se crea primero y el vencido se archiva después, así que el día siempre tiene objetivo;
y para que una re-corrida (normal bajo cron) no cree un segundo reemplazo, el insert se saltea cuando ya
existe un objetivo de ese usuario y tarea con la ventana de hoy, que es la firma exacta del reemplazo
porque este rollover es el único productor de fechas fijas. **El guard obvio habría sido incorrecto:**
con el orden invertido el vencido todavía está `active` en el momento del insert, así que "ya hay un
objetivo activo" habría bloqueado la fila legítima.

El calendar guardaba los eventos y se llevaba los afectados **en memoria** para disparar su recompute: un
corte entre las dos cosas dejaba eventos que ninguna corrida posterior considera nuevos, así que el
derivado quedaba viejo para siempre y sin ningún error. Ahora la intención es durable en la cola de
recompute y se escribe **antes y después** de persistir: la de antes cubre el corte entre persistir y lo
que sigue, y la de después cubre al drenador que ya había consumido la primera entrada y habría
recalculado con las reuniones viejas.

**U3a-1b (`526e28d`).** El mismo agujero de `requested_at` existía en el repo libsql de la cola y no era
teórico: libsql sigue siendo el driver default hasta el cutover. Y se volvió *load-bearing* con el arreglo
del calendar: reanunciar un día solo sirve si el anuncio sobrevive a una limpieza concurrente.

**U3a-3 (`captcha-slack-bot.ts`).** Dos fracasos distintos necesitaban respuestas opuestas, y la
diferencia **no es el tamaño de la ventana** (las dos son de milisegundos) sino qué sobrevive:

| Aviso | Política | Por qué |
|---|---|---|
| **Ranking** (11:15 / 17:00 / sáb 12:00) | **Al menos una vez, con recuperación** | La pérdida era **permanente**: el slot quedaba reclamado y nadie lo reintentaba, así que el ranking del día no salía nunca. Ahora un reclamo de más de 10 minutos se considera muerto y se recupera (mucho más que el presupuesto del job, así que una corrida viva nunca se confunde con una muerta). |
| **Pendientes de captcha** | **Al menos una vez** (publicar y después marcar), y ahora está escrito como **política**, no como descuido | Marcar primero se come el cruce y no vuelve solo: el edge queda marcado sin avisar hasta que la cola baje del umbral otra vez, que para un backlog puede ser horas. Para una alerta, **una repetida es más barata que una perdida**. |
| **Parte diario** | **Al menos una vez** (igual que hoy) | Misma razón. Residual **documentado y no arreglado**: cerrarlo pediría una columna de lease (`daily_guardia_posts.posting_at`) y **aun así no cerraría la ventana del todo** sin verificar contra Slack. No se agrega schema para achicar una ventana de milisegundos sin eliminarla. |

**Lo que U3a destapó para U4 (concurrencia, no corte):** el lease del ranking **no excluye el solape** (dos
invocaciones pueden leer el mismo slot vencido y publicar las dos), el claim del parte diario entrega la
misma fila a **ambos** callers, y `pending_above` es un booleano **sin dueño** (dos polls concurrentes
leen `false` y postean los dos). Todo eso es U4.

### U4b — la lease del parte diario, y dos regresiones que cazó la revisión

**La lease.** `daily_guardia_posts.posting_at` (timestamptz nullable) en los dos motores, con su
migración SQLite `107` y su migración Drizzle generada (`drizzle/0002_quiet_jigsaw.sql`, drift 0),
más el mapeo en el spec de la migración de datos (sin eso la lease quedaba NULL del lado Supabase). Se
escribe **en el propio INSERT** del claim, así que una caída justo después ya deja rastro, y se renueva
al reclamar. La lease es de 10 minutos contra un presupuesto de 30 s: una lease vencida pertenece a una
corrida **muerta**, no a una lenta. El `CHECK` de `status` no se tocó.

**Regresión 1, la que motivó la unidad:** quitar el atajo `existing ?? claim(...)` se llevó también el
accidente que recuperaba un parte cuyo proceso murió entre reclamar y publicar. Con la lease, esa caída
se recupera sola.

**Regresión 2, la encontró la revisión de este mismo commit y es más grave que la primera:** el gate de
retoma tal como se escribió rechazaba una fila **reservada y todavía no reclamada** (`posting_at` NULL,
`fun_fact_attempted` 0) — y hay una función de reserva que crea el parte **antes** de la corrida de las
08:59. Es decir: el parte de ese día **nunca se publicaba**. El gate ahora incluye `posting_at IS NULL`
como "reservada y aún no reclamada", y la exclusión sigue siendo atómica porque el `UPDATE` condicional
es el que otorga la propiedad: de dos invocaciones que ven la fila en NULL, la primera la setea y la
segunda ya no matchea. Demostrado en el demo.

**Tercer arreglo, del mismo tipo:** el daemon cerraba el día con cualquier resultado distinto de `retry`,
incluido el salteo nuevo (`claimed-elsewhere`) — o sea, cerraba el día **sin haber publicado**. Ahora solo
lo cierra cuando publicó o cuando ya estaba publicado. Efecto lateral aceptado y consistente con la
política de avisos: un `error` de Slack **reintenta** cada tick en vez de rendirse.

Verificación: `tsc` 0; los tres tripwires 23/23 (parity detectó `posting_at` en los dos motores y el
`CHECK` intacto); `drizzle-kit generate` en segunda corrida sin cambios; `daily-guardia` 9/9.

_(el resto se completa al cerrar cada unidad)_
