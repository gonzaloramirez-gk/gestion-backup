# Acceso de solo lectura al tracker (Supabase) — IRM

**Fecha:** 2026-11-13
**Estado:** rol y vistas creados en el proyecto Supabase del tracker.
**Alcance:** datos de `Gestion_supervisores` exclusivamente.

---

## 1. Conexión

| Campo | Valor |
|---|---|
| Host | `aws-1-sa-east-1.pooler.supabase.com` |
| Puerto | `6543` |
| Base | `postgres` |
| Usuario | `irm_ro.qayxuzgkbsowrlyxehxk` |
| Password | por canal privado |
| SSL | `sslmode=require` |
| `search_path` | `irm_lectura` (ya configurado en el rol) |

Cadena completa:

```
postgresql://irm_ro.qayxuzgkbsowrlyxehxk:<PASSWORD>@aws-1-sa-east-1.pooler.supabase.com:6543/postgres?sslmode=require
```

> **Importante:** el dashboard muestra el usuario `postgres.qayxuzgkbsowrlyxehxk`;
> el IRM usa `irm_ro.qayxuzgkbsowrlyxehxk`. La cadena de la app (`postgres@...`)
> no sirve: `postgres` es el rol administrador con escritura.
>
> La cadena de arriba es el **pooler compartido IPv4**. Si en algún momento se
> usa el pooler dedicado (`db.qayxuzgkbsowrlyxehxk.supabase.co:6543`), el usuario
> es `irm_ro` sin sufijo, y puede no ser alcanzable desde redes IPv4 como
> Vercel o GitHub Actions.

## 2. Qué puede hacer el rol

- Solo `SELECT` sobre las vistas de `irm_lectura`.
- `default_transaction_read_only = on`: cualquier escritura falla con
  `cannot execute ... in a read-only transaction`.
- No tiene `USAGE` sobre `Gestion_supervisores` ni sobre `public`: no puede
  nombrar las tablas base.
- No tiene `BYPASSRLS`.
- `statement_timeout = 30s`, `idle_in_transaction_session_timeout = 60s`.
- No hay lista de IPs permitidas.
- Una o dos conexiones alcanzan para la lectura diaria.

## 3. Objetos disponibles

Todos en `irm_lectura`, con los mismos nombres que se usaban en Turso.

### Actividad

| Objeto | Tipo | Nota |
|---|---|---|
| `initiative_deliveries` | vista | Compatibilidad: mismas 15 columnas que la tabla vieja. `task_id` es sintético (`supabase-task-<event_id>`). |
| `initiative_delivery_daily` | tabla | Agregado diario por usuario/initiativa. Incluye `bache_seconds`, `bache_count`, `computed_at`. |
| `initiative_delivery_daily_meta` | vista | Compatibilidad: `art_date`, `schema_id`, `computed_at` (máximo por día/initiativa). |
| `initiative_user_time_days` | tabla | Tramos fusionados por usuario/día. |
| `initiative_daily_gap_stats` | vista | Compatibilidad: `bache_seconds`, `bache_count`, `computed_at`. |
| `gap_justifications` | tabla | Justificaciones activas y anuladas. |
| `initiatives` | tabla | Catálogo, incluidas archivadas. |
| `task_daily_stats` | tabla | **Vacía** en Supabase. |
| `task_sheet_rows` | tabla | Planilla. Llega hasta el 06/11/2026. |
| `task_sheet_members` | tabla | Miembros de planilla. |
| `tasks` | tabla | Catálogo de tareas. |
| `manual_task_loads` | vista | Carga manual de tareas (T&B y otras). Una fila por persona/día ART/iniciativa: es el total del día. `work_date` es el día trabajado. |

### Asistencia

| Objeto | Tipo | Nota |
|---|---|---|
| `login_logs` | tabla | `logged_in_at` es `timestamptz` UTC. |
| `employee_login_days` | tabla | La columna de día es **`local_date`** (no `date`). |
| `attendance` | tabla | `date` es `date`; `marked_at` es texto. |
| `attendance_justifications` | tabla | `date` es `date`. |
| `time_off` | tabla | `start_date` / `end_date` son `date`. |
| `reprimands` | tabla | `date` es `date`. |
| `peopleforce_leaves` | tabla | Espejo de licencias. |
| `peopleforce_sync_meta` | tabla | Solo `key` y `value` (sin `updated_at`). |
| `weekend_assignments` | tabla | Guardias. |

### Captchas

| Objeto | Tipo | Nota |
|---|---|---|
| `captcha_tasks` | tabla | `art_date` es **texto** `YYYY-MM-DD`. |
| `captcha_sync_state` | tabla | `art_date` es **texto** `YYYY-MM-DD`; `last_tick_at` es `timestamptz`. |
| `captcha_email_links` | tabla | Vínculos email ↔ captcha. |

### Identidades

| Objeto | Tipo | Nota |
|---|---|---|
| `people` | vista | Sin `google_refresh_token` ni `google_sub`. |
| `members` | tabla | Roster. |
| `users` | vista | Sin `password_hash`. |
| `rpc_person_links` | tabla | Vínculos username RPC ↔ persona. |

## 4. Tipos y formatos

- Fechas de negocio: `date` (`YYYY-MM-DD`), sin zona horaria.
- Timestamps: `timestamptz` en UTC.
- Para agrupar timestamps por día ART:
  `AT TIME ZONE 'America/Argentina/Buenos_Aires'`.
