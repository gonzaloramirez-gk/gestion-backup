# Cutover Turso → Supabase (`"Gestion_supervisores"`) — Proyecto Web Matcheador

> Estado del código: **terminado**. Lo que queda es acoplar el deploy al Supabase del
> proyecto Matcheador y mover los datos. Todo el tracker vive en el schema **`"Gestion_supervisores"`**;
> el schema `public` del proyecto (que usan las otras herramientas) **no se toca**.

---

## 0. Veredicto: qué bloquea y qué no

**Para salir a producción alcanza con esto** (nada más):

| # | Qué | Quién |
|---|---|---|
| 1 | Aplicar DDL (`drizzle-kit migrate`) → crea el schema `"Gestion_supervisores"` con las 97 tablas | operación |
| 2 | Slices `01 → 04` a mano (RLS / PostgREST / GRANTs) | operación |
| 3 | `SUPABASE_DB_URL` (+ `SUPABASE_DB_URL_DIRECT`) en el entorno | operación |
| 4 | Desplegar app **y worker** desde la rama `migrations-supabase` con `DB_DRIVER=supabase` | operación |
| 5 | Copiar datos y verificar 1:1 | operación |
| 6 | `slice-05` y flip | operación |

**No es bloqueante** y puede quedar para después:

- `ensurePlatformFresh` (sacar el tick de 10 min y sincronizar bajo demanda).
- `pg_cron` para los jobs que son SQL puro.
- Reducir lo que se copia.

## 0.1 El sync de la plataforma ya lee por SQL (sin HTTP y sin duplicar)

El worker **ya no hace un POST a PostgREST**. Con `DB_DRIVER=supabase` y `SUPABASE_DB_URL`
presentes, `lib/services/supabase-sync.ts` ejecuta la función directo por la conexión
Postgres que el proceso ya tiene:

```sql
select status, assignee_id, assignee_full_name, assignee_username,
       <timestamp canónico> as captured_at,
       <timestamp canónico> as completed_at,
       table_name
from public.get_task_times_from_schema($1::uuid, $2::date, $3::time, $4::time)
```

`get_task_times_from_schema` es `SECURITY DEFINER`, así que **no hace falta** darle acceso
al worker a `app_data` ni a `dynamic_data`, y **no se copia ninguna tabla de la
plataforma**. Tampoco se guarda el crudo: el tracker lee la RPC por iniciativa y rango
de días (`"Gestion_supervisores".platform_deliveries`, slice-07) y persiste **solo los
agregados** (`initiative_delivery_daily`, proyección, métricas y baches), de donde el
motor de baches calcula los huecos.

**El timestamp es la pieza crítica.** `event_id` es un hash de los strings de
`captured_at`/`completed_at`. PostgREST devuelve `2026-11-02T15:24:04.439777+00:00`; SQL
devuelve, por defecto, `2026-11-02 15:24:04.439777+00`. Si eso cambiara, el sync
reinsertaría ayer y hoy con ids nuevos. La consulta los recompone **byte a byte** con
`regexp_replace(to_char(<ts> at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US'),'\.?0+$','') || '+00:00'`,
verificado contra los 714.432 timestamps del snapshot: todos UTC, 1–6 decimales, sin ceros
finales. **Con eso, el `event_id` no cambia y no hay que borrar ni re-keyear el solape.**

Control: `PLATFORM_TRANSPORT=auto|http|sql` (default `auto` = SQL si hay conexión Postgres
y el driver es `supabase`, HTTP si no).

## 0.2 Dónde va cada variable

"El entorno" es **el del proceso que corre el código**, no la máquina del que lo escribe:

