# Licencias: un solo lugar, con badge de verificación

**Fecha:** 2026-11-16
**Regla base:** todo lo nuevo vive en `Gestion_supervisores`. `auth_custom.ausencias` no se modifica: se le escriben filas.

---

## 1. Objetivo

Que toda ausencia — manual, de PeopleForce y de vacaciones — se escriba en `auth_custom.ausencias` (la tabla que lee la otra plataforma), y que cada ausencia muestre visualmente si **realmente** se escribió.

- **Verde**: existe en la tabla de verdad.
- **"No se cargó en plataforma"**: no existe.

Sin notificaciones, sin pantallas nuevas. El badge es la única señal.

---

## 2. Lo que se crea (dos tablas)

### 2.1 `person_platform_links`

```sql
create table "Gestion_supervisores".person_platform_links (
  platform_user_id uuid primary key,
  person_id        text not null
                   references "Gestion_supervisores".people(id) on delete cascade,
  source           text not null,          -- 'rpc_link' | 'email' | 'manual'
  created_at       timestamptz not null default now()
);
```

Traduce `people.id` ↔ `profiles.id`. Sin esto no se puede escribir la ausencia.

### 2.2 `ausencias_meta`

```sql
create table "Gestion_supervisores".ausencias_meta (
  id               text primary key,
  ausencia_id      uuid unique,            -- NULL = no se cargó en plataforma
  source           text not null,            -- 'manual' | 'peopleforce' | 'vacation'
  external_id      text not null,            -- time_off.id / pf_id / vacation_request.id
  platform_user_id uuid,
  person_id        text not null references "Gestion_supervisores".people(id),
  tipo             text not null,            -- vacaciones | licencia | enfermedad | feriado | sancion
  status           text not null default 'active',   -- active | cancelled
  last_error       text,                     -- por qué no se cargó
  fecha_desde      date,                     -- solo mientras ausencia_id es NULL
  fecha_hasta      date,
  razon            text,
  created_by       text,                     -- 'system:vacation-cron' | 'system:pf-sync' | usuario
  batch_id         uuid,                     -- corrida que la creó: permite rollback quirúrgico
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  cancelled_at     timestamptz,
  unique (source, external_id),
  check (ausencia_id is not null or (fecha_desde is not null and fecha_hasta is not null))
);
```

Es el registro del tracker. Si la fila externa existe, `ausencia_id` la apunta; si no, guarda las fechas acá para no perder el dato.

---

## 3. Cómo funciona el badge

**El badge no es una bandera: es la verdad de la base.**

No se guarda "publicado sí/no". El listado del calendario hace:

```sql
select m.*, a.id as ausencia_real
from "Gestion_supervisores".ausencias_meta m
left join auth_custom.ausencias a on a.id = m.ausencia_id
where m.status = 'active'
```

- `ausencia_real` no es null → **verde**.
- `ausencia_real` es null → **"No se cargó en plataforma"**.

Ventaja: si alguien borra la fila del otro lado, el badge se pone en rojo solo. No hay estado que se desincronice.

---

## 4. Cómo se escribe

Un repositorio, `lib/db/repos/ausencias.ts`. Una operación, una transacción:

```
1. resolver platform_user_id desde person_platform_links
2. BEGIN
3.   insert into auth_custom.ausencias (...) returning id
4.   upsert ausencias_meta (ausencia_id = id, fechas locales = null)
5. COMMIT
```

Si el paso 1 o el 3 fallan (sin vínculo, permiso, RLS):

```
2'. insert ausencias_meta (ausencia_id = null, fechas, last_error = motivo)
```

La ausencia queda registrada, visible y marcada. Nunca se pierde.

**Reglas:**
- Toda escritura pasa por ese repositorio. La tabla ajena no tiene `UNIQUE (source, external_id)`; el unique de `ausencias_meta` es la única defensa contra duplicados.
- `auth_custom.ausencias` **no se declara en `drizzle-schema.ts`**. Solo SQL crudo: si drizzle-kit la conoce, un `migrate` puede intentar alterarla.
- Se lee de la tabla ajena solo para el listado y para el diff de la proyección.

---

## 5. Las tres fuentes

| Fuente | Origen | `external_id` | Qué entra |
|---|---|---|---|
| Manual | `time_off` → pasa a escribir directo | `time_off.id` | altas que carga el supervisor |
| PeopleForce | `peopleforce_leaves` | `pf_id` | `official = 1`, sin las bajas de `peopleforce_leave_cancellations`, y **sin turnos médicos/trámites rápidos** (`isShortLeaveType`): no son ausencia de todo el día |
| Vacaciones | `vacation_requests` + `vacation_blocks` | `request_id` + fecha | solo aprobadas por supervisor y PM, no canceladas |

Las tres terminan en la misma función: `projectPerson(source, personId)`.
Reconcilia por `(source, person_id)`: lo que ya no está en el origen se borra de `ausencias` y se marca `cancelled` en meta.

---

## 6. Qué se depreca

