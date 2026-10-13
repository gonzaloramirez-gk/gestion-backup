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
      de datos. Los que el mapa marcó (path:line en la evidencia de U1): el `INSERT` de filas y su
      encolado de recompute **no son atómicos** (un corte ahí deja filas sin recalcular, y el reenvío
      de duplicados no encola); el `DELETE` de la cola de recompute **no compara `requested_at`**, así
      que puede borrar una fecha reencolada mientras calculaba; el rollover **archiva antes de insertar**
      el reemplazo; el calendar **persiste los eventos antes** de recalcular, así que un corte pierde
      `changedPersonIds`; el ranking **reserva el slot antes de enviar** (corte = slot pendiente no
      reintentable); el parte diario y los pendientes **postean antes de marcar** (duplicables).
- [ ] **U4** Locks durables por job: reemplazar el anti-solape en memoria por `pg_try_advisory_lock`
      dentro de la base, porque `pg_net` no permite detectar solape desde el scheduler. Incluye dos
      **exclusiones que hoy no excluyen**: el claim de la cola manual de guardias relee `running` sin
      verificar quién ganó el `UPDATE` (`weekend-drizzle:790-795`) y el parte diario devuelve la fila
      existente a **ambos** callers (`daily-guardia-drizzle:53-80`). Con más invocaciones concurrentes
      (cron por minuto) eso pasa de latente a diario.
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

_(el resto se completa al cerrar cada unidad)_