| Variable | Dónde | Para qué |
|---|---|---|
| `DB_DRIVER=supabase` | Dokploy (servicio del worker) **y** Vercel (proyecto de la app) | elige el motor |
| `SUPABASE_DB_URL` | Dokploy **y** Vercel | conexión que usa el proceso: session mode (5432) o directa, nunca el pooler 6543 |
| `SUPABASE_DB_URL_DIRECT` | solo donde corre `drizzle-kit migrate` / scripts de copia | conexión directa para DDL y `pg_dump` |
| `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | Dokploy (worker) | solo el camino HTTP de la RPC y las rutas REST; no es una conexión SQL |

## 0.3 Qué pasa con el worker VPS

**Durante el cutover se queda**: es la única pieza que puede correr las tareas que no son
SQL y sostener el endpoint `/ingest/sheets` mientras se mueve la base.

**Después del cutover se puede eliminar por completo.** Las 17 tareas tienen reemplazo:

| Destino | Tareas |
|---|---|
| Cron + SQL | `supabase`, `rollover`, `supa-gaps`, `bache-acc`, `meetings-now`, `holidays` |
| Edge Function | `peopleforce`, `captcha`, `captcha-pending`, `captcha-ranking`, `daily-guardia`, `weekend-poll`, `weekend-queue`, `manual-loads`, `meetings` (por tandas), `sync` (2 planillas) |
| Edge Function + Apps Script | `ingest`: el script ya manda las filas a una URL configurable |

Límites que hay que aceptar: **2 s de CPU** por invocación (lo pesado se parte en tandas),
**sin reintentos automáticos** (los avisos críticos van por tabla de salida) y arranque en
frío de 1-2 s.

Plan de apagado, en orden: (1) las tareas que ya son SQL; (2) PeopleForce, captcha y los
avisos de Slack; (3) los calendarios por tandas; (4) la ingesta apuntando Apps Script a
Supabase; (5) apagar el VPS una semana después. Cada fase convive con el worker y se apaga
cuando los conteos coinciden.

El detalle paso a paso está en `docs/supabase-cutover.html` (sección "¿Se puede eliminar el
worker?").

---

## 1. Flujo completo

```mermaid
flowchart TD
    subgraph F0["Fase 0 · Ensayo en staging (sin apuro)"]
        A0["drizzle-kit migrate<br/>crea schema Gestion_supervisores"] --> A1["slices 01 → 04<br/>RLS · PostgREST · GRANTs"]
        A1 --> A2["migrate-data-to-supabase.ts<br/>Turso → Gestion_supervisores"]
        A2 --> A3["verify-data-parity.ts<br/>94/94"]
        A3 --> A4{"¿PASS?"}
        A4 -- "no" --> A5["Analizar la tabla que difiere<br/>el verifier dice cuál"] --> A2
    end

    A4 -- "sí" --> B0

    subgraph F1["Fase 1 · Ventana de mantenimiento (producción)"]
        B0["CONGELAR escrituras<br/>parar worker + pausar deploy Vercel"]
        B0 --> B1["DDL: drizzle-kit migrate<br/>0000 → 0007"]
        B1 --> B2["slices 01 → 04<br/>como owner"]
        B2 --> B3["Copiar datos<br/>Turso (solo lectura) → Gestion_supervisores"]
        B3 --> B4["verify-data-parity<br/>94/94"]
        B4 --> B5{"¿PASS?"}
        B5 -- "no" --> B6["NO avanzar<br/>Turso sigue intacto"]
        B5 -- "sí" --> B7["slice-05<br/>seeds que el DDL no lleva"]
        B7 --> B8["FLIP: DB_DRIVER=supabase<br/>+ SUPABASE_DB_URL (SQL, no HTTP)"]
        B8 --> B9["arrancar el worker<br/>con el MISMO driver"]
        B9 --> B10["smoke: login · baches<br/>analytics · wordle"]
        B10 --> B11{"¿OK?"}
        B11 -- "sí" --> B12["DESCONGELAR<br/>producción en Supabase"]
        B11 -- "no" --> R1["ROLLBACK:<br/>DB_DRIVER=libsql"]
    end

    R1 --> R2["Turso intacto<br/>cero pérdida"]
```

---

## 2. Qué pasa con los datos (Turso se lee, nunca se escribe)

```mermaid
sequenceDiagram
    autonumber
    participant OP as Operador
    participant SRC as Turso (producción)
    participant MIG as migrate-data-to-supabase.ts
    participant PG as Supabase · schema Gestion_supervisores
    participant VER as verify-data-parity.ts

    OP->>MIG: TURSO_DATABASE_URL + SUPABASE_DB_URL
    MIG->>SRC: SELECT * por tabla (solo lectura)
    SRC-->>MIG: 93 tablas · ~1,09 M filas
    loop una transacción por tabla
        MIG->>PG: INSERT en chunks de 1000<br/>synchronous_commit=off
    end
    MIG-->>OP: PASS — 93 tablas · 0 fallas
    OP->>VER: verificación de contenido
    VER->>SRC: SELECT * (todas las filas)
    VER->>PG: SELECT * (todas las filas)
    VER-->>OP: PASS · checksums iguales