| Tabla | Destino |
|---|---|
| `time_off` | **Se depreca** al final: era el duplicado de `ausencias` |
| `peopleforce_leaves` | Se mantiene: espejo de PF, con `half_day` y no matcheados |
| `vacation_requests` / `vacation_blocks` | Se mantiene: motor de aprobación |
| `vacation_supervisor_*` | Se mantiene |

---

## 7. Identidad: cobertura parcial

`people` **no guarda** el UUID de plataforma. Existe en `initiative_deliveries.rpc_user_id` (es `profiles.id`) solo para quienes entregaron tareas.

Se siembra en tres pasadas: `rpc_user_id` → `rpc_person_links.rpc_username = profiles.username` → `people.google_email = profiles.email`. Lo que no matchea, no se publica: el badge lo muestra.

---

## 8. Rollout seguro (ventana + rollback)

**No se importa todo de una.** La carga automática arranca con una ventana móvil y se puede deshacer entera.

### 8.1 Ventana de anticipación

Un cron diario (el mismo tick de Vercel que ya corre `app/api/cron/jobs`) proyecta solo lo que empieza dentro de **7 días**:

```
vacation_requests.status_supervisor = 'approved'
and status_pm = 'approved'
and cancelled_at is null
and block.start_date <= hoy + 7
and block.end_date  >= hoy          -- incluye las que están en curso
```

Así el primero de diciembre entra el 24 de noviembre. Se depura sobre la marcha, con volumen chico.

**El cron solo agrega y actualiza. Nunca borra.** La baja solo ocurre cuando alguien cancela la solicitud en el tracker, por un evento explícito. Esto elimina el bug clásico de "la ventana se achicó y me borró lo que ya estaba".

### 8.2 Modo shadow

`AUSENCIAS_CRON_MODE=shadow` (default) calcula todo y **escribe un reporte**, sin tocar `auth_custom.ausencias`. Se revisa el reporte: cuántas filas, cuáles, qué se salteó y por qué. Cuando cierra, se pasa a `live`.

### 8.3 Rollback

Cada corrida escribe un `batch_id` en `ausencias_meta`. Volver atrás es un solo comando:

```sql
-- deshacer una corrida puntual
begin;
delete from auth_custom.ausencias
 where id in (select ausencia_id from "Gestion_supervisores".ausencias_meta
               where batch_id = '<uuid>' and ausencia_id is not null);
delete from "Gestion_supervisores".ausencias_meta where batch_id = '<uuid>';
commit;

-- deshacer TODO lo automático (nunca toca lo manual)
begin;
delete from auth_custom.ausencias
 where id in (select ausencia_id from "Gestion_supervisores".ausencias_meta
               where created_by like 'system:%' and ausencia_id is not null);
delete from "Gestion_supervisores".ausencias_meta where created_by like 'system:%';
commit;
```

Los dos filtros son sobre `ausencias_meta`, así que es quirúrgico: lo que cargó una persona a mano (`created_by` con usuario) no se toca nunca.

### 8.4 Guardas de datos (obligatorias antes de escribir)

La muestra trae casos que **no** se deben proyectar:

| Caso en las filas actuales | Guarda |
|---|---|
| `Renuncia` con rango 2026-10-27 → 2028-10-27 (731 días) | `razon` en blocklist (`Renuncia`, `inactivo`, `baja`) → no se escribe |
| `Vacaciones` 2027-03-22 → 2027-11-28 (252 días) | rango mayor a 45 días → no se escribe, va al reporte |
| `ext_leviceco` 2026-12-09 → 12-15 duplicada (dos ids) | dedupe por `(person_id, desde, hasta)` |
| Nicole Fernández: 2027-06-22 → 07-28 y 2027-07-12 → 18 | solapamiento → se conserva el rango que contiene, el otro va al reporte |
| `Elias Espinola` y `Angel Roldan` sin persona | sin `person_platform_links`, no se escribe |
| `razon` con 15 variantes (`Vacaciones`, `Licencia por vacaciones`, `vacaciones`, con punto, con espacio final) | mapeo a `tipo` por tabla explícita, no por prefijo |

El reporte del modo shadow es justamente para ajustar estas guardas antes de escribir la primera fila.

---

## 9. Fases

1. **Ver**: las filas actuales y la cobertura de identidad.
2. **Tablas**: `person_platform_links` + `ausencias_meta` + bootstrap de links.
3. **Repositorio**: escritura + verificación + tests.
4. **Manual**: la carga escribe en `ausencias` y el calendario muestra el badge.
5. **Vacaciones (shadow)**: cron con ventana de 7 días, solo reporte.
6. **Vacaciones (live)**: se activa la escritura y se revisa una semana.
7. **PeopleForce**: proyección en el sync existente.
8. **Cierre**: cortar el `INSERT` de la plataforma externa, deprecar `time_off`.

---

## 10. Reglas duras

1. Todo pasa por `lib/db/repos/ausencias.ts`.
2. Baja = borrar de `ausencias` + `status = 'cancelled'` en meta. Nunca borrar meta.
3. Reconciliar siempre acotado a `(source, person_id)`.
4. Sin vínculo, no se publica: se guarda marcado.
5. La tabla ajena no se declara en drizzle.