- Excepciones:
  - `employee_login_days.local_date` (columna con otro nombre).
  - `captcha_tasks.art_date` y `captcha_sync_state.art_date`: `text`.
  - `attendance.marked_at`: `text`.
  - `task_sheet_rows.timestamp_start` / `timestamp_end`: `text` wall ART.
  - `initiative_deliveries.submitted_at` / `art_date`: `text` (compatibilidad con la tabla vieja).
  - `peopleforce_sync_meta`: `key` / `value`.

## 5. Cobertura y datos faltantes

- La proyección y los agregados cubren desde el **26/08/2026**.
- Antes de esa fecha, solo Turso (congelado).
- `task_daily_stats`: **vacía**.
- `task_sheet_rows`: llega hasta el **06/11/2026**. Para el 11 y 12/11 no hay
  actividad de planilla.
- Turso quedó congelado desde el cutover del 11/11. No recibe más escrituras.
- El 11/11 y 12/11 están completos en Supabase para logins, asistencia y captchas:

| Tabla | 11/11 + 12/11 |
|---|---:|
| `login_logs` | 159 + 130 |
| `employee_login_days` | 178 |
| `attendance` | 178 |
| `attendance_justifications` | 6 |
| `captcha_tasks` | 10.307 |
| `initiative_delivery_daily` | 295 |
| `initiative_user_time_days` | 295 |
| `gap_justifications` | 94 |

## 6. Pruebas sugeridas

```sql
-- Entregas de un día
select count(*)
  from initiative_deliveries
 where art_date = '2026-11-12';

-- Logins de un día ART
select count(*)
  from login_logs
 where logged_in_at >= '2026-11-12 00:00:00-03'
   and logged_in_at <  '2026-11-13 00:00:00-03';

-- Identidades (sin secretos)
select count(*) from users;
select count(*) from people;

-- Carga manual (T&B): una fila por persona/día/iniciativa
select work_date, person_id, bu, track, activity, quantity
  from manual_task_loads
 where work_date between current_date - 7 and current_date
 order by work_date desc
 limit 20;
```

Prueba de escritura (debe fallar):

```sql
create table prueba(i int);
-- ERROR: cannot execute CREATE TABLE in a read-only transaction
```

## 7. Errores comunes

| Error | Causa |
|---|---|
| `password authentication failed` | Password o usuario incorrecto. |
| `tenant or user not found` | El usuario del pooler debe ser `irm_ro.<PROJECT_REF>`. |
| `permission denied for schema irm_lectura` | Falta el `GRANT`; avisar. |
| `cannot execute ... in a read-only transaction` | Correcto: el rol es de solo lectura. |
| `canceling statement due to statement timeout` | Consulta pesada; filtrar por fecha/initiativa. |
| 0 filas en `task_daily_stats` | Correcto: la tabla está vacía. |

## 8. Performance

- `initiative_deliveries` expande JSON en tiempo de consulta. **Filtrar siempre
  por `art_date` o `schema_id`**; un `select *` de todo el histórico es pesado y
  puede pegar contra el `statement_timeout` de 30 s.
- Usar una o dos conexiones. No abrir un pool grande para una lectura diaria.
- Para totales por día, preferir `initiative_delivery_daily` y
  `initiative_user_time_days` antes que expandir la vista cruda.

---

## 9. API HTTP `/analytics`

Además del SQL directo, el tracker expone la API de analíticas de solo lectura.
Es el contrato recomendado para los números canónicos de tiempos exclusivos,
baches y justificaciones.

| Campo | Valor |
|---|---|
| Base | `https://gestion-gk.vercel.app/api/analytics` |
| Endpoints | `GET /scope`, `GET /times`, `GET /daily` |
| Auth | `Authorization: Bearer <token>` o `x-api-token: <token>` |
| Rate limit | 60 pedidos/minuto por IP y por token |
| Contrato | `docs/api-analytics.md` y `docs/api-analytics-daily.md` |

- El token de API existente sigue siendo válido: los hashes se copiaron a
  Supabase. Si se necesita uno nuevo, se genera en Supabase.
- **Usar la URL nueva.** La URL vieja (`tracker-gk.vercel.app`) todavía responde
  pero lee Turso, que está congelado; sus datos no incluyen el 11/11 ni el 12/11.
- El endpoint `/daily` es el contrato de tiempos exclusivos para el IRM.
- La API y las vistas SQL no son idénticas: la API calcula los tiempos
  exclusivos y los baches con el motor del tracker; las vistas exponen los
  agregados persistidos y la proyección. Si el IRM necesita los números del
  contrato, usar la API. Si necesita tablas crudas para un BI, usar SQL.

Ejemplo:

```bash
curl -s -H "Authorization: Bearer <TOKEN>" \
  "https://gestion-gk.vercel.app/api/analytics/scope?desde=2026-11-12&hasta=2026-11-12"
```

## 10. Seguridad

- Credenciales solo por canal privado; no commitearlas ni pegarlas en tickets.
- El rol no puede escribir, no puede leer `public` ni las tablas base.
- No usar `service_role` para este acceso.
- Rotación de password: `ALTER ROLE irm_ro WITH PASSWORD '<nueva>'`.
- Baja: `DROP SCHEMA irm_lectura CASCADE; DROP ROLE irm_ro;`.

## 11. Soporte

Ante un error de permisos, un objeto faltante o una columna que no coincide,
escribir al equipo del tracker con la consulta exacta y el mensaje de error.