```

**Por qué dos chequeos distintos:** el script de copia cuenta filas; el verifier compara
**contenido** (dos checksums conmutativos de 64 bits por tabla). Un conteo igual no prueba nada.

---

## 2.1 Variante: migrar SOLO datos de negocio

Para la primera migración se puede subir únicamente el estado de negocio y dejar
vacías las tablas de plataforma, baches y planillas. El schema se crea completo
(90 tablas); las excluidas quedan sin filas.

> **No usar esta variante si el objetivo es usar Supabase al día siguiente.** Los
> tableros de baches, tiempo y cantidad leen los agregados, y el histórico
> anterior a `SUPABASE_SYNC_HISTORY_CUTOFF` (2026-10-28) **no se reconstruye**
> porque el crudo no se guarda. Para un corte real, ver "Snapshot: ensayo o
> corte real" más abajo: la copia va sin `--skip`.

**Se copia:** usuarios, personas, miembros, asistencia, vacaciones, PeopleForce,
reuniones, captcha, wordle, notificaciones, guardias, banco de tareas,
asignaciones, grupos, cargas manuales y el catálogo `initiatives`.

**No se copia:**

| Tabla | Por qué |
|---|---|
| `initiative_delivery_daily` | plataforma + baches; solo se reconstruye desde el corte del sync, no el histórico |
| `initiative_delivery_projection` | derivada; se reconstruye solo hacia adelante |
| `initiative_user_metrics` / `initiative_user_time_days` | derivadas |
| `gap_excess_buckets` | derivada |
| `gap_justifications` | **manual**: si la salteás, se pierden las justificaciones |
| `tasks`, `task_sheet_*`, `task_day_first_rows`, `task_hourly_starts`, `task_daily_stats`, `task_goals`, `task_recompute_queue`, `ingest_jobs` | planillas; quedan vacías hasta el próximo sync de Shipping/IgnaWeb |

**Comando** (el MISMO `--skip` en la copia y en la verificación):

```bash
SKIP=initiative_delivery_daily,initiative_delivery_projection,initiative_user_metrics,initiative_user_time_days,gap_excess_buckets,gap_justifications,tasks,task_sheet_rows,task_sheet_members,task_sheet_derived,task_day_first_rows,task_hourly_starts,task_daily_stats,task_goals,task_recompute_queue,ingest_jobs