## 11. Estado de implementación

**Hecho (2026-11-16)**

- `lib/db/migrations/121_ausencias_meta.sql` + rollback: `person_platform_links` y `ausencias_meta` en SQLite (dev/Turso).
- `lib/db/drizzle-schema.ts`: las dos tablas en `Gestion_supervisores` y en `TABLE_NAMES`.
- `drizzle/0013_wealthy_toro.sql`: migración Postgres generada (solo las dos tablas, sin drift).
- `lib/db/repos/ausencias.ts`: publicación transaccional con verificación contra la tabla real, listado con `published` para el badge, baja y `rollbackBatch`.
- `lib/domain/ausencias.ts`: guardas puras (blocklist, 45 días, mapeo de `razon` a `tipo`).
- `tests/ausencias-guards.test.ts`: guardas + DDL.
- `tests/sql-namespace-boundaries.test.ts`: `auth_custom.ausencias` y `auth_custom.profiles` declaradas como objetos de plataforma permitidos.
- `scripts/backfill-platform-links.ts`: bootstrap de identidad en tres pasadas, dry-run por defecto, `--apply` para escribir.
- `scripts/verify-drizzle-tables.ts`: corregido el `table_schema = 'tracker'` hardcodeado (daba 0 tablas y FAIL falso).

**Aplicado en producción (2026-11-16):** `drizzle-kit migrate` aplicó solo `0013`. `verify-drizzle-tables` → 93/93 tablas + `drizzle_migrations` (94 en la base).

**Próximo**

1. Servicio `lib/services/ausencias.ts` + switch facade.
2. Carga manual escribiendo en `ausencias` + badge en el calendario.
3. Cron de vacaciones en `shadow`.
4. PeopleForce.

## 12. Garantías y verificación

### 12.1 Qué se crea, y dónde

| Objeto | Schema | Operación |
|---|---|---|
| `person_platform_links` | `Gestion_supervisores` | `CREATE TABLE` |
| `ausencias_meta` | `Gestion_supervisores` | `CREATE TABLE` |
| 3 índices + 2 FK | `Gestion_supervisores` | sobre esas dos tablas |

Ninguna migración hace `CREATE`, `ALTER` ni `DROP` en `auth_custom` ni en `public`. Verificable abriendo `drizzle/0013_wealthy_toro.sql`: son dos `CREATE TABLE` con el schema calificado y nada más.

### 12.2 Lo único que se escribe fuera

Filas en `auth_custom.ausencias`, solo desde `publishAusencia`, y solo si pasan **cinco controles**:

1. El origen existe (`source` + `external_id` únicos).
2. Hay vínculo de identidad (`person_platform_links`).
3. El perfil de plataforma existe y **no está dado de baja** (`deleted_at is null`).
4. El rango es válido: fechas parseables, no invertido, ≤ 45 días.
5. El motivo se entiende: `manual` y `vacation` pasan por el mapeo explícito (rechaza `Renuncia`, `inactivo`, texto desconocido); `peopleforce` exige tipo y motivo no vacíos.

Si los cinco pasan, la escritura ocurre en una transacción y después **se lee la fila de vuelta** comparando `user_id`, `fecha_desde` y `fecha_hasta`. Si algo no coincide, se lanza un error y la transacción se revierte: no queda nada escrito.

Cualquier falla termina igual: la ausencia queda en `ausencias_meta` con `ausencia_id = null`, sus fechas y el motivo en `last_error`. **No se pierde el dato y el badge la muestra como no publicada.**

### 12.3 Nada corre solo

- El repositorio no está importado por ninguna action, página ni cron todavía (`grep` de `repos/ausencias` solo se encuentra a sí mismo).
- La migración es inerte hasta que se ejecuta `drizzle-kit migrate`.
- `aurgencias` nunca se invoca en build, deploy ni arranque.

### 12.4 Antes de `drizzle-kit migrate` en producción

**Verificado 2026-11-16:** `drizzle_migrations` tiene 13 filas y sus `created_at` coinciden 1:1 con los `when` del journal para `0000`–`0012`. La única pendiente es `0013_wealthy_toro` (dos `CREATE TABLE`, sin `DROP`). Estado seguro para migrar.

El chequeo, si hay que repetirlo:

```sql
select id, hash, created_at
from "Gestion_supervisores".drizzle_migrations
order by created_at;
```

- Último aplicado = `0012_busy_wasp` → `migrate` aplica solo `0013` (dos `CREATE TABLE`). Seguro.
- Último aplicado < `0012` → **no correr**. Hay que resolver el estado del journal antes.

Y después:

```
npx drizzle-kit migrate
npx tsx scripts/verify-drizzle-tables.ts
npx tsx scripts/preflight-supabase.ts
```

### 12.5 Volver atrás

```
psql "$SUPABASE_DB_URL_DIRECT" -f lib/db/rollback/121_ausencias_meta.down.sql
```

Dropea solo las dos tablas nuevas. No toca `auth_custom`, `public`, `people` ni ninguna tabla existente.