npx tsx scripts/migrate-data-to-supabase.ts --skip=$SKIP
npx tsx scripts/verify-data-parity.ts --skip=$SKIP
```

**Consecuencias:**

- `verify:aggregates` NO aplica en esta variante: no hay agregados de plataforma
  que comparar (se reconstruyen después con el sync).
- El histórico de baches/plataforma anterior a `SUPABASE_SYNC_HISTORY_CUTOFF`
  (2026-10-28) no se reconstruye. Si lo necesitás, hay que copiar esos agregados.
- El catálogo `initiatives` **sí** debe copiarse: sin él el sync no sabe qué leer.
- La purga de planillas no hace falta: no se copiaron filas de planillas.

### Snapshot: ensayo o corte real

El mismo snapshot de fin de jornada sirve para dos cosas distintas. Elegí una:

**A. Ensayo** (la ventana es otro día). Sirve para validar el flujo con datos
reales sin tocar Turso. Después, en la ventana, se repite con el snapshot del
corte.

**B. Corte real** (la migración es esa misma noche). El snapshot **es** el
estado que va a producción: no hay ensayo previo.

En ambos casos el archivo se llama `data/tracker.db` (el script lo usa como
fuente cuando no hay `TURSO_DATABASE_URL`) y tiene que ser un `.db` real de
libSQL/SQLite, no un dump `.sql`.

#### Qué se copia en el corte real

La copia va **sin `--skip`**: 88 tablas. Eso incluye los agregados de
plataforma, que son los que alimentan los tableros:

- `initiative_delivery_daily` — cantidad, tiempo y baches por día/usuario.
- `initiative_delivery_projection` — la proyección desde la que se recalculan
  los baches después de la copia.
- `initiative_user_time_days` — tiempos netos/efectivos.
- `initiative_user_metrics`, `gap_excess_buckets`, `gap_justifications`.

**No usar la lista de "solo negocio"** en el corte real: dejaría esos tableros
vacíos y el histórico no se puede reconstruir (el crudo no se guarda y el
full-history del sync corta en `SUPABASE_SYNC_HISTORY_CUTOFF`).

No se copia `initiative_deliveries` porque ya no existe en el target: el crudo
se lee de la RPC `public.get_task_times_from_schema` a través de
`"Gestion_supervisores".platform_deliveries(...)`. El script excluye además
`task_recompute_queue` (cola efímera), `initiative_delivery_daily_meta`
(bookkeeping) y `events` (vacía).

#### La ventana tiene que ser limpia

`ON CONFLICT DO NOTHING` no refresca filas que cambiaron. Si algo escribe en
Turso después del snapshot y antes del switch, esa escritura se pierde. Por eso:

1. Se toma el snapshot.
2. Se detienen la app y el worker (nadie escribe).
3. Se copia.
4. Se verifica.
5. Se cambia `DB_DRIVER=supabase` y se levanta la app.

Si el paso 1 y el 2 no son contiguos, se repite la copia con el target limpio:

```sql
-- SOLO antes de una recopia completa.
-- No toca el schema ni drizzle_migrations.
do $$
declare r record;
begin
  for r in
    select tablename from pg_tables
    where schemaname = 'Gestion_supervisores'
      and tablename <> 'drizzle_migrations'
  loop
    execute format(
      'truncate table "Gestion_supervisores".%I restart identity cascade',
      r.tablename
    );
  end loop;
end $$;
```

---

## 3. Arquitectura destino en el proyecto Matcheador

```mermaid
flowchart LR
    subgraph APP["Deploy del tracker"]
        W["App Next.js<br/>DB_DRIVER=supabase"]
        K["Worker<br/>DB_DRIVER=supabase"]
    end

    subgraph SB["Supabase · Proyecto Web Matcheador"]
        subgraph PUB["schema public"]
            P1["tablas de las<br/>otras herramientas"]
        end
        subgraph TRK["schema Gestion_supervisores · 97 tablas"]
            T1["users · people · members · tasks"]
            T2["initiative_* · gap_* · analytics"]
            T3["captcha_* · wordle · manual_loads"]
            T4["RLS deny-by-default<br/>sin políticas"]
        end
    end

    W -->|"search_path="Gestion_supervisores"<br/>pinned en el startup packet"| TRK
    K -->|"mismo search_path"| TRK
    W -.->|"NO toca"| PUB
    K -.->|"NO toca"| PUB
```

**Aislamiento:** el tracker nunca escribe en `public`. Las otras herramientas del proyecto
siguen leyendo y escribiendo en `public` sin enterarse del cutover.

---

## 4. Orden de las migraciones (por qué `slice-05` va al final)

```mermaid
flowchart LR
    D["DDL<br/>drizzle/0000 → 0007"] --> S["slices 01 → 04<br/>RLS · PostgREST · GRANTs"]
    S --> C["datos reales<br/>Turso → Gestion_supervisores"]
    C --> V["verify-data-parity"]
    V --> F["slice-05<br/>seeds"]
    F --> L["flip"]
```

`slice-05` siembra lo que el DDL no lleva (plantillas del bot de captcha, activación de avisos).
Si corriera **antes** de los datos, sus filas fijas chocan con las reales y el resultado queda con
duplicados. Ya está protegido (siembra solo si la tabla está vacía), pero el orden correcto es este.

---

## 5. Variables de entorno del deploy

| Variable | Para qué | Nota |
|---|---|---|
| `DB_DRIVER=supabase` | elige el motor | obligatorio en app **y** worker |
| `SUPABASE_DB_URL` | conexión del proceso | **URI Postgres** (`postgres://…`), session mode (5432) o directa, no el pooler 6543 |
| `SUPABASE_URL` | REST/Auth (la RPC por HTTP) | **no sirve** como conexión SQL; es `https://<ref>.supabase.co` |
| `SUPABASE_DB_URL_DIRECT` | migraciones / `drizzle-kit` | conexión directa |
| `SUPABASE_DB_SSL` | TLS | default `require`; `disable` solo para un Postgres local |
| `SUPABASE_DB_MAX_CONNECTIONS` | pool por instancia | default 5; sumar instancias contra `max_connections` |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | **solo** el script de copia | el deploy nuevo no las necesita |
| `PLATFORM_TRANSPORT` | transporte de la RPC | `auto` (default) = SQL si `DB_DRIVER=supabase` y hay `SUPABASE_DB_URL`; `http` o `sql` para forzar |

---

## 6. Checklist ejecutable

```bash
# Fase 0 · staging (repetir hasta PASS)
SUPABASE_DB_URL_DIRECT=<directa> npx drizzle-kit migrate
# slices 01→04 a mano en el SQL Editor (como owner)
# slice-07 a mano: crea platform_deliveries(uuid, date, date), la lectura del
#   crudo por rango SIN copiarlo. La app la necesita; sin ella no arranca el
#   camino nuevo de entregas.
TURSO_DATABASE_URL=<turso> TURSO_AUTH_TOKEN=<token> \
SUPABASE_DB_URL=<staging> npx tsx scripts/migrate-data-to-supabase.ts
SUPABASE_DB_URL=<staging> npx tsx scripts/verify-data-parity.ts
# La copia recalcula sola los baches desde la proyección (la tabla diaria de
# libsql no tiene bache_seconds/bache_count).
# Purga de planillas retiradas (dry-run primero; conserva Shipping e IgnaWeb):
DB_DRIVER=supabase SUPABASE_DB_URL=<staging> npx tsx scripts/purge-retired-sheets.ts
DB_DRIVER=supabase SUPABASE_DB_URL=<staging> npx tsx scripts/purge-retired-sheets.ts --apply
# slice-05 a mano
# slice-06 (OPCIONAL, no bloquea el cutover): habilita pg_cron, pg_net y
#   pg_stat_statements. Solo hace falta cuando se muevan jobs a Supabase o
#   para diagnosticar consultas lentas.
DB_DRIVER=supabase SUPABASE_DB_URL=<staging> npx tsx scripts/verify-wordle.ts
DB_DRIVER=supabase SUPABASE_DB_URL=<staging> npx tsx scripts/sync-worker.ts --once

# Fase 1 · producción (dentro de la ventana)
#   1. parar el worker · pausar el deploy de Vercel
#   2. mismos comandos contra la URL de producción
#   3. verify-data-parity → PASS (sin initiative_deliveries)
#   4. purgar planillas retiradas (dry-run y --apply)
#   5. slice-05
#   6. DB_DRIVER=supabase + SUPABASE_DB_URL en app y worker, redeploy
#   7. smoke del punto 7 · descongelar
#
# No hay paso de "limpiar el solape": el transporte SQL recompone el timestamp
# byte a byte como PostgREST, así que el event_id del solape es el mismo y el
# upsert pisa la fila existente en vez de duplicarla.
```

## 7. Smoke mínimo después del flip

- [ ] Login con Google (usa `login_logs` + IP intel).
- [ ] `/` y `/seguimiento` (baches del día).
- [ ] Justificar un bache y anularlo (contrato de justificaciones).
- [ ] `/analytics` (tiempos por iniciativa, neto y efectivo).
- [ ] `/captchas` (histórico de captchas).
- [ ] `/mis-tareas/wordle` (partida completa).
- [ ] Worker: `/health` del intake y un `--once` limpio.

## 8. Rollback

Mientras Turso exista y no se borre, el rollback es **una variable**:

```bash
DB_DRIVER=libsql   # vuelve a Turso, que nunca se modificó
```

Sin pérdida de datos: el cutover es **aditivo** (schema nuevo) y la copia es de solo lectura
sobre Turso. Si el flip sale mal, se revierte el deploy y no se pierde nada.
