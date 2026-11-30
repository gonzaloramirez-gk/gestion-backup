# Arquitectura y Reglas de Negocio

Documento vivo: **cada feature o cambio se documenta acá**, corto, breve y claro.
Formato por entrada: qué se hizo, cómo, y las reglas de negocio que lo gobiernan.

---

## Horas de productividad: estado declarado que suprime baches sin sumar trabajo (2026-11-24)

**Qué**: un grupo de personas habilitadas por el PM ve en `mis-tareas` un switch **"Horas de productividad"**. Mientras está encendido, el tiempo declarado se comporta **exactamente como una reunión de Calendar**: quita baches (total o parcialmente) y **nunca suma tiempo efectivo**. El tramo se expone como categoría propia (`productivityWindows`) en timeline y reportes, y el PM tiene vista de uso y **historial auditable**.

**Cómo**:
- **Datos** (migration `124` libsql + espejo `drizzle/0016` + rollback): `productivity_hours` (una fila inmutable por activación: `person_id`, `started_date`, `started_at`, `ended_at`, `closed_reason`, `source`, `created_by_user_id`, `voided_at`) y `productivity_hours_members` (allowlist por email corporativo, baja lógica con `revoked_at`/`revoked_by_user_id`). Dos índices únicos parciales: un intervalo abierto por persona y una fila activa por email.
- **Dominio** (`lib/domain/productivity-hours.ts`): un único supresor puro (`normalizeProductivityWindows`, `productivityOverlapMs`, `subtractProductivityWindows`, `declaredProductivitySeconds`). `buildNetGaps` recibe `productivity` y lo **une con `busy`**: un segundo cubierto por reunión y tramo declarado se resta una sola vez.
- **Lectura**: `loadProductivityWindowsByPersonDay` (único loader, clave `personId|date`) alimenta el overview de plataforma, `buildDailyReport` (`/seguimiento` y `/pm/seguimiento`), el dashboard PM y `getMemberDayTimeline`. Planilla queda fuera por decisión del usuario: está deprecada y todas las iniciativas vienen de Supabase.
- **Escritura**: server actions con sesión de persona (`activateProductivityHours`/`deactivateProductivityHours`); la allowlist se re-valida en el servidor y el `started_at` lo pone el servidor (**forward-only**, nunca cubre el pasado).
- **Cortes** (S8/S14): el modo cierra a las **17:35 ART** (`PRODUCTIVITY_WINDOW_END_HOUR`/`_MINUTE`), el mismo instante en lectura, cierre manual, cierre automático y barrido; un intervalo abierto vencido no se reporta activo. El job `productivity-stale` (tick diario) cierra abiertos de días anteriores con `auto_stale`, y abrir un intervalo cierra el huérfano anterior a las 17:35 de **su** día.
- **Avisos**: activación y desactivación avisan in-app al supervisor de célula + PM y por DM de Slack solo a supervisores con email (`uniqueKey` separa `started`/`ended`, reintentos no duplican). El auto-cierre avisa **solo in-app**: un olvido es información, no urgencia.
- **UI**: switch con aura líquida WebGL (`@paper-design/shaders-react`, versión pinneada) que se enciende **solo** con la interacción — F5 y primera visita quedan mudas; banda violeta (`#8b5cf6`) en el timeline; chip por persona en las dos vistas de baches; `/pm/horas-productividad` con grilla persona × día, KPIs, administración de la lista y pestaña **Historial** (activaciones, cierres, motivo, actor y cambios de lista), y `/horas-productividad` para el supervisor con la misma vista filtrada por su célula y en solo lectura.

**Reglas**:
- El tiempo declarado **no es trabajo efectivo**: quita inactividad, no infla productividad. No se muestra como bache justificado ni como entrega.
- **Solo la persona enciende su modo** (el actor de un intervalo es la persona, guardado como `person:<id>`); el PM solo habilita o da de baja. Dar de baja cierra el intervalo abierto con `revoked` y **no borra historial**: los intervalos se anulan (`voided_at`), nunca se editan.
- Un intervalo no cruza el día en que empezó y no se puede retrodatar: nadie "borra" un bache ya notificado activando el modo después.
- Los avisos ya emitidos no se retractan; la supresión es de lectura, así que una ingesta tardía se corrige sola.
- Los agregados persistidos y `/api/analytics/daily` **no** se tocan con esta feature (solo lectura de superficies).

---

## Notificaciones de bache: Slack 15 min + acumulado de 40 min (2026-10-30)

**Qué**: el DM de Slack al supervisor por un bache cerrado arranca a los **15 min** (antes 20) y se suma una alerta de **bache acumulado del día**: cuando la inactividad de una persona llega a **40 min** —el mismo número de `/members/baches?periodo=personalizado&desde=hoy&hasta=hoy`, todas las iniciativas— se avisa in-app (`bache-accumulated`) al supervisor de su célula + la PM, y por Slack DM al supervisor con el desglose por iniciativa.

**Cómo**:
- `SLACK_BACHE_MIN_SECONDS` 20 → 15 min (`lib/domain/baches.ts`), compartido por los dos detectores (planilla y plataforma) e inter/intra.
- `detectAccumulatedBache` (`lib/services/bache-accumulated.ts`, nuevo): corre `loadBachesOverview(hoy, hoy, null)` — el MISMO motor del overview/timeline/diálogo/dashboard PM — y dispara con `person.netSeconds` (la columna "Min. inactivos" de la vista). El desglose sale de `person.tasks`. Vive fuera de `seguimiento.ts` para no crear el ciclo `seguimiento ↔ baches-overview`.
- Routing: `cellSupervisorTargets(personId)` (fallback supervisores de la célula) + rol PM; Slack solo a supervisores con email. `uniqueKey` `bache-acc:<person>:<date>` → una alerta por persona/día.
- Worker: corre cada 15 min dentro de la ventana laboral (throttle propio) y loguea `[bache-acc] … candidatos/notificados`; `detectSheetGaps` dejó de ser mudo (`[sheet-gaps] … notificados`).

**Reglas**:
- El umbral in-app sigue en 10 min; entre 10 y 15 solo campanita.
- El acumulado no recalcula nada: usa el overview canónico (bache + exceso, justificados y switches ya descontados).
- "Acumulado en una iniciativa" queda cubierto por el total del día: si una sola alcanza 40, el total también, y el desglose lo muestra primero.
- Diagnóstico 2026-10-30 (snapshot `data/tracker.db`): el pipeline persistió 4.488 avisos `gap` (3.722 planilla + 766 plataforma) con routing correcto y `slack_email` cargado. El snapshot ya tenía gaps ≥20 min apuntando a supervisores con email (1682 s, 1519 s) que debían haber mandado DM: **bajar el umbral a 15 no es el diagnóstico del silencio**, solo mejora la cobertura. La BD no registra entregas de Slack; para encontrar la causa real usar `GET /health` (`notifications.slack/supabase/inWorkWindow`) y los logs `[bache-acc]` / `[sheet-gaps]` / `[supa-gaps]` (token del worker, scope `users.lookupByEmail`, worker caído).

---

## Apercibimientos: registro disciplinario propio, no `time_off` (2026-10-30)

**Qué**: un **apercibimiento** es un escalón por debajo de la sanción y se guarda como **registro propio** (`reprimands`, migration 117): una sola fecha, motivo y autor. **No** es una ausencia: no descuenta vacaciones, no bloquea la asignación de tareas y no pinta badges de sanción en guardias ni daily-tasks.

**Cómo**:
- `reprimands (id, person_id, date, note, created_by, created_at, updated_at, deleted_at, deleted_by)` — **person-scoped** (`people.id`), igual que el fan-out de sanciones: el registro sigue a la persona en todas sus células.
- `lib/domain/reprimands.ts` valida puro (`parseReprimandFields`): fecha ISO obligatoria, motivo obligatorio ≤500, mensajes en español.
- Carga: el **supervisor** desde `/calendar` (elige miembro) y desde la vista dinámica del miembro (`/members/[id]`, server action `createReprimandAction`); el **PM** solo desde la vista dinámica del matcheador (`/pm/matcheadores/[personId]`, `POST /api/pm/apercibimientos`, validación antes de la auth).
- **Edición y baja lógica** (migration 118): se corrige fecha/motivo (`updated_at` avanza, `created_at` no se toca) y la baja marca `deleted_at`/`deleted_by` — la fila **nunca se borra** y desaparece de las listas. Super: server actions con scope de miembro/tenant; PM: `PATCH`/`DELETE /api/pm/apercibimientos/[id]` por id (es global).
- Lectura: `ReprimandList` en ambas vistas dinámicas, con creado/editado visibles; el ledger del matcheador suma la fila "Apercibimientos".

**Reglas**:
- Un apercibimiento **nunca** entra a `time_off`: si necesita consecuencias operativas, se carga una sanción aparte.
- Sin fecha de fin: se emite en un día, no cubre un rango.
- El registro es de la persona, no del vínculo: supervisor y PM ven el mismo histórico.
- Nada se borra físicamente: edición y baja son auditables (`created_at` inmutable, `updated_at`/`deleted_at`/`deleted_by`).

---

## Analytics: el bache diario ahora descuenta la rotación (2026-10-28)

**Qué**: `initiative_daily_gap_stats` —el agregado que leen `/analytics` y `GET /api/analytics/daily` (API de RRHH)— se calculaba **por iniciativa y sin cobertura**, así que contaba como bache el tiempo que la persona había trabajado en OTRA iniciativa. Caso real: Daniel Camargo, 2026-10-21, 1P Legacy → **3 h 4 m** en analytics contra **28 min** en el modal de la iniciativa (ese día hizo 97 tareas en M6 y 63 en Tag KMI).

**Cómo**:
- `foldDeliveryGapStats(rows, coverage)` acepta la cobertura. `buildGapCoverageByUserDay(rows)` la arma agrupando por (día, usuario) y schema. `buildNetGaps` ya descarta los spans idle de la cobertura.
- `recomputeInitiativeGapStatsForDates(dates)`: UNA query por rango trae las entregas de todas las iniciativas, calcula por día y reescribe la partición en un batch (DELETE + INSERT).
- `syncAllInitiatives` corre el pase una vez por tick (throttle 10 min) con los días que tocó; el sync manual lo corre al vuelo (`force: true`). Después refresca `initiative_user_metrics`.
- `scripts/recompute-gap-stats.ts`: backfill por rango (`--from/--to` o `--days`), dry-run por default, `--apply` para escribir.

**Reglas**:
- La cobertura es **la misma regla que el modal**: la persona trabajó en otra iniciativa → no es bache. Ahora los dos números coinciden.
- Sólo se descuentan OTRAS iniciativas: una iniciativa nunca se auto-cubre.
- `initiative_user_metrics` se refresca después del pase (se deriva de estos stats).

**Costo**: el pase lee el día entero (todas las iniciativas) una vez y escribe ~3.600 filas. Con throttle de 10 min son ~32 pasadas/día; el número es de reporte, no de dashboard en vivo.

**Pendiente**: los días históricos no se recalculan solos — hay que correr el script una vez. Y `sum_duration`/`sum_valid_duration` siguen inflados por las filas que quedaron abiertas (deuda anotada en la entrada de envolventes).

---

## Baches: las filas "envolventes" ya no emiten bache (2026-10-28)

**Qué**: una fila de plataforma que quedó abierta mientras el agente hacía otras tareas ya no genera un bache que tapa trabajo real. Caso que lo disparó: `carla.boari` en 1P-1IF el 28/10 mostraba **1 h 7 min "En tarea" (11:48→14:01)** cuando en ese rango hizo **30 tareas**.

**Cómo**: `trimEnvelopeIntervals()` en `lib/domain/seguimiento.ts`, aplicado al inicio de `buildNetGaps`. A todo intervalo que contiene **estrictamente** a otro se le restan los tramos cubiertos por los contenidos; lo que sobra son los pedazos no cubiertos, con la misma metadata (key/nombre/source). La **unión se preserva exacta**: ningún hueco real aparece ni desaparece, sólo cambia la atribución por tarea (y por lo tanto los self-baches).

**Por qué pasaba**: con la RPC nueva, `duration = completed_at − captured_at`, y `captured_at` es **cuándo la plataforma le entrega la fila**, no cuándo empieza a trabajarla. La plataforma le entregó **dos filas en el mismo instante** (11:48:29); trabajó una y la otra quedó abierta hasta el cierre en bloque de las 14:01. Esa fila de 2 h 13 min contiene a las 30 reales; `isSelfIdx` le emitía un self-bache por neto ≥10 min.

**Reglas**:
- Sólo se recortan contenedores estrictos. Duplicados exactos y solapamientos parciales no se tocan.
- El pedazo no cubierto de un contenedor **sí** cuenta como bache (ahí no hay trabajo registrado).
- Es idempotente y vale para planilla y plataforma (el motor es compartido; las ventanas de planilla no emiten self-baches, así que su comportamiento no cambia).

**Alcance**: corrige baches y `initiative_daily_gap_stats` en el próximo recompute de cada partición. **No** corrige `sum_duration` / `sum_valid_duration`: la fila de 2 h 13 min sigue sumando como "bruto trabajado" en analytics. Eso es otra decisión (recortar la duración al trabajo real), pendiente.

---

## Wordle: ranking partido en usuarios y supervisores (2026-10-28)

**Qué**: el ranking dejó de ser una sola tabla. Ahora hay **dos**: usuarios (empleados) y supervisores (cuentas internas: `role` supervisor **y PM**). Una persona ve sólo la de usuarios; una cuenta interna ve la suya y, con una **flechita** debajo, despliega la de usuarios.

**Cómo**:
- `lib/wordle/ranking.ts`: `staffLeagueEmails()` resuelve los emails de liga de las cuentas internas contra la base principal (el wordle vive en `wordle.db`, no hay JOIN posible) y `splitRankingByStaff()` parte las filas. Compara normalizado y conserva el orden.
- `app/api/wordle/ranking/route.ts`: el corte se hace en el **server**. A un empleado le viaja `supervisors: null` — no puede verla ni inspeccionando el JSON. `total` queda como la tabla por defecto del viewer para que el podio y el share sigan leyendo un solo campo.
- `components/wordle-real/Ranking.tsx`: título "Supervisores" + disclosure con `ChevronRight` ("Ranking de usuarios (N)") sólo cuando `supervisors` viene como array.

**Reglas**:
- El corte es por **pertenencia a `users`** (supervisor o pm), no por el rol del viewer: un empleado con cuenta interna cuenta como interno, igual que `getWordleViewer`.
- **El podio de fin de día y el texto de compartir heredan el corte** sin cambios de código: los dos leen `total`, que ya viene filtrado por categoría.
- Los jugadores de test (`WORDLE_RANKING_HIDDEN_EMAILS`) se filtran antes del split: no aparecen en ninguna de las dos.

**Ojo al liberar**: `WORDLE_SUPERVISORS_ONLY` sin setear = cerrado (sólo cuentas internas). Mientras siga así, el ranking de usuarios está vacío por diseño, no por bug.

**Performance (regla 2026-10-27)**: una query extra por render del ranking (`SELECT role, slack_email, username FROM users`), sobre una tabla de decenas de filas y en paralelo con `getTotals`. Sin índice ni caché: no lo necesita.

---

## Justificaciones de baches sin frontera de célula (2026-10-28)

**Qué**: cualquier supervisor puede justificar —y ve habilitado el botón para— baches de **cualquier célula**, en planilla y plataforma, ventana y exceso. Antes el server exigía pertenecer a la célula del member (`listSupervisorsByCelula`) o compartir al menos una célula con la persona.

**Cómo**:
- `lib/actions/gap-justifications-core.ts`: se eliminaron `isSupervisorOwnerOfMember` / `isSupervisorOwnerOfPerson` y sus 5 puntos de uso. El gate quedó en `role === "supervisor"`, que ya estaba al principio de `createGapJustificationCore` / `voidGapJustificationCore`.
- `lib/actions/pm-dashboard-core.ts`: `ownsCell` (2 sitios) pasó a `isSupervisorViewer = viewer?.role === "supervisor"`; `buildExcessWindows` recibe ese flag.
- La UI no cambió: los diálogos ya leían `canJustify` / `canVoid` del server, así que el cambio de gate se propaga solo.

**Reglas que quedan**:
- **PM**: read-only, sigue rechazada sin efecto en BD.
- **Anular**: solo el AUTOR (`voidJustificationById`), sin importar rol ni célula. Se abrió justificar; la inmutabilidad no se tocó.
- **Visibilidad**: el overview sigue scopeado por célula. Lo liberado es la ESCRITURA cuando ya estás en el bache (auditoría por `/seguimiento`, que sí permite abrir otras células).

**Performance (regla 2026-10-27)**: el gate de célula hacía 2-3 queries por acción y por apertura de diálogo (user + member rows + `listSupervisorsByCelula`). Ahora es 1 query en create/void y **cero** en el diálogo (`viewer.role` ya viene en la sesión). El mismo resultado con menos round-trips.

---

## Regla permanente: medir antes de escribir (2026-10-27)

**Regla**: ninguna implementación arranca sin haber mirado primero el costo. No es "optimizamos después": es decidir con números antes de escribir la primera línea. Si no sabés cuántas filas va a leer, todavía no estás listo para escribirla.

Checklist mínimo antes de dar algo por terminado:

1. **¿Cuántas filas lee?** Una query que puede tocar más de ~10K filas por request necesita índice o una tabla agregada. Las fuentes son `EXPLAIN QUERY PLAN` y el panel Top Queries de Turso (ordenado por rows read), no la intuición.
2. **¿El índice cubre lo que la query PIDE, no sólo lo que filtra?** `(rpc_username, art_date)` no resuelve `MAX(rpc_full_name)`: SQLite escanea la tabla igual.
3. **¿Hay N+1?** Un loop que consulta por elemento se convierte en un `IN` batcheado o en un preload único por render.
4. **¿Se puede leer el agregado en vez del crudo?** `initiative_delivery_daily` (3,6K filas/mes) existe justamente para no escanear `initiative_deliveries` (620K).
5. **¿La latencia son filas o round-trips?** 700 filas en 184 ms no es un problema de índice: es transferencia o un `SELECT` de más por render. La solución ahí es batchear, no indexar.
6. **¿El WHERE es sargable?** Una función sobre la columna (`occurred_at AT TIME ZONE …`) anula el índice. El filtro va sobre la columna pelada, nunca sobre la expresión.
7. **¿El dato ya está calculado en algún lado?** Antes de agregar una query, buscar si el agregado, la proyección o el caché ya tienen el número.

**Por qué**: la auditoría del 2026-10-27 encontró tres queries que juntas leían ~730K filas por día de más, y el fix fueron dos `CREATE INDEX` (ver entrada siguiente). Ninguna era un error de lógica: eran decisiones tomadas sin medir.

## Índices faltantes en el read path: −730K filas/día (2026-10-27)

**Qué**: migración `115_read_path_indexes.sql` con tres índices. No se tocó una sola query: el planner los toma solo.

| Query | Antes | Después | Índice |
|---|---|---|---|
| `preloadRpcMatches` (nombre real del usuario) | 368K filas · 3,56 s | ~5K · ms | `initiative_deliveries(rpc_username, rpc_full_name)` |
| `employee_login_days WHERE login_log_id = ?` | 1,17K filas × 306/día | 1 fila × 306 | `employee_login_days(login_log_id)` |
| `captcha_tasks` por `art_date` + `ORDER BY completed_at` | 745 queries ordenando el rango | sin sort | `captcha_tasks(art_date, completed_at)` |

**Regla que deja**: los índices son parte del diseño de la query, no un afterthought. `(rpc_username, art_date)` parecía suficiente porque el WHERE estaba cubierto; el SELECT no.

**Lo que se decidió NO optimizar** (y por qué), para que no se re-litigue:

- `SELECT event_id FROM initiative_deliveries WHERE schema_id = ?` (117K filas × 2/día): ya es index-only por el PK `(schema_id, event_id)`. Esas 117K son las filas que devuelve, no un scan. El 1,7 s es transferencia.
- `listDeliveryActorUsernames` (76,9K × 22): ya usa `idx_initiative_deliveries_range_cover` (covering). Lee el rango entero, no puede leer menos. Apuntarla a `initiative_delivery_daily` lo bajaría ~20×, pero esa función está documentada como "el raw es la fuente de verdad, no depende de particiones dirty": cambiarla por 9 s/día mete un acoplamiento que hoy no existe.
- La proyección (552 queries × 184 ms): 705 filas por query. La latencia es transferencia de `events_json`. Se mejora batcheando, no indexando.

---

## Fix: timestamp de la carga manual en la zona de la hoja (2026-10-22)

**Qué**: la columna A de la hoja `Events` se escribía en ART (UTC-3) mientras la planilla está configurada en **GMT-05:00 Bogotá**; las filas nuestras quedaban 2 h adelantadas respecto del insumo original (`17:20:23` vs `15:29:34`). El instante real era el mismo: `17:20:23 ART` = `15:20:23 Bogotá`, a ~9 min del insumo.

**Cómo**: `formatSheetTimestamp` y `buildSheetRow` (`lib/domain/manual-loads.ts`) aceptan `timeZone`; el default es `DEFAULT_SHEET_TIME_ZONE = "America/Bogota"` para la hoja `Events`. `sheetConfig` (`lib/services/manual-loads-sheet.ts`) toma `GOOGLE_SHEETS_TIMEZONE` (default Bogotá) y valida que sea una zona IANA; `pushLoadToSheet` pasa esa zona a la fila. `created_at` sigue guardado en UTC y `work_date` sigue siendo el día ART (día laboral).

**Reglas**: una columna de fecha/hora compartida con otro sistema se escribe en la zona de la hoja, no en la zona de la app. `GOOGLE_SHEETS_TIMEZONE` debe coincidir con `Archivo → Configuración → Zona horaria` de la planilla. Test: `tests/manual-loads.test.ts` (default Bogotá, override explícito y push con la zona de la config).

---

## Fix: el modal de seguimiento no colapsaba las sesiones con el mismo arranque (2026-10-22)

**Qué**: el modal de `/seguimiento` ("Baches del día") seguía mostrando DOS self-baches "En tarea" idénticos para una misma sesión de plataforma, aunque el resto de las superficies ya la contaba una sola vez. Caso real (snapshot de producción 2026-10-22, M6 `5c4394e4`, Maximiliano Ferrioli): `14:47→15:07` y `15:07→15:23` duplicados, `7 gaps · 2h 7min` en el header y las dos filas matcheando la misma justificación "Bache repetido". Los pares del snapshot (`event 669675/669677` y `671272/671287`) tienen `task_id` distinto y arranques derivados dentro de ±1 s: es el artefacto upstream de la RPC documentado el 2026-10-15, no trabajo paralelo.

**Cómo**: `buildSingleModalGaps` (`components/feature/seguimiento/member-dialog.tsx`) arma sus intervalos desde las entregas crudas; ahora aplica `dedupeDeliveries` ANTES de construirlos. Ese helper ya incluye `collapseSameStartSessions`, igual que `toTaskViews`, el overview, las ventanas del server y analytics. Con el colapso, el día pasa de 7 gaps / 7644 s a 5 gaps / 5509 s (1h 32m). Test de regresión: `tests/baches-modal-same-start.test.ts` (pares reales + guard de arranques separados por más del épsilon).

**Reglas**: la lista de baches del drill-down usa la MISMA fuente canónica deduplicada que el header y las ventanas justificables; ninguna superficie de display vuelve a armar intervalos desde filas crudas. La causa raíz upstream (la "condición de corte" de la plataforma que no filtra la segunda tarea) sigue pendiente de corrección del lado Supabase.

---

## Fix: colapso de sesiones con el MISMO arranque — doble bache "En tarea" en plataforma (2026-10-15)

**Qué**: una iniciativa de plataforma (5c4394e4) mostraba DOS self-baches "En tarea" superpuestos para una misma sesión de trabajo: 11 min [09:40→09:51] + 18 min [09:40→09:57] (caso ext_reynoale, 2026-10-15). La RPC `get_initiative_task_times` emite DOS entregas con **task_id distinto** para la MISMA sesión: la duración de cada fila se mide desde el mismo arranque `S = submitted_at − duration_seconds` (durB − durA = delta exacto entre submits; 1058 − 672 = 386 s = 09:57:45 − 09:51:19). En la ventana 09:30–11:00 de ese día: 48 pares del mismo arranque (±2 s) sobre 33 usuarios, 9 con ambas tareas ≥ 10 min. El dedupe canónico por `(schema_id, task_id)` no podía colapsarlos (ids distintos) y `buildNetGaps` emite un self por cada tarea ≥ 10 min net (tarea-y-espera).

**Cómo**: fuente única `collapseSameStartSessions` (`lib/domain/seguimiento.ts`): filas de PLATAFORMA (schema_id no vacío, nunca `sheets:*`) del mismo `(schema_id, username normalizado)` con arranques dentro de ±2 s (`SAME_START_SESSION_EPSILON_MS`) son UNA sesión: sobrevive la de mayor `submitted_at` (el envelope — su intervalo contiene a las demás) y el resto se descarta. Se aplica DENTRO de `dedupeDeliveries` (después del dedupe por `(schema, task)`): lo heredan folds diarios (077/082/084/106), drill-downs, timelines unificadas, analytics v1 y user-day-time; y explícita en los dos caminos que arman intervalos por fuera: `buildSupabaseBaches` (`baches-overview`, overview PM) y `getSupabaseBacheWindows` (`pm-dashboard-core`). El adapt client-side del drill-down (`member-dialog.toTaskViews`) ahora propaga `schema_id`/`rpc_username` para que el colapso pueda agrupar ahí también.

**Reglas**: dos tareas del mismo usuario arrancando en el mismo instante SON una sesión (artefacto de la emisión, no trabajo paralelo). Planilla (schema vacío / `sheets:*`) y la rotación entre iniciativas (schemas distintos) NUNCA colapsan. El colapso también corrige el conteo de tareas (cuenta 1 — el número real). Tests: `tests/same-start-sessions.test.ts` (caso real 672/1058 → un self de 1058 s + guards de alcance/épsilon/idempotencia). Suite completa (2163 tests) sin regresiones nuevas — 6 fallos pre-existentes verificados contra baseline. Pendientes: (1) las fechas ya persistidas con el artefacto se corrigen cuando su fold se recompute (las recientes se recomputan solas en el próximo sync); (2) causa raíz upstream — la "condición de corte" de la plataforma no filtra la segunda tarea (reportar al equipo Supabase; su fix no limpia el histórico por sí solo).

---

## Auditoría de promedios y badges de baches: el INTRA entra al reporte y el switch sale del promedio (2026-09-30)

**Qué** (auditoría de badges/promedios contra el modelo de arriba, mismo día):
tres números de /seguimiento seguían calculado sobre un SUB-CONJUNTO del
modelo, así que la tarjeta se contradecía a sí misma y el badge describía un
número que no era el de la fila.

1. **`bacheWindows` solo tenía huecos INTER** (defecto). La vista scoped de
   planilla armaba `bacheWindows` con `buildGapDetails` (inter) y las ventanas
   intra iban solo a `intraBacheWindows` (header + descuento). Como
   `sheet-range-report` se alimenta de `bacheWindows`, el remanente INTRA
   (`net − M >= 600`) no llegaba a `stats.baches` / `bacheCount` /
   `dayTotalSeconds` — y por lo tanto NI a la columna "Bache", NI al stacked
   "Trabajo vs baches", NI a `avgBacheSeconds` (el promedio contra el que se
   clasifica el badge "Bache alto / Bache muy alto"). Caso real (M=180, una
   fila 08:40→10:40, `data/tracker.db`): header de la hoja "1 h 57 min libres ·
   1 pausa (1 bache)", timeline con un gap `self` naranja de 7020 s, donut
   contándolo — y columna, gráfico y promedio en **0**. Con el promedio en 0,
   `classifyAbove` cortaba por `avg <= 0`: **el badge era imposible para un
   bache 100 % intra**, que es justo el caso que el modelo volvió visible.
2. **El promedio de TRAMO arrastraba switches.** `initiativePeriodHeadersFromTimelines`
   y `initiativePeriodUserStatsFromTimeline` sumaban `gap.seconds` sin mirar
   `coveredByInitiative` / `coveredBySwitch`, mientras el bache canónico del día
   (`stats.baches`), el donut de la misma card y el overview los excluyen. Un
   tramo con un switch inflaba `avgBacheSeconds` y el badge comparaba contra un
   promedio que la columna de al lado no compartía.
3. **Copy del exceso con la regla vieja** (solo texto): los tooltips de
   `excess-by-period` / `baches-view` y la leyenda de la timeline decían
   "huecos … por encima del máximo tolerable", o sea (a) solo huecos — desde el
   2026-09-30 el exceso también incluye el remanente dentro de una misma fila —
   y (b) "por encima del máximo tolerable", que se lee como tolerancia restada
   cuando el modelo aporta el TRAMO COMPLETO.

**Cómo**: `bacheWindows` de la rama scoped de planilla ahora es la lista
CANÓNICA: huecos INTER descubiertos (>= 10 min) MÁS el intra no cubierto, con
el veredicto de cobertura de `intraBacheWindowsForJustification` (el MISMO que
usa `countCountedPauses`, así que el switch no entra) y dedupe por ventana
`from|to` — sin ese dedupe, en el caso degenerado de filas que se tocan el mismo
intervalo se contaría dos veces. `intraBacheWindowsForJustification` se calcula
una sola vez y se comparte con el return de la vista. El filtro de covered del
tramo se extrajo a `periodBacheSecondsOf` (fuente única del bache de período:
la usan el promedio del encabezado y el dato de la fila del badge, que es lo
que los hace comparables). Solo copy en (3).

**Reglas**: un Covered es switch en TODAS partes — bache canónico del día,
promedio del día, promedio de tramo, dato de tramo, donut y overview (antes el
tramo era la única excepción). El badge y la columna que describe salen ahora
de la MISMA fuente (`stats.baches`), así que no pueden discrepar. El INTRA
cuenta como bache en cada superficie que ya lo contaba en el header
(inclusive el `total_gap_seconds` del writer), nunca en los buckets de exceso.
`avgBacheSeconds` del header del día = Σ baches / usuarios con >= 1 tarea
(población = la misma que lista las filas). NO se tocó el modelo: `M`, la
tolerancia, `BACHE_MIN_SECONDS`, los tope de 1 h y los umbrales de los badges
(90/70 %, 110/150 %) quedan idénticos.

Tests: `tests/baches-avg-badge-audit.test.ts` (bache 100 % intra, intra +
inter + cortito, covered, el badge que dispara con el promedio ya intra-
incluido, el guard de display y el corte de switch del tramo — DB-backed).
Suite completa en verde (1714 tests) salvo los 4 archivos known-unstable.

**Corregido por decisión del dueño de producto (2026-09-30)**: la comparación
de la rama "lote" de `gapBetweenRows` es ahora **ESTRICTA**
(`curr.start < prev.finish`): dos filas que se TOCAN
(`curr.start === prev.finish`) ya NO caen en el lote, dan
`G = next.start − prev.finish = 0` y se ignoran como cualquier otro gap de
ancho cero. Antes medían `prev.finish → curr.finish`, es decir el span entero de
la segunda fila, y con el intra encima el header sumaba ese remanente DOS veces
(caso 08:40→10:40 + 10:40→11:00 con M=180: `pauseTotals.seconds` = 9240 =
7020 + 1200 + 1020 para 8400 s de jornada → 8040 = 7020 + 1020). El día ya no
puede superar su propio span.

El **OVERLAP real** (el lote de `tag_dataset` con el MISMO `Timestamp_Init`)
conserva el `finish → finish`: es el caso que el test de 25 min fija. Las cuatro
espejos de la condición (`computeSheetGaps`, `buildGapDetails`,
`recomputeTaskSheetDates`, `computeBacheWindows` del diálogo PM) cambiaron a la
misma comparación, así que la ventana publicada para un contacto es de ANCHO
CERO (`from === to`) y no puede disfrazarse de un hueco de N minutos. Nada más
del modelo se movió: `M`, `BACHE_MIN_SECONDS`, umbrales de notificación,
buckets y `R4` intactos.

Tests: `tests/baches-touching-rows.test.ts` (contacto → `G = 0` y remanente
contado una vez; el overlap conserva `finish → finish` en el header, en el
writer y en el diálogo PM; gaps de ancho cero y `G = M` siguen ignorados;
identidad del header y `seconds <= span` del día).

---

## Baches overtime in-tarea: intra `net − M` + inter `G` + dedupe product-aware (2026-09-30)

**Qué**: las filas de planilla escondían inactividad dentro de tareas largas
(rama intra eliminada 2026-09-25). El modelo vuelve con M =
`task.max_gap_tolerance_seconds` (M6 = 180, sin migración) y reglas
CORREGIDAS:

- **INTRA** (una fila, `D = FIN − INICIO`, neto de pausas/reuniones):
  `waste = net(D) − M`. `waste ≤ 0` → ignorado; `0 < waste < 600` → CORTITO
  (`= waste`, va a los buckets de exceso del período); `waste ≥ 600` → BACHE
  (`= waste`). La clasificación es sobre el REMANENTE, no sobre D: con M=180 el
  bache intra arranca en D=780, **no** en 600 (D=600 → 420 cortito).
- **INTER** (`G = next.start − prev.finish`, neto de pausas): `G ≤ M` →
  ignorado (transición normal); `M < G < 600` → CORTITO = **G completo** (la
  tolerancia NO se resta); `G ≥ 600` → BACHE = G.
- **DEDUPE product-aware**: `MEMBER|DATE|PRODUCT|START|END` con producto
  trimmed non-empty; vacío/null/espacios → fallback span-only. MLB+MLM con el
  mismo producto cuentan una vez; lot-batch con productos distintos se conserva.
- **SUM**: intra + inter suman; un minuto no se cuenta dos veces (R4: un inter
  que pisa un intra-bache padre no aporta).
- **WORK**: una fila aporta `work = min(net, M)`, NO el span crudo (el neto ya
  descuenta almuerzo/breaks). Una fila de 110 min netos = 3 min de trabajo +
  107 min de bache; el exceso/bache intra NO cuenta como trabajo (`% activo` e
  intensidad) y una fila que cruza el break NO atribuye el tramo de pausa.

**Cómo**: `TaskSheetRowSpan.productId` + SELECT angosto `product_id`
(`lib/db/repos/task-sheets.ts`, sin ensanchar payload);
`dedupeIdenticalRowSpans` product-aware + `resolveIntraToleranceSeconds`
(fallback 180) + `classifyIntraRowNet` (sobre el remanente) +
`buildIntraBacheDetails`/`buildIntraExcessRanges` (`lib/services/task-sheets.ts`);
el fold de exceso usa `accumulateCortitoBucketsByMemberDate`/
`accumulateCortitoBucketsForGaps`/`accumulateFullExcessByPeriod`
(`lib/domain/baches.ts`: aporte = tramo COMPLETO, sin restar tolerancia —
la regla `max(0, pieza − M)` "R3" y sus acumuladores
(`accumulateExcessByPeriod`/`accumulateGapExcessByPeriod`/
`accumulateExcessBucketsByMemberDate`/`accumulateExcessBucketsForGaps`) se
ELIMINARON: había una sola regla, no dos) + `buildExcessRangesByMemberDate` con
merge intra + gate R4 (`lib/services/gap-excess.ts`); el fold mergea rangos
intra y el writer persiste, el overview recomputa en vivo
(`aggregateBachesOverview` lista el intra-bache con misma cobertura/
justificación). Work accounting: `calcRowWorkSeconds` (net-aware) +
`calcIntensity(windows, gap, M)` (`lib/domain/sheet.ts`, threaded por
`buildIntensityFromWindows`) y el writer `recomputeTaskSheetDates`
(`lib/services/task-sheets.ts`). Timeline: `sheetWindowsToUnified` +
`buildUnifiedDayTimeline` aportan `work = min(net, M)` y emiten el intra
`net − M` como gap del stream canónico (`work + intra = net`); el `buildTimeline`
del detalle de planilla hace lo mismo (clamp de la barra de trabajo + segmento
intra). Notificación `computeIntraTaskGaps` usa el MISMO `classifyIntraRowNet` y
el MISMO umbral que el inter (`NOTIFICATION_GAP_THRESHOLD_SECONDS` = 10 min
sobre el remanente; el DM de Slack arranca a los 20 min,
`SLACK_BACHE_MIN_SECONDS`).
Gate `productKey` trim alineado en `syncTaskSheet` +
`sheets-ingest.ts`. Lunch/break/meeting intactos; filas insert-only (revert =
revert de código).

**Reglas**: M sin columna nueva (si M diverge de tolerancia → migración
follow-up); intra `net−M` e inter `G` comparten `netRangesAfterPausesSec` +
`excessPeriodOfSecondsOfDay` + tope 1 h; un hueco ≥600 es bache y aporta 0
exceso; distinto producto non-empty nunca colapsa; **planilla y plataforma usan
la MISMA regla** (paridad R9.1): `G ≤ M` ignorado, `M < G < 600` cortito = `G`
completo, `G ≥ 600` bache. El aporte del cortito en el header/audit
(`excessContributionSeconds`) también es el tramo COMPLETO, para que el header
cierre con los buckets.

Tests: `tests/baches-intra-overtime.test.ts` (D 600/780, G 360/601, dedupe,
Mayra, R4, work `min(net,M)`) + `tests/sheet-row-dedup-product.test.ts` (SELECT,
claves, overview). Tests preexistentes que encodaban "el span es trabajo" (o el
aporte `pieza − tol.`) se re-anclaron al modelo vigente
(`sheet-row-span-is-work`, `sheet-duplicate-rows-dedupe`, `sheet-pauses-count`,
`tiempo-libre-regla-exacta`, `timeline-libres-reconcile`,
`timeline-header-modal-89`, `timeline-modal-reconcile-invariant`,
`cross-source-switches`, `bache-cross-surface-parity`, `seguimiento-*`,
`supabase-excess-domain`, `baches-overview-supabase-excess`).

## Header de planilla con INTRA + M por tarea en las timelines unificadas (2026-09-30)

**Qué**: el header de planilla (`"X libres · N pausas (N exceso · N bache)"`)
no sumaba el pieza INTRA (`net − M`) que sí pintan la timeline unificada y el
`% activo` — el mismo (persona, día) mostraba "0 pausas" arriba y un bache
abajo.

**Cómo**: `countCountedPauses` acepta un marcador por-pieza `alreadyNetted`
(default `false`, firma compatible): con `true` la pieza NO vuelve a pasar por
el piso de tolerancia (el remanente ya trae M restado; re-aplicarlo borraría
los remanentes `< M`). Los tres builders del header (`getTaskSheetView` rama
scoped, `getTaskMemberPauseNetForDates`, `getTaskPauseTotalsForRange`) ahora
suman, además de los huecos INTER, las piezas de `buildIntraExcessRanges`
(cortitos) y `buildIntraBacheDetails` (baches intra) — con la MISMA
cobertura/período que el fold de exceso (`intraCoveragePredicates`:
cobertura externa = switch; el cortito además respeta el gate R4 de la ventana
de un intra-bache padre). El recorrido usa la UNIÓN de días con hueco INTER o
pieza INTRA (un día con SOLO intra antes no se visitaba) y la carga de
cobertura incluye esos días. La identidad
`seconds === bacheSeconds + excessNetSeconds + offPeriodSeconds` no cambia.
Además, `getLiveCellStatusUnified` y `sheet-range-report` reciben el M real
(`tasks.max_gap_tolerance_seconds` / `SheetReportSource.maxToleranceSeconds`):
antes caían al default 180 para toda tarea.

**Reglas**: un tramo cubierto por otra iniciativa es switch, no pausa; el INTRA
no re-aplica el piso M; el conteo de PIEZAS puede diferir entre header de
planilla y timeline cuando el hueco INTER cruza break/lunch (planilla lo cuenta
como una pieza, la plataforma lo parte) — los SEGUNDOS y los tres términos
cierran. El listado del modal de planilla ya incluía el intra-bache (ver la
sección siguiente); el header de la TIMELINE también aplica `alreadyNetted`
(`DayTimelineGap.alreadyNetted` viaja en el gap `kind: "self"` del remanente y
`summarizePauseSplit`/`groupTimelineGapsByExcessBucket` lo clasifican con piso
0), así el timeline/`/seguimiento` cuenta el SAME remanente que el header de
planilla (antes un remanente `< M` — p. ej. 138 s con M=180 — lo contaba el
header de planilla y la timeline lo descartaba como micro).

Tests: `tests/baches-intra-header.test.ts` (día solo-intra, cortito, remanente
`< M`, intra+inter, cobertura externa, paridad de los tres builders, M por
tarea en las dos timelines).

---

## Modal con INTRA + umbrales de notificación 10/20 (2026-09-30)

**Qué** (dos fixes del mismo modelo):
1. **Modal completo (bug confirmado en datos reales)**: el modal `Baches ·
   <persona> · <tarea>` NO listaba la ventana intra-bache. Caso del snapshot
   (`data/tracker.db`, M6, 2026-09-30, Mayra Contreras, M = 180): header
   `1 h 44 min libres · 1 pausa (… · 1 bache)` y modal con SOLO el bucket de
   exceso de 2′ — los 1 h 44 del remanente `net − M` (6256 s) no aparecían.
   Causa raíz: `getBacheWindowsCore` (path planilla) construía `windows` SOLO
   con `buildGapDetails` (huecos INTER); el intra viajaba al header
   (`pauseTotals`), a la timeline y a los buckets, pero nunca a la lista.
2. **Notificaciones por canal**: in-app a los **10 min** y Slack a los
   **20 min**, para los DOS tipos (inter e intra). El intra usa el valor del
   MODELO (remanente `net − M`), no el span de la fila.

**Cómo**: el modal suma las ventanas de `buildIntraBacheDetails(rows, M, busy)`
(misma extracción que el header) con su veredicto de cobertura compartido
(`externalCoverageToSec` + `isCoveredByWindows`, la semántica de
`intraCoveragePredicates`): la ventana lleva `kind: "self"`, from/to = span de
la fila y `seconds` = remanente; un intra cubierto por otra iniciativa viaja a
`switches` (no totaliza). `NOTIFICATION_GAP_THRESHOLD_SECONDS` pasa de 15 a
10 min y `SLACK_BACHE_MIN_SECONDS` de 25 a 20; `INTRA_TASK_BACHE_MIN_SECONDS`
(15 min) se elimina: `computeIntraTaskGaps` usa el umbral in-app compartido, y
`detectSheetGaps` vuelve a emitir las señales intra junto a las inter
(watermark `gap:{taskId}:{memberId}:{date}:intra:{fromTs}`) con el mismo gate
de Slack y el mismo routing por célula. El path plataforma
(`detectSupabaseLongGaps`) ya cubría ambos tipos y hereda los umbrales nuevos.

**Reglas**: `Σ ventanas del modal + Σ buckets == header.seconds` (segundos
exactos, misma fuente); la banda `10 < x < 20` alerta SOLO in-app; una misma
ventana notifica una vez por canal (el DM sale únicamente cuando el in-app
creó fila); el display del modal redondea por ventana (`bacheMinutes`), así que
la suma de minutos mostrados puede diferir ±1′ del total formateado (los
SEGUNDOS cierran). El audit del modal de `/tasks/[id]` sigue saliendo de los
huecos servidos (los cortitos intra se ven en el modal de `/seguimiento`, que
los arma desde la timeline): mostrar el cortito intra en `/tasks/[id]` es
follow-up.

Tests: `tests/baches-modal-intra-reconcile.test.ts` (miembro CON intra-bache y
miembro SOLO con cortitos, header == modal == timeline, en la BD),
`tests/task-sheets-detectors.test.ts` (canales inter/intra 10/20, una vez por
canal) y `tests/bache-cross-surface-parity.test.ts` (contrato intra re-anclado
al modelo).

---

## PM Matcheadores: roster global + perfil read-only (2026-09-29)

**Qué**: `/pm/matcheadores` lista TODAS las personas agrupadas por célula
(orden célula+nombre, link estable por `personId`) y
`/pm/matcheadores/[personId]` compone seis bloques read-only: feedback,
calendario (ausencias 30d + reuniones 45d), vacaciones, tardíos (primer
ingreso vs 09:30 ART), suspensiones (`type=sanction`) y extras
(baches-overview filtrado por persona + últimos accesos). Entrada
"Matcheadores" en el raíl PM detrás de `requirePm()`.

**Cómo**: roster reusa `listMembersGlobalWithPerson` (una query) con sort
en página (`lib/domain/pm-matcheadores.ts`, patrón `listUnifiedCalendar`);
el perfil resuelve persona→N members con `listMembersByPersonIds` y compone
los loaders existentes en un `Promise.all` (cero migraciones, cero actions
importados). Estados loading/empty/error por bloque y ruta.

**Reglas**: roster-only en la lista (sin stats por fila = sin N+1); ventanas
30d por defecto y 45d para reuniones; `personId` es la clave estable.

---

## Mobile: login + dashboards de supervisor/PM (2026-09-28)

**Qué**: el gate de dispositivos de `proxy.ts` ahora bloquea **solo
`/mis-tareas/*`** (Mis tareas sigue desktop-only). El `/login` de
supervisores y TODOS los dashboards (supervisor y PM) abren desde el celu.
La página `/dispositivo-no-soportado` queda solo para el área de persona
(copy actualizado). El detector `isMobileOrTabletDevice` no cambió (sus
tests siguen verdes).

## Preview al compartir el link — `og:image` (2026-09-28)

**Qué**: el layout raíz declara `openGraph` + `twitter: summary_large_image`
con imagen `/og-image.png` (1200×630) y `metadataBase` desde `APP_URL` (en
prod ya está seteada; sin ella no hay base y el unfurl no resuelve).
**Falta el asset**: hay que guardar la imagen realizada en
`public/og-image.png` — sin ese archivo el link sale sin imagen. El matcher
del proxy ya excluye `.png`, así que el archivo se sirve directo. Nota:
Slack cachea unfurls de URLs ya compartidas; los links nuevos la traen al
toque.

---

## Badges de desvío reactivos al tramo (2026-09-25)

**Qué**: los badges de cada usuario (`tasks`/`taskTime`/`bache`) reaccionan al
toggle `Día | Mañana | Tarde` del encabezado: comparan el dato DEL TRAMO del
usuario contra el promedio DEL TRAMO (mismo `activeHeader` que pinta el
encabezado). Sin tramo elegido, comparan día contra día (como siempre).

- **Fuente**: `initiativePeriodUserStatsFromTimeline` (dominio puro) deriva los
  stats del tramo de la timeline YA cargada (0 queries): intervals no
  idle/bache por inicio + baches con regla de padre por inicio. Vale para
  planilla y plataforma, supervisor y PM (mismo componente).
- **Fallback**: el miembro sin tareas ni baches en el tramo usa su dato del
  día contra el promedio del tramo (documentado en el código).
- **UI**: `InitiativeDayHeader` acepta `period`/`onPeriodChange` (controlado);
  sin props mantiene su estado local. Tests:
  `tests/initiative-day-header-period-stats.test.ts`.

---

## Encabezado por tramos: Mañana/Tarde (2026-09-25)

**Qué**: el "Promedio del día" de cada iniciativa suma un toggle sutil
`Día | Mañana | Tarde` (default Día). Mañana **09:15–13:00** y Tarde
**14:00–17:00** ART — ventanas EXACTAS de exceso (`excessPeriodOfSecondsOfDay`,
reuso, sin ventanas nuevas). Una tarea (y un bache) pertenece al tramo donde
cae su **INICIO**; lo que arranca en el almuerzo/fuera de horario no entra a
ningún tramo (solo al Día). **El Día NO cambia** (verificado con datos reales:
M6 33 usuarios / 4054 tareas / 122.8 /usuario / 2 min / 34 min baches).

- **Plataforma**: `headersFromDeliveries` parte las entregas por el tramo del
  inicio (`submitted_at − duration_seconds`) y agrega cada subset con la MISMA
  capa canónica (`aggregateMemberDeliveries` + `computeInitiativeDayHeader`).
- **Planilla**: `initiativePeriodHeadersFromTimelines` (dominio puro) deriva
  los tramos de las timelines YA cargadas (0 queries nuevas): tareas =
  `intervals` no idle/bache cuyo inicio cae en el tramo; baches = gaps con la
  regla de padre (≥10 min neto) cuyo inicio cae en el tramo.
  `getSheetGlobalDayHeaders` lo pliega en el header global.
- **UI**: `components/feature/seguimiento/initiative-day-header.tsx` (mismo
  componente supervisor/PM — paridad por construcción) con botones de texto
  sutiles (`aria-pressed`, sin bordes/fondos). Tests:
  `tests/initiative-day-header-periods.test.ts`.

---

## Agregado horario incremental con triggers (rows-read, 2026-09-25)

El `Top Queries` de Turso del 25/9 mostró ~5.2K recomputes/día de
`task_hourly_starts` (DELETE+INSERT) leyendo ~63M filas: el ingestor pushea
cada 5 min por planilla y cada batch con cambios re-derivaba el agregado de
SUS fechas enteras. La solución vigente (migración 089) mantiene el agregado
**incrementalmente con 4 triggers** sobre `task_sheet_rows` (INSERT suma,
DELETE resta y limpia el bucket en 0, UPDATE mueve de a pares con guards de
NULL en ambos lados). `recomputeHourlyStartsForDates` queda como **repair
manual explícito** para scripts que corrigen históricos. El agregado solo lo
leía el service viejo de analytics (`queryHourlyByDate`, ritmo por hora); desde
el rediseño de `/analytics` (2026-10-13) quedó sin consumidor de UI. Tests:
`tests/hourly-starts-cooldown.test.ts` (triggers: pushes consecutivos,
NULL/legacy, claves de agrupación, DELETE exacto y reconcile de la
migración) + contrato en `tests/analytics-hourly-aggregate.test.ts`.

---

## Analíticas por iniciativa — tiempos por usuario (2026-10-13)

**Qué**: `/analytics` dejó de ser la vista de planilla con conteos y ritmo por hora (se borró `analytics-dashboard.tsx`) y pasó a ser una experiencia por INICIATIVA (planilla o plataforma): hero con el neto y la composición bruto→pendiente, **serie diaria en área** (Neto/Bache/Justificado por día, kit mono), **registro por tiempo neto (todos los usuarios)** y tabla **Inicio · Fin · Días · Bruto · Bache · Justificado · Neto** por usuario con fila Total. **Todo acotado al rango `desde`/`hasta`** (default HOY, presets Hoy/7d/30d vía `resolveDateRange`), selector de iniciativa en popover con búsqueda (grupos Planillas / Plataforma) y filtro de célula (default la del supervisor; PM ve todas). Segunda iteración: **foco Por usuario** (división del member entre iniciativas, plataforma vía personId/matches RPC + planilla por member_id; picker agrupado por célula). El comparativo de % de trabajo por hora (105) y su pipeline se agregaron y se removieron el mismo día ("no aporta"): la tabla queda como historia. La card "Por día" solo aparece con rangos de más de un día. Tercera: en la vista por usuario el **bruto total es EFECTIVO** (unión real de intervalos por día — las iniciativas no se pisan: plataforma con entregas crudas ganadoras vía index de usuario, planilla con tramos de `task_sheet_rows`), con columna **Solapado** por fila y conciliación suma → solapado → efectivo visible. Cuarta: la vista **por iniciativa** usa la MISMA unión por (usuario, día) — auditoría M6 2026-10-09: 277 filas solapadas sumaban 7 h 18 vs unión 4 h 56 — para que las dos vistas coincidan. Quinta (2026-10-13, "optimizado desde el principio"): agregado persistido **`initiative_user_time_days`** (106 — `union_seconds` + tramos fusionados por (día, iniciativa, usuario)), mantenido por `recomputeDeliveryDaily` y el writer único de planilla; las vistas leen SOLO agregados (cero crudos al render).

**De dónde sale cada número** — todo persistido, 0 agregación de crudos al render:
- Bruto y bache DEL RANGO: agregados DIARIOS recortados — plataforma: `initiative_delivery_daily` (**bruto VÁLIDO por día, `sum_valid_duration`, 104** — excluye tareas abiertas de un día para otro, auditoría franco.gegon 2026-10-09; `sum_duration` crudo queda para consumidores previos) + `initiative_daily_gap_stats` (bache por día, 084); planilla: `task_daily_stats` (bruto = `avg_elapsed × rows`, bache = `total_gap_seconds`). OJO modelo canónico: el bache incluye `self` de tareas ≥ 10 min (tarea-y-espera de `buildNetGaps`) — el neto clampa en 0 con frecuencia en plataforma; es el modelo vigente, no un defecto de la vista.
- Justificado: Σ minutos activos de `gap_justifications` por ancla (`sumActiveJustificationMinutes`; `member_id` en planilla, `person_id` en plataforma).
- Neto y pendiente: `lib/domain/initiative-times.ts` (bruto − (bache − justificado), clamp 0).
- Horario típico: promedio por día del inicio de la PRIMERA tarea y la entrega de la ÚLTIMA tarea **de esa iniciativa** (la rotación diaria entre iniciativas no mezcla). Plataforma: `initiative_delivery_daily.first_start_at` (migración 103, mantenida por el fold 077/078) + `last_submitted_at`. Planilla: `task_daily_stats.coverage_start/coverage_end`.

Tests: `tests/initiative-times.test.ts` (puros), `tests/initiative-times-service.test.ts` (rango + horario, rama plataforma) + `tests/analytics-deliveries-aggregate.test.ts` (fold diario/104/105 + migraciones). Pendiente conocido: `lib/services/analytics.ts` (v1) quedó sin consumidor de UI, igual que `task_hourly_starts`; deuda de tests: rama planilla/justificados/célula del service y `getUserTimes` con member+matching real.

---

## Gráfico de área por iniciativa: tareas por franja horaria (2026-09-25)

**Qué**: `SeguimientoRangeReport` (mismo componente en `/seguimiento` y
`/pm/seguimiento`, paridad supervisor/PM) muestra un gráfico de área con **una
curva por franja del turno** y un selector **con buscador interno en el dropdown** para comparar **una
célula entera o un usuario** contra el **promedio de la iniciativa** (verde =
línea de referencia; la selección = azul). Con rango de **un día** el gráfico
vive **entre "Día en línea" y "Focos de hoy"** del día; con varios días va
arriba del rango (el dato promedia el rango, no un día).

**Cómo**:
1. **Franjas** (`INITIATIVE_HOURLY_BUCKETS`, `lib/domain/initiative-hourly-tasks.ts`):
   `09:15–10` (45′), `10–10:30` … `16:30–17` (30′) y `17–17:05` (5′), en segundos ART
   del día. El tooltip aclara los minutos disponibles de las franjas parciales.
2. **Métrica**: por franja, **promedio de tareas por usuario activo**. Se cuenta
   **1 tarea por unidad de trabajo** (delivery de plataforma = 1; ventana/fila de
   planilla = 1) en la franja donde cae su **INICIO**; el denominador son los
   usuarios activos del scope ese día (con ≥ 1 tarea) — misma convención que
   `computeInitiativeDayHeader`. Con varios días, promedio por los días **con
   movimiento** del scope (un solo día ⇒ /1).
3. **Series (2)**: `Promedio iniciativa` (siempre) + la selección. El selector
   arranca en la célula en vista (`celula`) si está en los datos; si no, la
   primera opción.
4. **Eje Y FIJO**: `yMax` = máximo sobre todos los scopes (iniciativa + cada
   célula + cada usuario) redondeado hacia arriba a múltiplo de 5 (mínimo 5).
   `MonoRoundedAreaChart` ganó props opcionales y retrocompatibles `yDomain`,
   `yTickCount` y `tooltipLabel`; el default no cambia el comportamiento previo.
5. **0 queries nuevas**: `SupervisorRangeReport` gana `hourlyTasks` y se
   construye en `buildRangeReport` (plataforma, con las entregas YA cargadas:
   inicio = `submitted_at` − `duration_seconds`, y el roster global YA cargado
   para cubrir todas las células) y en `buildSheetRangeReport` (planilla, con
   las `workWindows` YA cargadas y la célula del `detail`). En la vista de
   planilla acotada a una célula el detalle ya cargado trae solo esa célula,
   así que el gráfico reusa el MISMO fetch global que ya hace el encabezado
   (`getSheetGlobalDayHeaders`, que ahora también devuelve `hourlyTasks`) para
   que "promedio iniciativa" cubra todas las células sin una query extra.

**Tests**: `tests/initiative-hourly-tasks.test.ts` (franjas incl. parciales,
conteo por inicio, promedio por usuario activo, multi-día, `yMax` fijo, usuario
sin tareas, series del chart y render del título/selector).

---

## El dashboard PM consume la capa canónica de baches (2026-09-25)

**Decisión**: `/pm` deja de leer `task_daily_stats.total_gap_seconds` con el
split propio `splitJustified` y pasa a proyectar el MISMO agregado canónico que
`/pm/seguimiento/baches` y `/members/baches` (`loadBachesOverview` →
`BacheCelulaGroup[]` + `summarizeBacheTotals`). Una sola carga por render
(rango + célula) alimenta KPI, zona roja, ranking/top-10, insights y donut vía
`buildPmBacheSummary` (`lib/services/pm-dashboard.ts`, función pura). El "número
del supervisor" para el mismo scope es `Σ netSeconds`, así que ambos lados no
pueden divergir.

**Antes / después**:
- Antes: baches de planilla desde stats persistidos; split por agregado
  (`(task, member[, día])`), SIN piso ≥10′ al residuo justificado y SIN exceso.
- Después: recálculo en vivo desde `task_sheet_rows` con `buildGapDetails`; piso
  ≥10′ al residuo de cada ventana, justificado POR VENTANA (minutes-aware), y
  exceso por período sumado al neto. El KPI es `round(Σ netSeconds / 60)`.

**Datos**: `task_daily_stats` SIGUE usándose solo para DONE counts de
iniciativas y para el snapshot "quién trabaja en qué"; los baches ya no se leen
de ahí. El filtro de célula de los baches es el del roster (`member.celula`, la
misma fuente que `celulaByPersonIndex`), aplicado por la capa canónica para
garantizar paridad con el supervisor.

**Diálogos**: ya eran paridad por construcción (`BachePersonDialog` +
`getBacheWindowsAction` + `ExcessJustifyList`) y no se tocaron.

**Verificación**: `tests/pm-baches-summary.test.ts` (puro, sin BD) fija piso,
justificado por ventana, exceso y corte del top-10; y
`scripts/_diag-pm-parity.ts` (temporal, READ-ONLY) comparó PM ↔ supervisor con
delta 0.

---

## Filas repetidas de planilla no suman dos veces (2026-09-25)

**Decisión**: si el insumo repite la MISMA fila (`Timestamp_Start|Timestamp_End`
exactos, aunque cambie id/site), el span cuenta UNA sola vez en el modelo de
pausas y en las ventanas de trabajo. Se colapsa dentro de cada (miembro, fecha)
en `buildGapDetails` (antes de los gaps inter-lote) y en `buildTaskWindows`. NO
se tocan el listado crudo de filas ni el conteo de tareas (M6 cuenta por site).

**Aclaración de pausas (misma decisión)**: las pausas oficiales se descuentan
SOLO de los huecos (separación entre tareas, vía `splitGapByWindows`, ya
implementado); si hay trabajo cargado dentro del break/almuerzo, ese tiempo
CUENTA como trabajo — la fila es evidencia. `workSeconds` sigue siendo el span
crudo de cada ventana de trabajo.

**Caso real** (M6 · Célula 5 · 2026-09-16): Martina Lapenta tenía
`10:51:00→11:20:13` duplicada; el total de la célula pasa de 1253' a 958' de
trabajo (−295' de spans repetidos). Verificación: `scripts/_diag-pausas.ts`
(temporal, READ-ONLY) y `tests/sheet-duplicate-rows-dedupe.test.ts`.

---

## % activo = trabajo / (trabajo + libres PENDIENTES) (2026-09-25)

**Decisión**: el "% activo" del header mide `trabajo / (trabajo + libres
pendientes)` con el MISMO `pendingCountedSeconds` que cierra el header/footer
(modelo de pausas). Los **justificados NO penalizan** (quedan fuera de ambos
términos) y los **micro-huecos bajo la tolerancia** de la vista tampoco cuentan.
Helper único: `activePctOfPending` (`lib/domain/baches.ts`), consumido por
`MemberTimeline`; los builders exponen el ratio viejo como `totals.activePct`
(comentado como LEGACY en el tipo).

- **Antes**: `trabajo / (trabajo + Σ gapSeconds)` — sumaba TODOS los huecos
  (micro incluidos) → el mismo día mostraba `1 h 31 min libres` y un % calculado
  con 2 h 27 min de inactividad (98 micro-huecos de ~1' en Santiago Salinas).
- **Caso real** (Santiago Salinas · M6 · 2026-09-16): 44% → **73%** (177' de
  trabajo, 1 h 6 min pendientes = 2 baches 15'+11' + exceso 14'+26'; 25'
  justificados afuera). Célula 5: Mailén 80→95 · Benjamín 83→100 · Franco 81→98
  · Martina 85→98 · Eduardo 70→94.
- **Verificación**: `tests/active-pct-pendientes.test.ts` (helper + render: un
  micro-hueco no baja el %, un bache justificado no penaliza).
- **Follow-up (decisión del dueño)**: (a) si el numerador debe descontar además
  breaks/almuerzo que caen DENTRO de una fila (hoy el trabajo es el span crudo);
  (b) si el almuerzo restado debe ser 13:00–14:00 (60') en vez de 12:55–14:05
  (70' con gracia); (c) filas repetidas de planilla que hoy se suman dos veces.

---

## El span de una fila de planilla es TRABAJO, nunca un bache (2026-09-25)

> **Superseded por el modelo bache-overtime-in-tarea (2026-09-30, ver arriba)**:
> el span de una fila NO es todo trabajo — aporta `min(net, M)` y su remanente
> `net − M` es el bache/cortito intra (lo emiten `buildIntraBacheDetails` /
> `computeIntraTaskGaps`, no `buildGapDetails`). Lo que sigue vigente de esta
> sección: `buildGapDetails` NO emite el span de la fila como hueco
> entre-tareas.

**Decisión**: el span de UNA fila de planilla (una tarea del operador) es
TRABAJO. `buildGapDetails` ya no crea la ventana de bache "intra-tarea" que
antes generaba con el span de toda fila ≥15 min; el bache queda SOLO entre
tareas (gap fin→inicio, o fin→fin del mismo lote con `Timestamp_Init` igual).

**Por qué**: esa rama duplicaba el mismo minuto. El timeline unificado ya
descartaba el hueco solapado —la barra de trabajo de la propia fila lo cubre—
y los KPIs tampoco lo contaban, pero `getBacheWindowsCore` (el modal de
planilla) SÍ lo listaba como bache. Resultado: el modal mostraba "justificados
31'" mientras el header y los KPIs contaban 0'.

**Consecuencia**:

- Modal == timeline == KPIs: una sola lectura del mismo día.
- Las justificaciones ya guardadas sobre esas ventanas quedan HUÉRFANAS: no
  aplican a ninguna ventana vigente. `getBacheWindowsCore` las lee igual (las
  2 queries acotadas por rango ahora corren aunque no haya ventanas) y las
  expone en `orphanJustifications`: se listan aparte en el modal bajo
  "Ya no aplican (N)", NO suman a ningún total (`totalMinutes` intacto) y su
  autor puede anularlas con el mismo flujo `voidGapJustificationAction`.
- `computeIntraTaskGaps` (señales de notificación) ya no tiene umbral propio:
  desde 2026-09-30 usa el mismo umbral in-app (10 min) sobre el remanente
  `net − M`, y `detectSheetGaps` vuelve a emitir sus señales junto a las inter
  (el aviso sin contraparte visual se resolvió porque la timeline TAMBIÉN
  emite/pinta ese remanente como gap `kind: "self"`).

**Caso real verificado** (planilla M6, 2026-09-16): Martina Lapenta 31' → 0'
(su ventana 14:06→14:37 pasa a la sección "Ya no aplican"), Franco Gegon 21' →
0' (14:08→14:29 huérfana), Santiago Salinas 25' = 25' (ventana real entre
tareas 12:49→14:24) y Eduardo Cardoso 33' = 33' (12:45→14:28). El script
`scripts/_diag-sheet-20260916.ts` ya no reporta líneas DIVERGENCE.

**Dónde**: `lib/services/task-sheets.ts` (`buildGapDetails`),
`lib/actions/pm-dashboard-core.ts` (`getBacheWindowsCore` +
`OrphanBacheJustification`), `components/feature/pm-dashboard/detail-dialogs.tsx`
(sección "Ya no aplican"), `tests/sheet-row-span-is-work.test.ts`.

---

## Unidad TRAMO para el header (2026-09-28) — SUPERADA la entrada del hueco PADRE de abajo

**Decisión del usuario (bug 21 vs 17)**: el header muestra lo mismo que el
modal. Traza verificada: hueco 10:55→11:26 partido por el break en tramo
pre-break 10:55→11:00 (~4-5') + tramo superviviente ~12'; el header sumaba el
padre entero (16') + cortitos + 1 micro-exceso = "21 min libres · 5 pausas
(4 excesos · 1 bache)", mientras el modal lista solo el tramo superviviente +
3 cortitos (2+2+1=5) = 17 min · 4 pausas.

**Regla**: `countCountedPauses` / `summarizePauseSplit` /
`justifiedBacheSecondsOf` (`lib/domain/baches.ts`) clasifican por TRAMO —un
tramo es bache solo si ÉL llega a 10 min (mismo filtro que `buildNetGaps`
counted)—. El tramo sub-10 de un padre bache no aporta bache ni exceso (gate
R4.3 intacto): queda oculto en ambas superficies por igual. Además el exceso
cuyo aporte neto redondea a "0 min" no cuenta como pausa (mismo filtro que el
audit del modal), aunque sus segundos siguen en el término. Lógica de
justificación/switches/cobertura y agrupación de buckets intactas; solo cambia
la unidad del total del header/footer (`reconcileFooterTotals` cierra por
construcción).

- Números del caso 15:41→16:21: bache bruto **45'** (19' justificado + 26'
  pendiente), exceso 40', fuera 0, libres **85' (1 h 25)**, pendientes **66'
  (1 h 6 min)**, justificados **19'**.
- `parentKey` se conserva en la firma por compatibilidad pero ya no agrupa
  tramos para los totales.

## Hueco PADRE como unidad canónica del bache (2026-09-25) — SUPERADA por la entrada de arriba

**Decisión**: el hueco PADRE es la unidad del modelo de pausas. Una ventana
justificada ≥10 min netos partida por almuerzo/break en tramos (p. ej. 19' + 6')
es UN bache: cada tramo visible aporta su duración completa al término bache y
sus minutos justificados, y el hueco cuenta como un bache aunque ningún tramo
llegue solo a 10 min.

- `countCountedPauses` (`lib/domain/baches.ts`) agrupa tramos CONSECUTIVOS que
  comparten `parentKey` y clasifica el run por el neto del padre
  (`parentNetSeconds` o la suma de sus segundos): si el padre es bache, los
  tramos suman a `bacheSeconds` (cero exceso) y el run aporta 1 a `bacheCount`
  (o uno por tramo que clasifique bache, si los hay). Sin `parentKey`, el gate
  R4.3 por `parentNetSeconds` atribuye igual el tramo sub-10 al bache del padre.
- `justifiedBacheSecondsOf` y `summarizePauseSplit` cuentan un tramo si su PADRE
  es bache (o sus propios `seconds` cuando no hay padre), así los minutos
  justificados del tramo sub-10 ya no se pierden.
- Números del caso reportado: bache bruto **51'** (25' justificado + 26'
  pendiente), exceso 40', fuera 0, libres **91' (1 h 31)**, pendientes **66'
  (1 h 6 min)**, justificados **25'**. Cierra `justificados + pendientes =
  libres`.
- Superficies que YA usaban el padre como unidad (coherentes con la regla): la
  fila "Justificados (1)" del modal (`detail-dialogs.tsx`, `window.minutes`),
  `buildSingleModalGaps` (`member-dialog.tsx`, cabecera "Baches del día") y la
  ventana guardada en DB.

**Por qué la entrada de abajo quedó en 85/19**: clasificaba por TRAMO —el gate
R4.3 descartaba el tramo sub-10 del término bache y el split de justificados no
le atribuía minutos—, así que el bruto daba 45' y el justificado 19'. Queda
SUPERADA por esta entrada.

---

## Baches/exceso: causa raíz del 60 vs 66 y fuente canónica única (2026-09-25) — SUPERADA por la entrada de arriba

**Síntoma autoritativo** (mismo usuario/día): header `1 h pendientes · 25 min
justificados · 18 pausas (15 excesos · 3 baches)`; filas del modal `16:17→16:32
(15′) + 14:51→15:02 (11′) = 26′` pendientes de bache; buckets de exceso `14′ +
26′ = 40′`. El pendiente reconstruible desde las filas es **66′ (26 + 40)**,
pero el header/footer mostraban **60′** (bache 20′ + exceso 40′).

**Causa raíz exacta (verificada con fixture)**: el header (`MemberTimeline`)
computaba el split pendiente/justificado con DOS sumatorias incompatibles:
- `countCountedPauses` cuenta un gap como bache solo si clasifica como bache y
  su hueco PADRE no es bache (gate R4.3). Un tramo sub-10-min de una ventana
  justificada partida por una pausa queda FUERA de `bacheSeconds`.
- `timelineGapSplit` (usado por `timelinePauseReconcile`) sumaba `seconds` de
  TODO gap marcado `justified`, **incluido ese tramo sub-10-min**.
Así, una ventana padre justificada de 25′ netos partida por el break
16:00–16:15 en 19′ + 6′ descontaba 25′ de un bruto de 45′, dejando 20′ en lugar
de 26′. El header restaba 6′ de más: `pendingBacheSeconds = bacheSeconds −
justifiedBacheSeconds` con `justifiedBacheSeconds` inflado por el tramo de 6′.
El round anterior (commit `632bb1b`) "cerró" el total de 60 derivando el bruto
del propio pendiente (`bruto = justificado + pendiente`), lo que enmascaró la
divergencia en vez de arreglarla. **Números de esa iteración (SUPERADOS por la
entrada de arriba): 66′ pendientes** (26′ bache + 40′ exceso) y **19′
justificados** (solo el tramo bache de la ventana), libres 85′. Con el hueco
PADRE como unidad son 25′ justificados, 51′ de bache bruto y 91′ libres.

**Fuente canónica única (fix)**:
1. `summarizePauseSplit` (`lib/domain/baches.ts`): recorre los gaps UNA vez con
   el MISMO clasificador (`countCountedPauses`) y atribuye segundos justificados
   SOLO a los gaps contados como bache (unidad TRAMO en esta iteración; hoy la
   unidad es el hueco PADRE — ver entrada de arriba). Devuelve bache/exceso/fuera
   brutos + justificados + pendientes + `pendingCountedSeconds`.
   `justifiedBacheSecondsOf` es el helper compartido para superficies que ya
   tienen los gaps.
2. `timelinePauseReconcile` (`member-timeline.tsx`) es ahora un wrapper delgado
   del motor: header, footer del modal (`ExcessJustifyList.reconcile`) y planilla
   consumen la misma cuenta.
3. `buildSingleModalGaps` (`member-dialog.tsx`) matchea también la ventana PADRE
   de un gap partido por pausa (paridad con `buildDayTimeline`), así las filas del
   modal y el header no divergen en ventanas justificadas partidas.
4. `task-sheet-detail.tsx` calcula `justifiedBacheSeconds` con
   `justifiedBacheSecondsOf` (solo gaps bache; hoy con la unidad PADRE) en vez
   de sumar todo gap con minutos justificados.
5. **Sin términos derivados por resta**: cada número sale de su fuente; la
   identidad `justificados + pendientes = libres` cierra sola.

**Invariante (obligatoria)**: para el mismo (persona, día, iniciativa):
`header.pendientes == Σ(filas del modal) == bachesPendientes + excesoPendiente +
fueraDePeríodo`, con `bachesBruto ≡ bacheJustificado (unidad PADRE: 51′ = 25′
just + 26′ pend en el caso corregido) + bachePendiente`. Cubierta por `tests/bache-cross-surface-parity.test.ts`
(header `buildDayTimeline`+`timelinePauseReconcile` vs filas
`buildSingleModalGaps` sobre las MISMAS deliveries) y
`tests/timeline-modal-reconcile-invariant.test.ts` (reconstrucción independiente
del término bache + caso exacto del usuario corregido).

### Matriz de superficies (minutos/conteos de bache/exceso)

| Superficie | Archivo | Fuente del dato | Redondeo | ¿Descuenta justificados? | Filtro |
|---|---|---|---|---|---|
| `/seguimiento` fila usuario (header "Día en línea"), supervisor y PM | `components/feature/seguimiento/member-timeline.tsx` (`MemberTimeline` compact) | `timelinePauseReconcile` → `summarizePauseSplit` sobre `report.timelines[key]` (`buildDayTimeline`) | `formatBacheMinutes` (round) | Sí (neto, gaps bache + exceso período) | célula/schema/fecha de la vista |
| `/seguimiento` tabla "Focos" (Bache/Total) y stacked | `components/feature/seguimiento/seguimiento-view.tsx` | `stats.baches` / `stats.dayTotalSeconds` → `summarizeBacheTotals` (`bache-summary.ts`) | round | Sí (minutes-aware, piso ≥10′ sobre el residuo) | ranking de la vista |
| `/seguimiento` modal drill-down (header + filas + footer) | `components/feature/seguimiento/member-dialog.tsx` + `excess-by-period.tsx` | UNA acción `getMemberDayDetailAction` (deliveries + externalWork + timeline + ventanas/switches/exceso/audit/reuniones) → header/footer `timelinePauseReconcile`; filas `buildSingleModalGaps` (mismo `buildNetGaps`, mismas reuniones y switches con `fromMs`/`toMs` exactos); audit `groupTimelineGapsByExcessBucket`; footer `reconcileFooterTotals` | `formatBacheMinutes`/`bacheMinutes` (round) | Sí (header y filas, minutos almacenados) | persona/día/schema |
| `/seguimiento` planilla agregada + `/tasks/[id]` | `components/feature/task-sheet-detail.tsx` | `pauseTotals` del server (`countCountedPauses`) + `pendingTaskDayLibres` + `justifiedBacheSecondsOf` + `groupSheetGapsByExcessBucket` | round | Sí (ventana + exceso período) | miembro/día/tarea |
| `/members/baches` y `/pm/seguimiento/baches` | `components/feature/baches/baches-view.tsx` + `lib/services/baches-overview.ts` | `summarizeBacheTotals` sobre `summarizeInitiativeDay` + `splitByCoverage` + `accumulateExcessBucketsByMemberDate` | round | Sí (neto, cap 1 h/período) | rango + célula |
| Dialogs PM (`BachePersonDialog`, dashboard PM `/pm/[userId]`) | `components/feature/pm-dashboard/detail-dialogs.tsx` + `lib/actions/pm-dashboard-core.ts` | `getBacheWindowsAction` (`buildNetGaps` piso 10′, `bacheMinutes`, `clampedExcessJustificationSeconds`) + `ExcessJustifyList` con `reconcile` de `timelinePauseReconcile`/`pendingTaskDayLibres` | `bacheMinutes` (round) | Sí (minutos almacenados por ventana/bucket) | persona/día/tarea |
| `/iniciativas` métricas (Bache / Prom. bache) | `components/feature/baches/initiative-metrics.tsx` + `lib/services/baches-metrics.ts` | `formatBacheMinutes(user.bacheSeconds/avgBacheSeconds)` sobre `initiative_user_metrics` (agregados DIARIOS persistidos: `task_daily_stats.total_gap_seconds` en planilla, `initiative_daily_gap_stats.bache_seconds` en plataforma — bache ≥10′ bruto, pre-justificación, NO el overview) | round | No (bruto, histórico completo) | iniciativa + usuario (todo el histórico) |
| `/analytics` (tiempos por iniciativa, rediseño 2026-10-13) | `app/analytics/page.tsx` + `lib/services/initiative-times.ts` | Bruto VÁLIDO (`sum_valid_duration`, 104) + `bache_seconds` de agregados diarios recortados al rango (`initiative_delivery_daily` + `initiative_daily_gap_stats` en plataforma; `task_daily_stats` en planilla) + justificados Σ `gap_justifications` activos (`sumActiveJustificationMinutes`, por día y rango) | `formatDuration` (floor) para duraciones / HH:MM con minuto redondeado para horarios | Sí (muestra justificado y neto = bruto − bache pendiente, clamp 0) | iniciativa × usuario × rango desde/hasta (default hoy), recorte por célula antes de totales y serie |

**Nota de política conocida (seguimiento)**: los KPIs agregados
(`summarizeBacheTotals` vía `stats`) aplican el piso ≥10′ al RESIDUO de un bache
parcialmente justificado (un resto < 10′ no cuenta como bache pendiente), mientras
que el header/filas del día muestran el resto crudo. Es una diferencia de política
deliberada del neto agregado, no una divergencia de fuente; queda como follow-up
si el producto quiere que el header adopte el mismo piso.

**Verificación (de esa iteración, superada)**: `npx tsc --noEmit` limpio;
`npx eslint` 0 errores en tocados; `npm run build` verde;
`tests/bache-cross-surface-parity.test.ts` + `tests/timeline-modal-reconcile-
invariant.test.ts` (caso exacto de entonces: 85 = 45 baches [19 just + 26 pend] +
40 exceso, header 66′ — hoy 91 = 51 [25 just + 26 pend] + 40) verdes. Fallos
preexistentes ajenos: `sheet-rows-read-indexes` (plan SQLite del entorno) y
flakiness de `ingest-jobs`/`slack-notifications` al correr la suite completa.


---

## 85 vs 66 (R5): la sección "fuera de período" del modal no se renderizaba (2026-09-25)

**Síntoma autoritativo**: header del timeline `1 h 25 min libres · 18 pausas
(15 excesos · 3 baches)` vs modal del mismo usuario/día con 15′ + 11′ + 14′ +
26′ = 66: los 3 gaps "fuera de período" (~19 min) que el header suma no
aparecían en el modal.

**Diagnóstico (causa raíz, verificada)**: la sección "fuera de período" se
derivaba de un prop OPCIONAL `auditByBucket`. Solo dos superficies lo
construían (`SeguimientoReport` de planilla agregada y `MemberDayDialog`); los
otros cuatro callers de `BachePersonDialog` (`task-sheet-detail`,
`baches-view`, `initiative-metrics`, `alert-cards`) NO lo pasaban → el modal
descartaba en silencio el tercer término del header. Además el modal no tenía
un total de cierre, así que cualquier residuo quedaba invisible. La aritmética
del grouper y del header es idéntica para la MISMA timeline (verificado por
fuerza bruta: la única diferencia es el filtro de filas que redondean a 0 min).

**Qué se implementó** (0 queries nuevas, tokens/dark mode intactos, paridad
planilla/plataforma y supervisor/PM):
1. **Fuente única de reconciliación**: `timelinePauseReconcile`
   (`member-timeline.tsx`) extrae la matemática del header y devuelve los tres
   términos PENDIENTES + el total. `MemberTimeline` la usa para el header; los
   diálogos la usan para el footer, así `total == header.libres` por
   construcción.
2. **Footer de cierre** en `ExcessJustifyList`: "Total X min · N baches + M
   exceso + K fuera de período" (suma de sus propios términos). Presente en
   `MemberDayDialog`, `BachePersonDialog` (planilla agregada) y
   `BachePersonDialog` (planilla por tarea).
3. **Sección fuera asegurada**: `outsidePeriod` first-class (merge por `key`
   con el mapa) + `groupSheetGapsByExcessBucket` para que `TaskSheetDetail`
   arme el audit y el fuera de período desde sus `gapDetails` YA cargados
   (stamps ART → ISO con `sheetStampToArtIso`; cubiertos excluidos).
4. **Azul del justificado en planilla agregada**: `buildSheetRangeReport`
   pasaba las ventanas a la timeline unificada SIN `justifiedKeys`, así que el
   bache justificado no se pintaba azul ni se neteaba en el header de esa
   superficie. Ahora propaga `date` + `justifiedKeys` (misma vista que
   plataforma).

**Invariante (obligatoria)**: `header.libres == Σ(secciones del modal) ==
baches (justificados + sin justificar) + exceso por período + fuera de
período`. Cubierta por `timeline-modal-reconcile-invariant` en varios casos
(sin justificados, bache justificado, exceso justificado, cubiertos por otra
iniciativa, tramo sub-10 de padre bache).

**Verificación**: caso usuario 85 = 66 visibles + 19 fuera con el conteo
15 = 12 + 3 (segundos exactos como el caso 89); SSR del modal con la sección
fuera, su total de sección (19′) y el total de cierre (1 h 25); header de la
barra 1 h 25; clase azul `bg-blue-500/60` en la barra del justificado.
`npx tsc --noEmit` limpio; `npx eslint` 0 errores en tocados (5 warnings
preexistentes); sweep 849 tests / 847 pass (2 fallos preexistentes verificados
en árbol limpio: `sheet-rows-read-indexes` plan SQLite y un fallo a nivel
archivo por concurrencia); `npm run build` verde.

---


**Qué resuelve** (reporte autoritativo): header del timeline 1:29 (89 min) vs
modal del mismo usuario/día con 66 netos (justificado 12:49→14:24 de 25′; sin
justificar 16:17→16:32 de 15′ y 14:51→15:02 de 11′; exceso mañana 14′ + tarde
26′; cuenta del usuario 25+15+11+14+26 = 91 − 25 = 66).

**Diagnóstico término por término** (fijado en `timeline-header-modal-89`):
- El justificado de 25′ SÍ se descuenta en el header: el self ancla por bounds
  de la tarea y la vista pasa `justifiedKeys` (sin keys el mismo día da
  6840 s = 1 h 54 de pendiente, con keys 5340 s = 1 h 29). Descartada la
  hipótesis del descuento faltante.
- Redondeos (`bacheMinutes`, round por término vs round del total): acotados a
  ±1 min por término, no explican 23 min.
- Los 23 min = 1380 s de excesos fuera de período (09:15–13:00 / 14:00–17:00):
  el header los suma (`offPeriodSeconds`) y el modal los listaba en su sección
  dedicada SIN total — el usuario sumó 26 + 40 y no pudo cerrar 26 + 40 + 23
  = 89. Sin divergencia aritmética en este día; la historia no se podía
  rearmar a mano.
- Ejes latentes reales (no activos ese día, corregidos igual): (a) tramos
  sub-10-min de un padre bache (hueco que cruza almuerzo/breaks con neto ≥ 10
  min) contaban como exceso en header/audits mientras los buckets del server
  los gatean a 0 por hueco (R4.3); (b) justificado por ventana padre nunca
  matcheaba sus tramos partidos en la timeline; (c) la vista de plataforma
  usaba tolerancia fija 120 en la UI mientras buckets/stats usan la tolerancia
  propia de la iniciativa (085).

**Qué se implementó** (0 queries nuevas, tokens/dark mode intactos, paridad
planilla/plataforma y supervisor/PM por construcción):
1. **Gate R4 por hueco en header + audits**: `pushSplit` (`buildNetGaps`)
   calcula el neto del padre y lo sella por tramo (`NetGap.parentNetSeconds` →
   `DayTimelineGap.parentNetSeconds`, también en la unificada); lo aplican
   `countCountedPauses`, `groupTimelineGapsByExcessBucket` y `excessAuditGroups`
   (tramo sub-10 de padre bache ⇒ 0 exceso, sin tocar el término bache que ya
   cuenta por tramo como el modal). Sin el campo todo queda como antes
   (planilla intacta).
2. **Justificado por ventana padre**: el match por tramo se conserva y se suma
   el match por bounds del padre (el usuario justifica la ventana que ve).
3. **Total neto en la sección fuera de período** (`ExcessJustifyList`,
   compartido por ambos diálogos): "Total fuera de período: X min · Y s", el
   tercer término del header ahora se rearma desde el detalle.
4. **Tolerancia vista en plataforma**: `ReportSection` (/seguimiento) y el
   reporte de plataforma (/pm/seguimiento) propagan `supabaseToleranceSeconds`
   a `pauseToleranceSeconds` (header + diálogo heredan; default 120 intacto).

**% activo (definición exacta, verificado sin cambio — pedía el usuario)**:
`totals.activePct = round(workSeconds / (workSeconds + gapSeconds) × 100)`,
donde `workSeconds` excluye idle/self-baches y `gapSeconds` es neto
post-pausas/post-reuniones. Almuerzo (12:55–14:05), breaks fijos
(11:00–11:15 / 16:00–16:15) y reuniones viajan en `lunchWindows` /
`breakWindows` / `meetingWindows`: NO entran al denominador, así que nunca
bajan el % (un hueco 100 % en pausa da 100 %). Matiz documentado (no es bug
vigente): `workSeconds` suma duraciones wall, así que una tarea corta que pisa
una pausa aporta esos segundos al numerador.

**Reglas de negocio** (suman a la regla exacta vigente, no la cambian):
- Identidad del pendiente: header == baches pendientes + exceso pendiente +
  fuera de período (netos, tolerancia nunca suma).
- Tramo sub-10 de padre bache ⇒ 0 exceso en TODAS las superficies vivas
  (header, audits, buckets).
- Residuales que NO rompen la identidad en segundos (ya documentados):
  partición por período del server vs asignación por inicio del gap, tope
  1 h por período solo en buckets, y padre bache con TODOS los tramos < 10
  min (canónico 0 en ambos: ni filas ni exceso).

**Verificación**: suite nueva `timeline-header-modal-89` (10 tests: repro
89 = 26+40+23, gate R4 + justificado padre, total fuera, % activo, drilling de
tolerancia); sweep verde sin cambios de número en fixtures existentes
(seguimiento 179, baches 256, member/timeline/dialogs/gap 126);
`npx tsc --noEmit` limpio; `npx eslint` 0 errores en tocados (1 warning
preexistente); `npm run build` verde.

---

## Regla exacta de "tiempo libre" (2026-09-24, supera la identidad en 4 términos)

**Qué resuelve** (regla autoritativa del usuario, textual): hasta hoy `libres
= bacheSeconds + excessNet + offPeriod + tolerance` (commit `401afc9`) — la
tolerancia SUMABA segundos al total aunque no contaba como pausas. El caso del
usuario lo prueba: baches 26 + exceso 40 − justificados = libres, sin término
de tolerancia.

**Regla exacta** (fuente ÚNICA: `countCountedPauses` + `libresBreakdownParts`
en `lib/domain/baches.ts`):
1. **Todo lo ≤ tolerancia NO se cuenta** — ni en conteo de pausas ni en
   segundos. La tolerancia NO suma a "libres".
2. **Lo > tolerancia y < 10 min se suma en el exceso como NETO**
   (`pieza − tolerancia`, nunca la duración completa).
3. **Lo ≥ 10 min es bache tradicional** (duración completa).
4. **"Libres" = baches + exceso (+ fuera de período neto)**:
   `seconds === bacheSeconds + excessNetSeconds + offPeriodSeconds`.
5. **Los justificados SIEMPRE se descuentan**: libres es NETO de justificados,
   tanto de bache (ventanas ≥ 10 min) como de exceso (por período, anclaje
   083). El header muestra "pendientes · justificados" y el desglose pendiente
   en el tooltip; el neto canónico vive en `summarizeBacheTotals`.

**Qué se implementó** (0 queries nuevas, tokens/dark mode intactos, paridad
planilla/plataforma y supervisor/PM por construcción):
1. **Dominio** (`lib/domain/baches.ts`): `SheetPauseTotals` pierde el campo
   `toleranceSeconds` (el término deja de existir, no solo de sumarse);
   `countCountedPauses` suma NETO en exceso en período Y fuera de período;
   `libresBreakdownParts` emite 3 términos (baches + exceso + fuera de
   período). Invariante nueva en 3 vías.
2. **Headers netos**: `MemberTimeline` resta bache justificado (timeline) Y
   exceso justificado (prop nueva `justifiedExcessSeconds`, sin queries:
   viene de `stats.justifiedExcessSeconds` en `SeguimientoReport` y de los
   buckets ya fetcheados en `MemberDayDialog`); `TaskSheetDetail` resta bache
   justificado (minutos por ventana ya cargados) Y exceso justificado
   (cierre del residual 2026-09-25, ver punto 4).
3. **Fuera de período** (decisión vigente mantenida, compatible con la regla
   nueva porque el neto excluye la tolerancia): los gaps > tolerancia y
   < 10 min fuera de 09:15–13:00 / 14:00–17:00 cuentan como pausa y tiempo en
   NETO (`full − tolerancia`), no alimentan buckets ni son justificables. La
   sección "fuera de período" del modal muestra el NETO (antes el bruto), así
   cada término del header se rearma desde el detalle.
4. **Cierre del residual de `/tasks/[id]` (2026-09-25)**: el header descuenta
   el exceso justificado igual que el agregado y el diálogo —
   `pendingTaskDayLibres` (`lib/domain/baches.ts`, pura:
   `libres = baches pendientes + exceso pendiente + fuera de período`, exceso
   capeado al neto, fuera íntegro) + prop `justifiedExcessByMemberDate` en
   `TaskSheetDetail` (chip y día) + UNA lectura acotada al rango en la page
   (`getActiveExcessForRange` filtrada a la tarea, anclaje 083) + neto
   on-demand al expandir en la rama unscoped (`getTaskMemberPauseNetAction`,
   UNA llamada por miembro a sus días con cobertura: contados con la misma
   matemática scoped + exceso apilado; refresh del día al cerrar el diálogo).
   Sin justificaciones el número no cambia. Residual restante (como antes):
   buckets del server con tope 1 h y partición por rango vs asignación por
   inicio del gap (divergen solo en bordes y topes).

**Reglas de negocio** (reemplazan la definición de "libres" en 4 términos de
las entradas "Header corto…" y "Paridad planilla/plataforma…" del mismo día):
- **La tolerancia nunca suma.** Prohibido un término de tolerancia en totales
  y desgloses (el "X − Y tol. = Z" por fila del audit sigue: es el descuento,
  nunca un sumando).
- **Pausa = exceso (neto) + bache, nada más.** Micros y cubiertos afuera.
- **Libres es neto de justificados** en todas las superficies agregadas
  (seguimiento planilla/plataforma, supervisor/PM, diálogo de miembro).

**Verificación**: `tsc` limpio; `eslint` 0 errores en tocados (5 warnings
preexistentes); suites (`tiempo-libre-regla-exacta` nueva con la regla
textual: 3 min/tol 3 → 0 y 0, 8 min → 5 min exceso, 12 min → bache, bache
justificado 25 resta 25, exceso justificado resta, caso 26+40−justificados,
header pendientes sin tolerancia; `sheet-pauses-count` y
`timeline-libres-reconcile` actualizadas a la identidad en 3 vías — caso
8160 s = 2 h 16 pasa a 6240 s = 1 h 44 con mismo conteo 19 · 16 + 3);
relacionadas verdes (`baches-person-dialog-audit`, `seguimiento-exceso-en-timeline`,
`seguimiento-bache-kpi`, `seguimiento-dia-en-linea`, `bache-summary`,
`bache-summary-uniqueness`); sweep con fallos solo a nivel archivo
preexistentes (verificados en árbol limpio).

---

## Header corto y legible + desglose en tooltip + audit sin aporte 0 (2026-09-24)

**Qué resuelve** (dos reportes de usuario en `rework-baches`, autoritativos):
(1) el header de la fila decía "2 h 16 min libres (45 min baches + 42 min
exceso + 48 min tolerancia) · 19 pausas (…)" — ilegible a primera lectura;
(2) el modal listaba de nuevo filas "3 min − 3 min tol. = 0 min" que no
aportan nada (regresión del fix "desplegable limpio": el commit intermedio
les había quitado el filtro al agrupador y al render en nombre de la
"completitud").

**Diagnóstico del Problema 2** (camino de la fuga): NO es otro helper sin
filtro — es el MISMO `groupTimelineGapsByExcessBucket`
(`excess-by-period.tsx`) al que se le removió el filtro
`bacheMinutes(contribution) <= 0` más el cinturón del render en
`ExcessBucketRow`. Ese agrupador alimenta a AMBOS diálogos con desplegable:
`BachePersonDialog` de planilla (vista agregada de /seguimiento arma
`sheetAuditByBucket` desde `report.timelines` — el caso reportado, fecha
`2026-09-16` con `showDate`) y `MemberDayDialog` (`excessAuditByBucket`
desde su propia timeline). `excessAuditGroups` (donut, seguimiento-view)
conservaba el filtro — por eso solo el camino por bucket regresó.

**Qué se implementó** (0 queries nuevas, tokens/dark mode intactos):
1. **Header corto** (paridad `MemberTimeline` + `TaskSheetDetail`): primera
   lectura "2 h 16 min libres · 19 pausas (16 excesos · 3 baches)"; el
   desglose exacto (`libresBreakdownParts`: baches + exceso neto + fuera de
   período + tolerancia) vive en el `title` del hover
   ("Desglose: … (ver cortitos: bruto − tol. = aporte)"), no en el texto.
   La rama pendientes/justificados parte sus baches igual que antes.
2. **Filtro restaurado en el camino por bucket**: `bacheMinutes(contribution)
   <= 0 → fuera` en el agrupador + cinturón
   `auditGaps.filter((gap) => bacheMinutes(gap.excessSeconds) > 0)` en el
   render — el conteo del header del período ("· N gaps" / "Ver cortitos
   (N)") sale de la misma lista filtrada, así que cuenta SOLO las filas
   listadas. La sección fuera de período sigue intacta (sus filas muestran
   duración completa, nunca "= 0 min"). La reconciliación es a nivel
   minutos de display (las filas ocultas sumaban 0 min: el total no se
   mueve).

**Reglas de negocio** (definición exacta de "libres", vigente):
- **"Libres" = `bacheSeconds` + `excessNetSeconds` + `offPeriodSeconds` +
  `toleranceSeconds`** (segundos exactos, invariante
  `seconds === suma de los 4`). Micros (≤ tolerancia) y cubiertos siguen sin
  contar como pausas. El header se lee corto; el tooltip lleva el desglose.
- **El audit lista solo aportes visibles** (≥ 1 min en display) en TODOS los
  diálogos; el total del bucket lo define el server, las filas solo lo
  auditan. `offPeriodSeconds` va en su sección dedicada (cuenta en libres,
  alimenta ningún bucket).
- **Residuales documentados** (no rompen la identidad en segundos): buckets
  del server con tope 1 h por período (el header no topea) y buckets que
  parten rangos por período (el header/audit asignan por inicio del gap) —
  divergen solo en bordes 13:00/14:00/17:00 y buckets al tope.

**Verificación**: `tsc` sin errores nuevos; `eslint` 0 en tocados; suites
(`timeline-libres-reconcile` reproduce el caso 8160 s = 2 h 16 con 19 · 16 +
3, la identidad en 4 términos, el header corto + tooltip y la exclusión de
aportes 0; `sheet-pauses-count` el split;
`seguimiento-exceso-en-timeline` el filtro en agrupador + render + conteo +
sección fuera de período; `baches-person-dialog-audit` la regresión del
diálogo de planilla); sweep verde (ver reporte del change para deltas).

---

## Audit sin aporte 0 + timeline verde/amarillo/naranja + badges sin falso positivo (2026-09-24)

**Qué resuelve** (tres reportes de usuario en `rework-baches`, autoritativos):
(1) el desplegable de cortitos mostraba filas "3 min − 3 min tol. = 0 min" que
no aportan nada; (2) el micro aparecía en gris en el timeline con entrada
propia en la leyenda ("¿lo micro qué es?"); (3) el badge "Ritmo lento" salía
con tooltip "2 min por tarea vs 2 min promedio" (ritmo idéntico en display).

**Qué se implementó**:
1. **Audit sin aporte 0** (`excessAuditGroups` en `seguimiento-view.tsx` +
   `groupTimelineGapsByExcessBucket` en `excess-by-period.tsx` + cinturón en
   `ExcessJustifyList`): los gaps cuyo aporte redondea a 0 min en display
   (`bacheMinutes(excessSeconds) <= 0`) no se listan. El total en minutos no
   cambia (sumaban 0), la lista queda limpia.
2. **Repaint del timeline** (`member-timeline.tsx`, `timelineGapPaint`
   tolerancia-aware vía `classifyPieceSeconds`): micro (≤ tolerancia, no
   aporta) → VERDE como trabajo (sin entrada en la leyenda); exceso (> tol.,
   < 10 min) → AMARILLO ("Exceso"); bache (≥ 10 min, todos) → NARANJA
   ("Bache"). Justificado sigue azul, cambio de iniciativa sigue gris. Donut
   alineado en colores (micro verde, largo naranja); el rojo por severidad no
   se usa más en el timeline (el `destructive` de "Bache largo ≥30 min" en el
   diálogo es otra semántica y queda).
3. **Guard anti-falso-positivo en `classifyDeviation`**
   (`lib/domain/initiative-day-deviation.ts`): los tiempos solo avisan cuando
   el minuto MOSTRADO difiere del promedio — ritmo con floor de
   `formatDuration`, bache con round de `bacheMinutes` (cada métrica con SU
   formatter de display). Mismo minuto → sin badge aunque el ratio exacto
   cruce el umbral. Las tareas (conteos exactos) no llevan guard. Causa
   confirmada: la comparación usaba segundos exactos (ratio > 110%) mientras
   el display redondea ambos lados al mismo minuto.

**Reglas de negocio**:
- **El audit lista solo aportes visibles** (≥ 1 min en display); el total del
  bucket lo define el server, las filas solo lo auditan. Vigente y
  autoritativo (ver sección de arriba): vale para `excessAuditGroups`,
  `groupTimelineGapsByExcessBucket` y el render de `ExcessJustifyList` en
  TODOS los diálogos.
- **Micro = trabajo a nivel visual** (verde, sin leyenda); **exceso =
  amarillo, bache = naranja**. Prohibido el rojo por severidad en el timeline.
- **Los badges nunca contradicen lo mostrado**: si usuario y promedio se leen
  igual en minutos, no hay badge (tiempos); los bordes 90/70/110/150 siguen
  intactos para diferencias reales (minutos distintos).

**Verificación**: `tsc` limpio; `eslint` 0 en tocados; suites
(`seguimiento-exceso-en-timeline` filas 0-min ausentes,
`timeline-external-coverage` verde/amarillo/naranja + leyenda,
`initiative-day-deviation` mismo-minuto sin badge + bordes con minutos
distintos); sweep verde (ver reporte del change para deltas).

---

## Badges de desvío en el timeline + "Focos de hoy" ampliado (2026-09-24)

**Qué resuelve** (pedido de usuario sobre el change anterior): (1) los badges
de desvío estaban en "Focos de hoy" y van en las filas del timeline ("Día en
línea", junto a cada persona); (2) "Focos de hoy" quedó chico — filas sin
aire, valores poco legibles.

**Qué se implementó** (paridad planilla ↔ plataforma, supervisor ↔ PM por
construcción — MISMO `SeguimientoReport` en todos los casos, 0 queries
nuevas):
1. **Badges al timeline** (`seguimiento-view.tsx` `timelineList`): el render
   de `DeviationBadges` se movió de la tabla Focos a la fila del timeline
   (bajo el nombre, dentro del botón — el click en la fila y el avatar siguen
   funcionando). La clasificación NO se tocó (`classifyDeviation` y umbrales
   intactos, mismo `header` del encabezado: global vía `dayHeader`, scoped
   como fallback). Shipping sigue ocultando el badge de ritmo junto con su
   columna. Solo visual, sin gates de `readOnly` (PM ve lo mismo).
2. **Focos ampliado** (misma card y MISMO `ScrollArea` acotado — el scroll
   visible no se toca): tabla `text-[15px]`, filas `py-3.5`, valores
   `font-medium`, título `text-[15px]`, card `lg:h-[600px]`. Tokens + dark
   mode intactos (sin paleta nueva).

**Reglas de negocio** (sin cambios): 0 queries nuevas; el promedio de
referencia es el del encabezado (prohibido un segundo motor); los badges son
solo visuales (prohibido gatearlos por `readOnly` o rol).

**Verificación**: `tsc` limpio; `eslint` 0 en tocados; suites
(`initiative-day-deviation` bordes + badges + paridad, sin cambios) + sweep
(ver reporte del change para deltas).

---

## Badges de desvío por usuario + header "Promedio del día" sin subtítulo (2026-09-24)

**Qué resuelve** (pedido de usuario): (1) el encabezado "Promedio del día"
explicaba su alcance en la UI ("— todos los usuarios que trabajaron ese día
en esta iniciativa") — ruido, el alcance global ya está decidido y
documentado; (2) el supervisor no veía de un vistazo quién viene mal
respecto del promedio del día.

**Qué se implementó** (paridad planilla ↔ plataforma, supervisor ↔ PM por
construcción — MISMO componente/ruta en todos los casos, solo visual, sin
cambio de permisos):
1. **Header pulido** (`initiative-day-header.tsx`): título solo "Promedio del
   día" + conteo "N usuarios" (sin subtítulo); "Bache por usuario" →
   "Total baches promedio por usuario"; métricas con más aire
   (`gap-x-6/gap-y-3`, 4 columnas desde 420px) para que el label largo no se
   apriete. Tokens + dark mode intactos.
2. **Clasificación pura** (`lib/domain/initiative-day-deviation.ts`,
   `classifyDeviation`, client-safe): compara `tareas`/`promedio`/`baches`
   del usuario contra el MISMO `InitiativeDayHeader` del encabezado.
3. **Badges en "Focos de hoy"** (`deviation-badges.tsx`, usado en
   `seguimiento-view.tsx` bajo el nombre del miembro, fuera del botón —
   el click y los diálogos intactos): hasta 3 badges (tareas / ritmo /
   bache), nada cuando va bien. Leve = outline ámbar, grave = `destructive`
   (tokens existentes, sin paleta nueva). Shipping oculta el badge de ritmo
   junto con su columna.
   Nota 2026-09-24 (mismo día, ver entrada superior): los badges se movieron
   de "Focos de hoy" a las filas de "Día en línea" (lógica y umbrales
   intactos).

**Umbrales** (propuesta inicial, pendiente de validación por el usuario):
- Tareas por debajo del promedio: ratio < 0.90 leve ("Pocas tareas"),
  ratio < 0.70 grave ("Muy pocas tareas").
- Tiempo por tarea por encima del promedio: ratio > 1.10 leve
  ("Ritmo lento"), ratio > 1.50 grave ("Ritmo muy lento").
- Bache por encima del promedio: ratio > 1.10 leve ("Bache alto"),
  ratio > 1.50 grave ("Bache muy alto").
- Hacer bien nunca avisa; bordes exactos pertenecen al nivel inferior
  (cruce estricto); promedio 0/null → sin badges (nunca NaN/throw).

**Reglas de negocio**:
- **0 queries nuevas**: los badges derivan del header y las stats YA
  cargados (`classifyDeviation(row.stats, header)`).
- **El promedio de referencia es el del encabezado** (global cuando el
  server pasa `dayHeader`, scoped como fallback) — prohibido un segundo
  motor de promedios.
- **Los badges son solo visuales**: prohibido gatearlos por `readOnly` o
  rol (PM ve lo mismo que el supervisor).

**Verificación**: `tsc` limpio; `eslint` 0 en tocados; suites
(`initiative-day-header` título sin subtítulo + label nuevo,
`initiative-day-deviation` bordes 90%/70% y 110%/150% + badges solo cuando
corresponde + paridad supervisor↔PM); sweep verde (ver reporte del change
para deltas).

---

## Encabezado "Promedio del día" — alcance global todas-las-células (2026-09-24)

**Qué resuelve** (bug de alcance reportado por el usuario): estando en una
célula, el encabezado "Promedio del día" decía "3 usuarios" y promediaba sobre
esos 3. Debe decir y calcular sobre **TODOS los usuarios de TODAS las células
que trabajaron ese día en esa iniciativa**, sin filtro de célula. Solo el
encabezado es global — el resto de la vista (Día en línea, Focos) SIGUE con el
alcance de la célula vista.

**Qué se implementó** (paridad supervisor ↔ PM por construcción):
1. **Plataforma: ya estaba bien, no se toca.** `headersFromDeliveries`
   (`lib/domain/initiative-day-header.ts`, puro) pliega las entregas scoped
   por iniciativa SIN filtro de célula (el filtro de célula vive en el roster
   del reporte, no en el header). Ambas pages (`app/seguimiento/page.tsx` +
   `app/pm/seguimiento/page.tsx`) derivan `dayHeaders` de `scopedDeliveries`
   ya cargados (0 queries nuevas).
2. **Planilla: UNA query extra acotada solo para el header**
   (`getSheetGlobalDayHeaders` en `lib/services/sheet-range-report.ts`,
   server-only): trae la vista SIN filtro de célula en el mismo rango chico
   (≤ 7 días, mismos índices que la vista) y la pliega con la MISMA capa
   canónica (`getSheetRangeReport` + `computeInitiativeDayHeader`). El
   supervisor levanta además su restricción de roster propio (`globalRoster`)
   para el header; la PM ya ve todo sin célula. Best-effort con fallback a la
   derivación scoped (la vista nunca rompe): shipping unificado y rango grande
   unscoped ya son globales y no pagan el fetch extra.
3. **Label con alcance explícito** (`initiative-day-header.tsx`, MISMO
   componente para planilla/plataforma, supervisor/PM): "Promedio del día —
   todos los usuarios que trabajaron ese día en esta iniciativa" + "N usuarios"
   (total real global).
    Nota 2026-09-24: el subtitulo de alcance se elimino y el label de bache paso a "Total baches promedio por usuario" (ver entrada "Badges de desvio por usuario" del mismo dia).

**Reglas de negocio**:
- **El encabezado "Promedio del día" es SIEMPRE global** (todos los usuarios
  que trabajaron ese día en la iniciativa, todas las células); **Día en línea
  y Focos son SIEMPRE scoped** a la célula vista. Prohibido derivar el header
  del agregado ya filtrado por célula.
- **Una query extra acotada como máximo** para el header de planilla (rango
  chico + misma capa canónica, nunca un segundo motor de cálculo).

**Verificación**: `tsc` limpio; `eslint` 0 en tocados; suites
(`initiative-day-header` caso plataforma 3+2→5, `sheet-range-report` caso
planilla 3+2→5 + wiring supervisor↔PM); sweep verde (ver reporte del change
para deltas).

---

## Una vista = un dato + avatar en timeline (2026-09-24)

**Qué resuelve** (decisión usuario, autoritativa, "Todo igual que Supabase"):
en planilla (/seguimiento) el header agregado decía una cosa ("Eduardo Cardoso
77% activo, 35 min libres · 7 pausas") y el detalle embebido otra ("95% activo,
52 min libres · 8 pausas") para el mismo miembro/día. Dos caminos de cálculo
distintos para la misma persona: el reporte agregado
(`lib/services/sheet-range-report.ts`) vs el detalle embebido
(`TaskSheetDetail` con sus propios stats/gapDetails). La solución es eliminar
la dualidad: UNA sola vista = UN solo dato.

**Qué se implementó**:
1. **Bloque embebido eliminado de /seguimiento** (supervisor
   `app/seguimiento/page.tsx` + PM `app/pm/seguimiento/page.tsx`, paridad por
   construcción): la planilla pura monta SOLO su vista agregada
   (`SheetAggregatedSection` / `sheetRange` en PM → MISMO
   `SeguimientoRangeReport` que plataforma: KPIs + Día en línea + Focos +
   diálogo de miembro `BachePersonDialog` con `disableDrilldown` +
   `initiativeTitle`). `TaskSheetDetail` YA NO se monta en seguimiento (sigue
   vivo solo en `/tasks/[id]`, único caller restante verificado — no se borra
   el componente). `ActiveSheetChrome`/`SheetDetailSection` eliminados como
   bloque (supervisor conserva `SheetBareSection` mínima solo para tareas SIN
   planilla; la gestión de la planilla vive en `/tasks/[id]`). Las mergeadas
   no montan agregada propia (su vista ya es el reporte Supabase scoped).
   Rango > 7 días en planilla: sin vista (ni agregada ni detalle) — la
   agregada solo existe en la rama scoped (pendiente conocido, antes era
   "solo detalle").
2. **Divergencia desaparece por construcción**: con un solo camino de cálculo
   (`getTaskSheetView` → `getSheetRangeReport` → `buildSheetRangeReport` con
   la capa canónica `summarizeBacheTotals`, misma que plataforma) no hay dos
   números que comparar. Test nuevo fija que ambas pages montan
   `SeguimientoRangeReport` para planilla y NO montan `TaskSheetDetail`, más
   equivalencia día por día del fold puro.
3. **Avatar en el timeline ("Día en línea")**, planilla Y plataforma (mismo
   componente `SeguimientoRangeReport`, así que un solo cambio cubre ambas
   fuentes): cada fila muestra `PersonAvatar` (sistema existente, foto Google
   `people.picture` primaria + iniciales con color fallback — misma paleta que
   `TaskSheetDetail`, sin sistema nuevo) en `size-7`. Fuente: `picture` ya
   resuelta por el roster (`getPeopleBasicMap`/`GlobalMember` para plataforma,
   `detail.members` para planilla) y expuesta en
   `SupervisorMemberReportStats.picture` / `SheetReportMember.picture`.
   Tokens/dark mode intactos (los del `Avatar` existente).

**Reglas de negocio**:
- **Una vista = un dato.** En /seguimiento cada iniciativa tiene UNA sola
  superficie de números (la agregada). Prohibido montar dos cálculos distintos
  para el mismo miembro/día en la misma ruta.
- **Planilla y plataforma montan EXACTAMENTE los mismos componentes de
  reporte** (`SeguimientoRangeReport` + diálogos + `BachesInitiativeMetrics`
  compartido); solo cambian los props de scope (taskId vs schema_id,
  tolerancia, `disableDrilldown` + título en planilla, `readOnly` en PM).
- **El avatar es presentación**: nunca cambia números; sin foto, iniciales con
  color (fallback determinista por orden, misma paleta que el detalle).

**Verificación**: `tsc` limpio; `eslint` 0 en tocados; suites nuevas
(`seguimiento-single-view`, `timeline-avatar`); sweep verde (ver reporte del
change para deltas).

---

## Promedio por usuario + timeline de planilla cliqueable + gestión de plataforma (2026-09-24)

**Qué resuelve** (pedido usuario, autoritativo, tres cosas en /seguimiento):
(1) los promedios por iniciativa mostraban tareas por usuario pero no el
agregado a nivel iniciativa; (2) el timeline de planilla en el reporte
agregado era estático (sin justificación posible); (3) las iniciativas de
plataforma no se podían editar (ni su máximo tolerable) ni archivar — solo
las de planilla.

**Qué se implementó**:
1. **Promedio por usuario a nivel iniciativa** (`initiativeTaskTotals` +
   `formatInitiativeTaskSummary` en `lib/domain/initiative-totals.ts`, puros y
   client-safe, re-exportados por `lib/services/baches-metrics.ts`; header en
   `components/feature/baches/initiative-metrics.tsx`):
   cada grupo muestra "X tareas en total · Y promedio por usuario" (total /
   cantidad de usuarios, 0 sin usuarios; entero sin decimales, fraccionario
   con 1). Componente COMPARTIDO ⇒ paridad supervisor↔PM por construcción,
   0 agregación al vuelo (lee las filas 084 ya resueltas).
2. **Timeline de planilla cliqueable** (`sheetJustifyAnchor` pura +
   `BachePersonDialog` en `components/feature/seguimiento/seguimiento-view.tsx`):
   en la agregada de planilla (`disableDrilldown`) las filas y los nombres de
   la tabla abren el flujo de justificación de planilla (taskId+memberId+fecha,
   el MISMO `BachePersonDialog`/`getBacheWindowsAction` que usa
   `TaskSheetDetail` — flujo reusado, no inventado). El diálogo Supabase
   (`MemberDayDialog`) sigue sin montarse en ese modo; el copy "tocá una fila"
   vale en ambos. La PM queda read-only por el gate server-side existente
   (`canJustify`/`canVoid` por viewer, sin gate extra).
3. **Gestión de iniciativas de plataforma** (migración `085_initiatives_config.sql`
   + `lib/db/repos/initiatives.ts` + `app/seguimiento/actions.ts` +
   `components/feature/seguimiento/supabase-initiative-row.tsx`):
   la fila Supabase edita su máximo tolerable (misma validación obligatoria
   que planillas, `assertMaxGapToleranceSeconds`, sin default silencioso) y
   archiva/desarchiva con confirmación. Las archivadas salen de las pills pero
   conservan TODO el historial y siguen visibles por ?schema= explícito +
   sección "Archivadas plataforma" (reversible). El sync las saltea
   (`syncInitiativeDeliveries` rechaza archivadas, `syncAllInitiatives` lista
   solo activas — espejo de las planillas). Solo supervisor (PM read-only:
   sin botones).
4. **Tolerancia por iniciativa de plataforma en TODOS los caminos del exceso**
   (ataca W-3 de frente): writer de buckets persistidos (`recomputeDeliveryDaily`),
   diálogo (`getBacheWindowsCore`), guard de justificación de exceso
   (`createExcessJustificationCore` vía `loadSupabaseExcessBucketsForPersonDate`),
   reporte de rango (`buildDailyReport`/`buildRangeReport` con tolerancia
   resuelta UNA vez por reporte en el preload, 0 queries por día) y overview
   (`aggregateBachesOverview` con mapa bulk `listInitiativeToleranceSeconds`,
   UNA query por render — sin N+1). Presupuesto Turso: +1 query por render de
   reporte/overview/diálogo de plataforma, 0 en planilla.

**Decisión de modelo (dónde vive cada cosa)**:
- El máximo tolerable de una iniciativa Supabase vive en
  `initiatives.max_gap_tolerance_seconds` (085, NOT NULL DEFAULT 120 como
  backstop de DDL — mismo valor que la constante legacy, así que las filas
  viejas no cambian números). `upsertInitiative` solo pisa name/updated_at en
  conflicto: un sync NUNCA resetea la tolerancia configurada.
- Su flag de archivado vive en `initiatives.archived_at` (085, NULL = activa):
  FLAG reversible, nunca DELETE — las entregas (050/052), los agregados
  (077/084) y los buckets (082) quedan intactos.
- `SUPABASE_MAX_GAP_TOLERANCE_SECONDS` (120) queda como FALLBACK defensivo
  (schemas desconocidos, DBs pre-085, callers puros sin catálogo) y como
  default de DDL — ya no es la base de ninguna iniciativa configurada.
- Cambio de tolerancia = hacia adelante (igual que planillas): el
  overview/diálogo/justify leen el catálogo en vivo; los buckets persistidos
  se reescriben en el próximo sync de esas fechas (sin backfill histórico).

**Reglas de negocio**:
- Promedio por usuario = total de tareas / cantidad de usuarios de la
  iniciativa (sobre filas persistidas 084, nunca al vuelo).
- La justificación de planilla usa SIEMPRE el flujo existente
  (`BachePersonDialog` + anclaje por member); la PM es read-only por el gate
  del server.
- Archivar no borra: reversible, historial intacto, sync salteado.
- Con tolerancias iguales, planilla↔plataforma siguen dando idéntico exceso
  (paridad R9.1 intacta).

**Verificación**: suites nuevas (`initiative-metrics-totals`,
`sheet-drilldown`, `supabase-initiative-config`); sweep verde
(`seguimiento-*`, `baches-*`, `initiative-*`, `tasks-*`, `pm-dashboard-*`,
`dialogs-partial`, `gap-*`).

---

## Paridad planilla/plataforma + pausas del modelo nuevo + KPIs legibles (2026-09-24)

**Qué resuelve** (pedido usuario, autoritativo, tres cosas): (1) el empty state
"Día en línea no disponible para planilla" NO va — la planilla se trata igual
que Supabase a nivel UI y cálculos; (2) las KPI cards estaban apretadas
(labels cortados, valores ilegibles); (3) el conteo de "pausas" contaba cada
micro-gap (cientos) en vez de reflejar el modelo nuevo.

**Qué se implementó**:
1. **Vista agregada de planilla** (`lib/domain/sheet-range-report.ts` puro +
   `lib/services/sheet-range-report.ts` assembly + `SheetDetailSection` en
   `app/seguimiento/page.tsx`): las planillas puras montan el MISMO
   `SeguimientoRangeReport` que plataforma (KPIs + Día en línea + Focos +
   gráficos), plegado desde el MISMO fetch del detalle (filas/cobertura/busy
   que `getTaskSheetView` ya trae + justificaciones/holidays del rango — 0
   fetch paralelo que rompa el streaming). Tareas/promedio de stats/elapsed,
   bache bruto canónico (ventanas descubiertas ≥ 10 min sin capar),
   exceso de los buckets canónicos (tope 1 h), neto minutes-aware con clamp
   por período, timelines vía `buildUnifiedDayTimeline`, ranking peor-primero
   y `zeroCount` con la misma regla (≥ 1 tarea para rankearse). Las mergeadas
   lo omiten (su agregada ya es el reporte Supabase scoped). El drill-down se
   deshabilita en la agregada de planilla (`disableDrilldown`: sin identidad
   RPC no hay diálogo Supabase que abrir) y el botón Actualizar no aparece
   (el schema `task-id` no matchea el regex uuid, como antes).
2. **`getTaskSheetView` devuelve lo contado** (solo rama scoped ≤ 7 días, 0
   queries nuevas): UNA extracción floor-0 sirve al detalle servido (mismo
   conjunto ≥ 10 min que antes), a `pauseTotals` (exceso + bache por
   miembro/fecha), a `excessBuckets` (misma extracción/partición/cobertura que
   overview/writer) y a `bacheWindows` (descubiertas sin el cap de 5) más
   `reportRows`/`reportCoverage` para el assembly. La rama unscoped (histórico
   > 7 días) no los trae: headers legacy + solo detalle.
3. **Pausas del modelo nuevo** (`countCountedPauses` en `lib/domain/baches.ts`,
   sobre `classifyPieceSeconds`, fuente ÚNICA): cuentan exceso (> tolerancia,
   < 10 min) + baches (≥ 10 min, inter e intra); micros bajo tolerancia y
   cubiertos afuera. Lo usan el header de plataforma (`MemberTimeline` con
   prop `toleranceSeconds`, default constante Supabase), los headers de
   planilla (`TaskSheetDetail` vía `pauseTotals`), el donut (filtra lo
   ignorado) y el número + "libres" de ambas superficies. La barra SIGUE
   pintando los micros en gris (contexto visual) y la leyenda lo explica
   ("Micro (no cuenta)"); el desglose "(M cortas)" pasa a
   "(E excesos · B baches)". El empty state "no disponible para planilla" se
   eliminó (`task-sheet-detail.tsx`).
4. **KPIs legibles** (`mono-rounded-kpi.tsx` + grilla del reporte): labels con
   wrap (sin truncate), hints a `text-xs` legible, valores a 28 px con wrap, y
   grilla `1 → sm:2 → lg:3 → xl:5` (apila en mobile, respira en desktop).
   Vale para ambas fuentes (mismo componente) + `Resumen de tiempo` de
   planilla apila en mobile (`1 → sm:3`). Tokens/dark mode intactos.

**Reglas de negocio**:
- **Pausa = exceso + bache, nada más.** Un gap ≤ tolerancia no es pausa (ni se
  cuenta ni se presenta como tal); uno cubierto por otra iniciativa es un
  switch (tampoco cuenta).
- **La tolerancia es la de la iniciativa vista**, no la de ninguno de los dos
  lados del gap: planilla usa el `max_gap_tolerance_seconds` de la tarea
  vista (sus gaps son intra-tarea de esa misma hoja); plataforma usa la
  constante `SUPABASE_MAX_GAP_TOLERANCE_SECONDS` (sin config por iniciativa).
  Con tolerancias iguales el conteo es idéntico (paridad R9.1).
- **"Libres" = `bacheSeconds` + `excessNetSeconds` + `offPeriodSeconds` +
  `toleranceSeconds`** (desglose exacto en el header vía `libresBreakdownParts`,
  fix header-vs-modal 2026-09-24 — supera la definición anterior de "segundos
  completos" sin desglose: el exceso neto capeado por período vive en el Total
  del día Y en los buckets del modal, y cada término del header se rearma
  desde el detalle).
- **Planilla pura y plataforma montan los mismos componentes de reporte**
  (`SeguimientoRangeReport`, `MemberTimeline`, KPI cards) sobre la misma capa
  (`summarizeBacheTotals`, `formatBacheMinutes`).

**Pendientes conocidos**:
- Rango > 7 días en planilla: solo detalle (sin agregada ni `pauseTotals`).
- La PM (`/pm/seguimiento`) recibe los headers contados pero aún no la
  sección agregada (mismo builder, pendiente de montar).

**Reuniones de Calendar en la agregada de planilla (fix 2026-10-05)**: la barra
y el header de la agregada restan las reuniones igual que el modal, las stats de
planilla y `/members/baches`. `buildUnifiedDayTimeline` acepta `busy`
(`UnifiedTimelineOptions`), lo pasa a `buildNetGaps` y resta el solape del
remanente intra; las reuniones viajan en `timeline.meetingWindows` y el
`MemberTimeline` las pinta con el MISMO gris del break + leyenda "Reunión
(Calendar)". `getSheetRangeReport` carga `buildBusyIndex(reportRows)` y convierte
`MeetingBusyInterval` (segundos ART) → `MeetingWindowMs` (ms UTC) con
`artDateMidnightMs`. Sin `busy` el resultado es idéntico al anterior
(`tests/sheet-timeline-meetings.test.ts`).

**Cobertura cross-task en la agregada de planilla (fix 2026-10-05)**: la barra
marca `coveredByInitiative` para los huecos que pisan trabajo en OTRA iniciativa
(`externalWork` en `buildUnifiedDayTimeline`, alimentado por `detail.reportCoverage`
que ya devuelve `getTaskSheetView` — 0 queries nuevas), igual que el modal y la
plataforma. Sin eso el hueco se contaba como bache (`tests/sheet-timeline-switches.test.ts`).

---

## Uniformidad de baches: /seguimiento y /members/baches sobre el MISMO motor (2026-09-24)

**Qué resuelve**: `/seguimiento` (supervisor y PM) y `/members/baches` mostraban el mismo label ("Bache") calculado por motores DISTINTOS. La vista de seguimiento derivaba el bache de su propia timeline y NO excluía los huecos cubiertos por trabajo de la persona en otra iniciativa, mientras que el overview de baches ya los filtraba. Resultado: números divergentes para la misma persona/día, y ni el supervisor ni el PM podían apoyarse en la misma data. Este change extrae UNA capa de cálculo compartida y hace que `/seguimiento` la consuma.

**Qué se implementó**:
1. **Capa de cálculo compartida** (`lib/domain/bache-summary.ts`, pura, client-safe, sin BD): `summarizeInitiativeDay` (un solo `buildNetGaps` + un solo `platformDayExcessGapRanges` + acumulador de exceso), `splitByCoverage` (cobertura inyectada por callback → baches/switches), `summarizeBacheTotals` (net único: bache + exceso − justificado, clamps y conteos) y el re-export del formato canónico `bacheMinutes`/`formatBacheMinutes`. Grafo acíclico: `domain/baches.ts` + `domain/delivery-daily.ts` → `bache-summary.ts` → `services/{baches-overview,seguimiento}.ts`. Ninguna vista ni servicio reimplementa el net ni el formato (R6).
2. **`/seguimiento` consume la capa** (`lib/services/seguimiento.ts`): `buildDailyReport` arma las stats canónicas con la MISMA ruta que el overview (cobertura `externalWork` en huecos y exceso, justificados minutes-aware); `stats.baches` = bache canónico y `stats.dayTotalSeconds` = neto. `MemberDayStats` gana los campos canónicos opcionales (`excessSeconds`, `justifiedSeconds`, `justifiedExcessSeconds`, `dayTotalSeconds`, `bacheCount`/`justifiedCount`/`partialCount`/`netCount`) y `combineDayStats` los suma (el reporte de rango los agrega de sus días). Los miembros "unlinked" siguen con `aggregateMemberDeliveries`.
3. **Componente de exceso compartido** (`components/feature/baches/excess-by-period.tsx`): `ExcessByPeriod` + `taskDays` movidos de `baches-view.tsx` (render idéntico, sin re-export duplicado) y `ExcessJustifyList`, el bloque interactivo (slider + motivo + link, anular por id) extraído de `detail-dialogs.tsx` y consumido por AMBOS diálogos de miembro (PM y supervisor). Sin duplicar UI ni inventar un segundo mecanismo.
4. **Diálogo de miembro** (`components/feature/seguimiento/member-dialog.tsx`): muestra el exceso por período y los "Cambios de iniciativa" desde el MISMO fetch `getBacheWindowsAction` (`result.data.excess` / `result.data.switches`), con **0 queries nuevas**; `buildSingleModalGaps` gana `preloadedSwitches` (default legacy: derivación por `externalWork`). El **supervisor justifica (slider + motivo + link) y anula** el exceso desde acá, reusando el flujo 083 (`anchorKind='excess'`, clamp O2 `min(pedido, bucket)`); el **PM queda READ-only** por el gate server-side (no se relaja autorización).
5. **Vista** (`components/feature/seguimiento/seguimiento-view.tsx` + `member-timeline.tsx`): DOS KPIs separados (**Bache** y **Total del día**), tabla con ambas columnas y `formatBacheMinutes` en todo valor de bache/exceso (KPIs, tabla, tooltips, timeline y stacked). El donut de "Distribución de baches" sigue siendo distribución de SEVERIDAD (residual).
6. **Promedios por iniciativa** (`app/seguimiento/page.tsx` + `app/pm/seguimiento/page.tsx`): montan el componente COMPARTIDO `BachesInitiativeMetrics` (paridad supervisor↔PM) con las métricas del ACTIVO (`supabase:<schema>` para plataforma y planilla mergeada; id de tarea para planilla pura), roster reusado (0 queries de más) y **0 agregación al vuelo**. `showEmpty` (opt-in, default false → `/members/baches` intacto): con la tabla vacía la sección queda visible y muestra "Sin datos todavía — los promedios aparecen con la primera sincronización" (requiere sync).

**Qué números cambian en `/seguimiento` (esperado y aceptado — es el objetivo del change)**:
- **El bache excluye los huecos cubiertos por trabajo de la persona en OTRA iniciativa** (antes la timeline los marcaba pero el KPI de bache no los filtraba) → baja cuando hay cobertura cross-iniciativa. Ahora coincide con `/members/baches`.
- **Nuevo KPI "Total del día"** = bache + exceso − justificado (clamp ≥ 0). Antes `/seguimiento` no mostraba exceso ni descontaba justificados en el KPI.
- **Formato canónico** `formatBacheMinutes` (round) reemplaza a `formatDuration` (floor) en todo valor de bache/exceso: 1490 s pasa de "24 min" a "25 min". **Alineación post-verify (cierre WARNING-1)**: `/members/baches` (`baches-view.tsx`) también pasó al formato canónico en TODO valor de bache/net — el total inactivo, el neto por célula/persona/tarea/día, el bache de fila, sus piezas y lo justificado del bache. Antes esa vista era la última que usaba `formatDuration` (floor) para el mismo bache, así que el mismo dato se leía "24 min" acá y "25 min" en `/seguimiento`; ahora ambos leen "25 min". Almuerzo, breaks y switches (no-bache) siguen con `formatDuration`.
- El **donut** de "Distribución de baches" queda como distribución de severidad (único lugar con micro-huecos <5 min): residual documentado.

**Reglas de negocio**:
- `/seguimiento` (supervisor y PM) y `/members/baches` leen el MISMO bache, el MISMO exceso y el MISMO total del día de la MISMA capa (`lib/domain/bache-summary.ts`). El día total = bache + exceso − justificado (clamp ≥ 0); el bache queda bache-only (DOS números, nunca uno).
- Todo valor de bache/exceso se pinta con `formatBacheMinutes` (round); el resto de las duraciones (trabajo, promedio) siguen con `formatDuration` (floor). Sin datos → "—".
- El exceso se justifica por PERÍODO desde el detalle (día/tarea, diálogo de miembro): el supervisor justifica/anula reusando el anclaje 083 y el clamp O2; el PM es read-only por el gate server.
- Los promedios por iniciativa se leen de filas persistidas (`initiative_user_metrics`), nunca se agregan al vuelo; con la tabla vacía la sección se ve con "sin datos".
- La extracción sobre `/members/baches` y `/pm/seguimiento/baches` es NEUTRA en NÚMEROS: sus cifras NO cambian (R7). En FORMATO sí queda alineada: `/members/baches` pinta el bache/net con `formatBacheMinutes` (round) igual que `/seguimiento` (antes `formatDuration`, floor) — ver el cierre de WARNING-1 en la entrada; `/pm/seguimiento/baches` reusa el mismo componente.
- **Decisión documentada — vista "Todas"**: con `schemaId === null` el día se calcula como UNA sola iniciativa, sin cobertura externa ni justificados de exceso (no hay ancla `supabase:<schema>`): es lo correcto para una vista que ya incluye todas las iniciativas. La paridad con `/members/baches` está garantizada en la vista scopéada por schema.
- **Rollback**: revertir los commits del change borra `bache-summary.ts` y el componente de exceso compartido, y devuelve los servicios a su matemática inline y la vista al KPI único con `formatDuration`. Sin migraciones nuevas ni rollback de DB en este change.

**Pendientes conocidos**:
- El donut de "Distribución de baches" no usa el bache canónico (es distribución de severidad): residual aceptado.
- Costo de queries: +1 por reporte diario (`getActiveExcessForRange`) y +1 por rango (preload de exceso); el diálogo de miembro agrega 0 queries.

---

## Modelo de medición: máximo tolerable + exceso por período (2026-09-24)

**Qué resuelve**: pedido usuario (autoritativo) — el régimen de baches solo miraba piezas ≥10 min, así que TODA inactividad menor era invisible: diez huecos de 9 min (90 min reales de la jornada) no contaban NADA. El nuevo modelo hace visible ese tiempo como **exceso**: cada pieza por debajo de 10 min aporta lo que supera el **máximo tolerable de la tarea** a un bucket por período de jornada, topeado a 1 h. El bache ≥10 min queda intacto.

**Qué se implementó** (supera al piso único de 10 min como ÚNICA regla de lectura; el bache no cambia):
1. **Máximo tolerable por tarea** (migración `081_tasks_max_gap_tolerance.sql`): columna `max_gap_tolerance_seconds` (INTEGER NOT NULL, default 120 solo como backstop de DDL) + backfill desde `gap_threshold_seconds`. **Obligatorio en el alta** (`lib/domain/task.ts`: `isValidMaxGapToleranceSeconds`/`MAX_GAP_TOLERANCE_MIN_SECONDS`; `lib/services/tasks.ts` lo exige; `lib/actions/tasks.ts` valida y `components/feature/task-form.tsx` lo pide con input visible siempre, sin default silencioso). `gap_threshold_seconds` queda **DEPRECADO** (R1.3): se deja de leer como base, pero NO se dropea (lo usa el sello del payload derivado 072). Cambiar la tolerancia limpia `sheet_csv_hash` e invalida el derivado (recomputa).
2. **Motor puro de exceso** (`lib/domain/baches.ts`, client-safe): `EXCESS_PERIODS_SEC` (mañana **09:15–13:00** / tarde **14:00–17:00** ART) + `EXCESS_CAP_SEC` (3600) + `classifyPieceSeconds` + `accumulateExcessByPeriod` + `accumulateGapExcessByPeriod`. Cada hueco se parte PRIMERO por las pausas (`netRangesAfterPausesSec`: almuerzo con gracia 12:55–14:05 + breaks fijos 11:00–11:15 / 16:00–16:15 — **el tramo de pausa no aporta**) y después por los límites de período; cada pieza neta <10 min que supere la tolerancia suma `max(0, pieza − tolerancia)` a su período, y cada bucket se capea a 1 h **sin arrastrar el sobrante** al otro período ni al día siguiente. Devuelve siempre ambos períodos (0 cuando no hay exceso). Ejemplo canónico: 10 piezas de 9 min → 60 min (tope).
3. **Regla dura de cero doble conteo** (R4): una pieza ≥10 min ES bache y aporta 0 exceso; `accumulateGapExcessByPeriod` descarta los huecos cuyo neto es bache (gate por hueco) — sin él, un hueco 12:50→14:10 (net 10 min = bache) aportaría además sus dos tramos de 5 min. **El límite de período NO re-clasifica baches**: partir un bache en el borde 13:00/14:00 no lo vuelve exceso.
4. **Exceso en los totales** (`lib/services/baches-overview.ts`): `excessSeconds`/`justifiedExcessSeconds`/`excessByPeriod` en las entradas de tarea/persona/célula; **total del día = bache + exceso**; `netSeconds` = bache pendiente + exceso pendiente (clamp ≥0); los conteos de bache quedan intactos. El piso de LECTURA pasa a `BACHE_MIN_SECONDS` (el legacy `gap_threshold_seconds` deja de elevar el piso). Buckets persistidos en `gap_excess_buckets` (082) vía `lib/db/repos/gap-excess-buckets.ts`: clave `(task_id, scope_key, bucket_date, period)` con `scope_key` = `member:<id>` (planilla) / `person:<id>` (plataforma) y `cap_seconds` persistido (un cambio futuro del tope no reinterpreta filas viejas).
5. **Exceso de plataforma** (`lib/domain/delivery-daily.ts` + `lib/services/supabase-sync.ts`, `lib/db/repos/initiatives.ts`): mismo motor, misma partición, mismo gate por hueco. **Tolerancia de plataforma = constante `SUPABASE_MAX_GAP_TOLERANCE_SECONDS` (120 s)** porque las iniciativas Supabase no tienen fila en `tasks`: con la MISMA tolerancia la paridad planilla↔plataforma es exacta (R9.1). Los buckets de plataforma se persisten en el batch de `recomputeDeliveryDaily` (`scope_key = person:<id>`, `task_id = supabase:<schema>`).
6. **Justificación del exceso por período** (migración `083_gap_justifications_excess_anchor.sql`): `anchor_kind` ('window' | 'excess') + `excess_date`/`excess_period` con índice propio. El exceso se justifica por PERÍODO (no por ventana sintética: inventar un from/to colisionaría con las claves de bache reales) con el mismo flujo del slider (motivo/link inmutables, void del autor); las lecturas de VENTANA filtran `anchor_kind='window'` y el exceso tiene clave de anclaje PROPIA (`task|anchor|excess|fecha|período`). **Clamp O2**: `min(pedido, bucket)` con tope apilado — el pendiente nunca queda negativo.
7. **Promedios precomputados** (migración `084_initiative_metrics.sql` + `lib/services/initiative-metrics.ts`, `lib/services/baches-metrics.ts`): `initiative_user_metrics` (PK iniciativa+usuario) con tareas hechas, promedio de tiempo por tarea y promedio de bache; `initiative_daily_gap_stats` (agregado diario de bache Supabase) colgado de `recomputeDeliveryDaily`. El worker las recomputa **enteras en UN batch por sync** atado al sync, con **promedios sobre el histórico completo** derivados de los agregados diarios (077/084) — **0 agregación al vuelo** en las vistas, que leen la fila persistida. La migración es DDL only; la población es un backfill JS idempotente del boot (patrón 077).
8. **UI** (`components/feature/baches/baches-view.tsx` + `components/feature/pm-dashboard/detail-dialogs.tsx` + `components/feature/baches/initiative-metrics.tsx`): sección "Exceso por período" por día (Mañana/Tarde con minutos + segundos crudos), badges de exceso en tarea/persona/total, slider de justificar/anular por período (reusa el patrón de ventanas) y promedios por iniciativa con drill-down por usuario. Tokens existentes (ámbar para el exceso, igual que otros avisos del repo).
9. **Docs/verificación**: esta entrada + suites nuevas (`baches-excess-domain`, `baches-overview-excess`, `gap-excess-buckets`, `pm-dashboard-baches`, `baches-excess-justify`, `supabase-excess-domain`, `baches-overview-supabase-excess`, `gap-excess-buckets-supabase`, `baches-supabase-excess-justify`, `baches-excess-view`, `initiative-metrics`, `task-sheets-excess-writer`, `migrations-rework-baches`, `tasks-max-tolerance`).

**Reglas de negocio**:
- **Pieza <10 min → exceso; pieza ≥10 min → bache; cero doble conteo.** El exceso nunca re-cuenta segundos ya contados como bache (gate por hueco); partir por pausas o por límites de período NO re-clasifica nada.
- **Períodos de exceso 09:15–13:00 / 14:00–17:00 ART, tope 1 h por (persona, tarea, período, día)**, sin arrastre al otro período ni al día siguiente. El tramo de pausa (almuerzo 12:55–14:05 + breaks fijos 11:00–11:15 / 16:00–16:15) no suma.
- **El exceso se justifica por período** (anclaje propio 083, clamp al tope del bucket); anular es fila nueva y el pendiente nunca es negativo. Planilla y plataforma comparten el motor.
- **Paridad planilla↔plataforma**: la tolerancia de plataforma es una CONSTANTE (120 s) hasta que exista config por iniciativa (una migración 085 + superficie de edición si el producto la quiere); con tolerancias iguales el exceso es idéntico.
- **Forward-only**: sin backfill histórico. El overview calcula el exceso **EN VIVO** desde las filas fuente (`task_sheet_rows` / `initiative_deliveries`) y **NO lee los buckets persistidos (082)** — una fecha vieja lo muestra aunque su bucket no exista. Forward-only aplica a los artefactos PERSISTIDOS (082, payload derivado, stats diarias): el writer reescribe solo las fechas que re-sincroniza y no se backfillea nada.
- **El exceso NO notifica**: las notificaciones (`detectSheetGaps`, umbral fijo 10 min sobre filas — 15 antes del 2026-09-30; el intra alerta con el MISMO umbral sobre el remanente) siguen crudas a propósito.
- **Rollback**: revertir el código deja las columnas/tablas 081–084 sin uso (descartables, sin migración inversa); el bache ≥10 min y el resto de las reglas quedan intactos.

---

## Revert: breaks-fijos (2026-09-23, revierte la regla flexible 2026-09-16)

**Qué resuelve**: decisión del usuario (autoritativa) — los breaks flexibles
(11:00–13:00 / 16:00–17:00 con permitido de 15 min por-gap) se revierten a
horario fijo **11:00–11:15 y 16:00–16:15**, con la misma semántica que el
almuerzo pero SIN gracia (tramo exacto). SOLO HACIA ADELANTE, sin backfill:
las fechas que el sync/push vuelve a tocar se reescriben con fijo; el
histórico no re-sincronizado conserva la matemática que tenía.

**Qué se implementó** (revierte `Regla: break-flexible (2026-09-16)`; `Feature:
breaks-oficiales (2026-09-14)` vuelve a VIGENTE):
1. **`lib/domain/baches.ts`**: vuelve `BREAK_WINDOWS_SEC` (11:00–11:15 /
   16:00–16:15) + `overlapWithBreaksSec` + `breakReasonOfStartSec`;
   `PauseCutReason` vuelve a `lunch|break-morning|break-afternoon` con etiquetas
   "corta en break …" y segmento gris; `netSecondsOfWindowHM` resta breaks;
   se eliminan `FLEX_BREAK_*`, `flexWindowNetOverlapSec`, `applyFlexBreaks`,
   `FlexBreakItem` (se conserva `parseBacheDaySeconds` para ventanas Supabase
   "HH:MM").
2. **`lib/domain/seguimiento.ts`**: `splitGapByWindows` vuelve a excluir
   breaks (breaks/cuts con motivo, `getBreaksOverlapSeconds`,
   `getPauseCutReasons`); se eliminan `timelineFlexAutoBreak`,
   `timelineGapAutoSeconds`, `timelineGapNetSeconds`; `sumGapsLunchAware` y
   `netTaskSeconds` restan breaks.
3. **Servicios**: sin `applyFlexBreaks`/`autoBreak*` en `baches-overview.ts`
   (neto = total − justificado), `pm-dashboard-core.ts`, `pm-dashboard.ts`,
   `seguimiento.ts` ni `task-sheets.ts` (`effectiveGapSeconds` vía splitter;
   el writer persiste fijo hacia adelante, sin backfill).
4. **UI**: fuera badge/contadores/tooltips "Break automático"; vuelven las
   etiquetas "corta en break …" y el gris de break (mismos tokens/dark mode).
5. **Tests**: se eliminan los 4 suites flex puros (`baches-flex-break`,
   `seguimiento-flex`, `seguimiento-mai-anchor-flex`, `task-sheets-flex-writer`);
   `baches-breaks` vuelve a fijo (10:50–11:30 = 25 min); fixtures sin
   expectativas `autoBreak`.
6. **Docs**: esta entrada + `docs/sheets-ingest.md` (breaks fijos en el
   pipeline post-insert).

**Reglas de negocio**:
- **Breaks fijos 11:00–11:15 / 16:00–16:15, sin gracia**; ejemplo canónico:
  10:50–11:30 = 25 min netos (10 + 15) con 11:00–11:15 en gris.
- **Forward-only**: sin backfill del histórico (igual que el régimen flexible).
- **Todo cambio documentado con fecha** (convención permanente del usuario).

---

## Vista rápida de iniciativas + single-select (2026-09-23, corrige la unión del mismo día)

**Qué resuelve**: corrección del usuario (autoritativa) — la entrada anterior
implementó unión multi-select (`?schema=a,b` concatenando vistas). MAL. Lo
correcto: el popover `+ N más` administra QUÉ pills se ven (favoritos
per-user); el filtrado sigue single-select como siempre. La tabla
`seguimiento_prefs` se reutiliza TAL CUAL (sin nueva migración): ahora guarda
el conjunto visible, nunca la selección.

**Qué se implementó**:
1. **Prefs = visible set** (`080_seguimiento_prefs.sql` solo cambia
   comentarios + `seguimiento-prefs.ts` repo/action idem): `schemas_json`
   son los favoritos en orden del usuario. Estructura, auth canónica
   (`getCurrentUserId`) y debounce-800-solo-si-cambió intactos. El cliente
   NUNCA guarda el vacío (quitar la última muestra todo sin persistir).
2. **Fila solo-favoritos** (`initiative-multifilter.tsx`, reescrito, mismo
   path): pills Links `?schema=` con UN solo valor (clases/tokens exactos de
   `InitiativePills`) + pill `+ N más` (N = total − visibles). Sin truncado
   artificial: la fila crece solo por elección del usuario. Selección fuera de
   favoritos (deep-link explícito) = dato visible + pill extra seleccionada
   sin persistir. Sin "Limpiar todo" (vaciar caería en el fallback
   mostrar-todo y confundiría; quitar es un tap por fila).
3. **Popover = manager de visibilidad** (shadcn Popover + Input): buscador en
   vivo sin tildes; secciones "Vista rápida (N)" con check + "Otras
   iniciativas (N)"; cada fila agrega/quita del visible SIN navegar ni
   cambiar el filtro; nativo afuera/Esc; el toggle no cierra.
4. **Single-select en todo** (`lib/domain/seguimiento.ts`: fuera
   `parseSchemaParam`/`serializeSchemaParam`/`schemaFilterValues`; quedan
   `toggleVisibleKey` + `resolveVisibleKeys` + `hiddenInitiativeCount`
   re-documentados — las comas NO se parten, "a,b" es token opaco):
   `lib/services/seguimiento.ts` vuelve a `string | null` (fuera
   `SchemaFilter`/`toSchemaSet`/`singleSchemaId`, el `IN` y
   `listDeliveriesForFilter`; justificados por día como antes);
   `seguimiento-view.tsx`, `member-dialog.tsx`, `actions.ts` y células/hidden
   a valor único; `initiative-pills.tsx` pierde `selectedKeys` (conserva
   `filterValue` para persistir favoritos).
5. **Pages (supervisor + PM en paridad)**: visible = prefs si existen, si no
   TODO (compat hasta que el usuario cure); seleccionada = explícita si
   resuelve (aunque salga de favoritos) si no primera visible; stale y
   ausencia → redirect a la primera visible (el redirect-to-first de siempre,
   ahora sobre favoritos).
6. **Shipping**: vuelve a regla de UNA (toda la lógica de "todas Shipping"
   en unión se elimina con la unión).

**Tests**: `tests/seguimiento-vista-rapida.test.ts` reemplaza a
`seguimiento-multiselect.test.ts` (14: toggle, resolve incl. comas-opacas,
+N, celulaHref single, prefs roundtrip/aislamiento/saneo + tabla 080).
Suites verdes: 30 (vista-rápida + scope) + 177 (seguimiento/timeline/justify)
+ 191 (baches/justify). `tsc` limpio; `eslint` 0 errores en tocados (3
warnings preexistentes en `member-dialog.tsx`).

**Reglas de negocio**:
- El popover NUNCA filtra y las pills NUNCA concatenan: visibilidad ≠ selección.
- Prefs por usuario, nunca globales; un deep-link explícito no pisa prefs ajenas.
- Sin selección válida no hay vista vacía: redirect a la primera visible.
- Vacío no se persiste: quitar la última muestra todo; el reload restaura.

---

## Multi-selección de iniciativas con unión + prefs per-user (2026-09-23)

**Qué resuelve**: pedido usuario — pasar del filtro único (`?schema=` concrete, redirect-to-first) a multi-selección con unión de iniciativas, con persistencia por usuario y sin que el panel de pills crezca con el catálogo.

**Qué se implementó**:
1. **URL en unión** (`lib/domain/seguimiento.ts`: `parseSchemaParam`/`serializeSchemaParam`/`schemaFilterValues`, puros y client-safe): `?schema=` acepta lista con comas (schema_id, task id o nombre legacy); un solo valor = deep-link histórico intacto. La **URL explícita manda** sobre lo guardado y nunca lo pisa (un link compartido no contamina prefs ajenas); sin `?schema=` se hidrata desde `seguimiento_prefs` y se redirige a la unión serializada (nunca vista "Todas"); default sin prefs = primera pill (vista inicial idéntica a la anterior); claves stale se dropean en silencio (todo stale → default).
2. **Filtro multi** (`components/feature/seguimiento/initiative-multifilter.tsx`, client): hasta 4 pills seleccionadas visibles + pill `+ N más ▾` (N = ocultas + no seleccionadas, `hiddenInitiativeCount` pura y testeada); popover shadcn (Popover + Input) con buscador en vivo (normalizado sin tildes), secciones Seleccionadas (N) + Limpiar todo y Otras iniciativas (N), check por fila, scroll `max-h-[320px]`; cierra con click afuera/Esc, el toggle no cierra. Navegación con `useTransition` + `router.push` (como `CelulaTabs`) + prefetch en hover; estado optimista local para toggles rápidos. Mismas clases/tokens que `InitiativePills` (dark-mode gratis, sin rediseño). El filtro nunca queda vacío (quitar la última se ignora; Limpiar todo conserva la primera).
3. **Persistencia per-user** (migración `080_seguimiento_prefs.sql` + `lib/db/repos/seguimiento-prefs.ts` + `lib/actions/seguimiento-prefs.ts`): tabla `seguimiento_prefs(user_id PK FK users, schemas_json, updated_at)` — **una fila JSON, no filas por key**: 1 write por guardado (presupuesto Turso), espejo del patrón `notification_prefs`. Repo `get/set` con saneo (trim/dedupe/cap 50); actions solo-supervisor/PM sobre la auth canónica `getCurrentUserId` (sin segunda fuente). El cliente guarda con debounce 800 ms y **solo-si-cambió** (A→B→A rápido = 0 writes); el load nunca guarda.
4. **Reporte en unión** (`lib/services/seguimiento.ts`: `SchemaFilter = string | string[] | null` + `toSchemaSet`/`singleSchemaId`): `buildDailyReport`/`buildRangeReport`/`getCelulaRangeReport`/`getSupervisorRangeReport`/drill-down aceptan conjunto; la cobertura externa mira trabajo **fuera del conjunto** (lo seleccionado no se marca "cambio de iniciativa" entre sí); `reportSchemaId` legacy = el único o null en unión (la UI usa su prop aparte). Justificados azules: el rango trae **1 query** (`getActiveForRange`) en vez de 1 por (día × schema) — mismos números, menos reads. Nuevo repo `listDeliveriesByRangeAndSchemas` (IN, 1 query). Las pages traen **1 query de rango + filtro en memoria** (igual que antes) y preloadean reporte + dependientes.
5. **Ambos twins en paridad** (supervisor + PM readOnly): misma resolución de selección, mismas secciones por entrada seleccionada en orden (detalle Sheets + fila Supabase c/u con stats en memoria), dependientes por links (solo-Sheets) o movimiento de la unión. La PM además ahorra 1 query (antes: scoped + reporte interno duplicados).
6. **Acoples definidos**: hidden del form + hrefs de célula (`buildSeguimientoCelulaHref`, sin cambio de firma) preservan la **unión completa**; drill-down muestra la unión pero la **justificación se atribuye a la primera seleccionada** (registros por `supabase:<schema>`, gap de unión no atribuible sin ambigüedad — con una sola vale lo anterior); Actualizar recorre los schema_id válidos en secuencia con un solo toast (ids de planilla se saltean: su sync es el worker CSV; antes el botón en Sheets pura erraba — ahora se oculta).

**Tests**: `tests/seguimiento-multiselect.test.ts` (14: parse/serialize, +N, celulaHref con comas, SchemaFilter, repo roundtrip/aislamiento/saneo + tabla 080). Suites existentes verdes: 46 + 90 + 180 (seguimiento/baches/timeline/justify). `tsc` limpio (ruido preexistente solo en `.next` generado); `eslint` exit 0 en tocados (3 warnings preexistentes en `member-dialog.tsx`).

**Reglas de negocio**:
- Unión = suma de entregas de las seleccionadas; la cobertura/"cambio de iniciativa" solo aplica contra trabajo fuera de la unión.
- Prefs por usuario, nunca globales ni hardcodeadas; un usuario no afecta a otro.
- Sin selección válida no hay vista vacía: redirect al default (primera pill).
- Shipping unificado solo si TODAS las seleccionadas son Shipping; mezclarla vuelve a vista con célula.

---

## Streaming /seguimiento M6: pills primero, pesado en Suspense + células con pending (2026-09-17)

**Qué resuelve**: entrar a M6 y cambiar de célula se sentía congelado — el parent esperaba `listDeliveriesByRange` + `preloadRpcMatches` + `listTaskSheetMembers` + `getTaskElapsedSummary` antes del primer paint, y el Suspense estaba debajo de esos awaits (no podía ayudar). El scope ≤7d ya estaba; no se reintroduce ni se toca el import estático de `loadSupabaseWorkByPersonByDates` (sin `require` diferido, sin ciclo task-sheets↔seguimiento).

**Qué se implementó** (mismos números, mismas reglas; solo cambia CUÁNDO se espera):
1. **Promesas sin await en el parent** (`app/seguimiento/page.tsx`): `sheetLinksPromise` + `scopedDataPromise` (1 query de rango + filtro en memoria + 1 preload, igual que antes) se crean sin esperar; las resuelven los hijos en streaming — `DependentCelulasSection`, `ActiveSheetChrome`, `SupabaseRowSection`, `ReportSection` — cada uno en su `<Suspense>` con skeleton (`role="status"`, nunca stuck silencioso). El parent solo espera lo mínimo para las pills (tasks/registered/células/roster).
2. **Células con feedback instantáneo** (`components/feature/seguimiento/celula-tabs.tsx`, client): `useTransition` + `router.push` con prefetch en hover/focus, spinner en la pill + "Cargando célula…" (`aria-busy`, `role="status"`), pills sin bloqueo. Hrefs puros y testeados (`buildSeguimientoCelulaHref` en `lib/domain/seguimiento.ts`: preserva rango + `?schema=` crudo).
3. **Scope sin duplicar lógica**: `SheetDetailSection` usa `scopedSheetRangeDates` (una sola fuente con el writer) en vez de su loop propio; goals siguen en `Promise.all` filtradas a la task activa dentro del Suspense del detalle (no bloquean pills) + TODO si crecen; heal-writes (`recomputeTaskSheetDates`) con TODO a background.
4. **Comentario stale** en `task-sheet-detail.tsx` (decía unscoped siempre): ahora documenta scoped ≤7d + unscoped histórico con filtro client-side.
5. Existe `app/seguimiento/loading.tsx` (skeleton de ruta): cubre la navegación con prefetch parcial.

**Tests**: `tests/seguimiento-scope-fecha.test.ts` suma regla scoped ≤7d/>7d + 4 de `celulaHref` (schema/rango/fallback/basePath/encoding).

---

## Perf invocations Vercel: guardias 20s/60s + matcher sin estáticos + sync 300s (2026-09-16)

Guardias adapta el poll de revisión a realtime (`live` 20s, resto 60s, tab visible; antes 2s fijos ≈14.4k/día/viewer), el matcher del proxy excluye `*.png|svg|ico|webmanifest` + `android-chrome-*|apple-touch-icon*` (las API siguen con auth) y SyncWatcher pasa a 300s (el worker emite cada 5min) con leader-election + jitter 0-30s en el refresh. Sin cambios de negocio.

## Perf /seguimiento M6: batch + single-fetch + scope chico (2026-09-16)

Batch cobertura Sheets (`listSheetRowsByMembersAndDates` 1 query + `loadSupabaseWorkByPersonByDates` por rango 1 query) y reporte single-fetch (parent trae `listDeliveriesByRange` 1 vez, `rangeDeliveries` evita la duplicada de `buildRangeReport`).
Detalle Sheets scoped ≤7 días (`listSheetRowsByMembers` + `listStatsByDates`) y TTL derivado 30s→5min; reglas baches/flex/meetings intactas.

---

## Meetings: tick 20min + exclusión total de baches con reunión (2026-09-16)

**Qué resuelve**: pedido usuario — "cada 20 min asegurar que no haya reunión y no cuente como bache, ni en sheet ni en plataforma". Antes: refresh 1/hora por hora ART (`lastMeetingRefreshHour`) y la plataforma contaba el bache con reunión (buildNetGaps sin busy); el writer además short-circuiteaba por `sheetCsvHash` (CSV igual = sin recompute aunque hubiera reunión nueva) y el overlap de meeting se calculaba sobre el wall (doble-resta con el almuerzo 12:55–14:05).

**Qué se implementó** (regla flex/lunch intacta, sin SDD):
1. **Tick 20min** (`scripts/sync-worker.ts` + `lib/services/google-meetings.ts`): guard por ms (`isMeetingRefreshDue`, puro y testeable) con `MEETING_REFRESH_MINUTES` (default 20), manteniendo `isWorkTime` (lun-vie 9–18 + finde 9–13 ART). El refresh sigue global por persona con token (NO por célula); el tick loguea visibilidad interna por célula (conteo de personas con reuniones nuevas por célula, sin cambiar permisos) y loguea skip de members con `personId` NULL (nunca reciben busy, sin romper el fanout).
2. **Recompute forzado aunque el CSV siga igual** (`recomputeForMeetingChanges` en `lib/services/task-sheets.ts`): cuando el refresh trae eventos nuevos, se reescriben los stats de ESA fecha para las tareas con filas de esas personas (scoped por fecha+miembros, 1 query cross-task + 1 recompute por tarea, best-effort). Sin esto el short-circuit por hash tapaba las reuniones hasta que la hoja cambiara.
3. **Exclusión sheets** (`effectiveGapSeconds`): el overlap de meeting se calcula sobre el neto post-lunch (`meetingOverlapPostLunchSec`, dominio client-safe) — una reunión 100 % dentro del almuerzo da 0 (el almuerzo ya la excluyó). Helpers en `lib/domain/baches.ts` (`MeetingBusyInterval`, `overlapBusySeconds`, `meetingOverlapPostLunchSec`, `MeetingWindowMs`, `overlapMeetingMs`) para no arrastrar `node:fs` al cliente; `task-sheets.ts` los reusa (`overlapWithBusy`/`meetingsToBusy` exportados).
4. **Exclusión plataforma** (espejo de sheets): `buildNetGaps`/`buildDayTimeline`/`aggregateMemberDeliveries` aceptan `busy` opcional (ms UTC, post-lunch por pieza, clamp ≥0; pieza 100 % cubierta → fuera de raw/counted/gapSeconds, con `meetingWindows` para el render). Lo consumen `buildSupabaseBaches` + `aggregateBachesOverview` (overview), `getSupabaseBacheWindows` (diálogo), top-10 PM (`pm-dashboard.ts`), timelines/cards/notis (`buildDailyReport`/`getMemberDayTimeline`/`detectSupabaseLongGaps` vía timelines). Sin busy el resultado es exactamente el histórico.
5. **Orden final: lunch → meeting → flex** (el flex corre al final solo sobre sobrevivientes; un gap 100 % reunión sale antes del flex y nunca consume permitido, por el piso de 600 s + capeo a `seconds`). Ventanas flex/lunch sin cambios.

**Garantía "imprevista 20min"**: una reunión que aparece en Calendar tarda a lo sumo un tick (≈20 min en ventana) en estar en `person_meetings` + recompute de su fecha; el siguiente render ya no la cuenta como bache en ninguna superficie. Fuera de ventana no corre ni se marca (corre al abrir).

**Tests**: `tests/meetings-bache-exclusion.test.ts` (7: sheets total/parcial, plataforma total/parcial vía `buildNetGaps`, lunch∩meeting sin doble-resta, flex+meeting, guard 20min puro).

---

## Uniformidad de baches entre vistas (S1/S2/S3, 2026-09-16)

**Qué resuelve**: el mismo (persona, tarea, fecha) mostraba números distintos según la vista — header 0m sobre cards accionables en M6 (S1), segmento rojo de timeline sin detalle en el diálogo (S2) y top-10 PM con tiempo cubierto que el drill excluía, 234' vs 26' (S3). Causas: el render de planilla recalculaba huecos SIN cobertura ni flex (el stat ya los excluía), el writer consumía el flex en orden inter-luego-intra (el overview en cronológico), los stats podían quedar viejos (filas sin recompute, con sello "fresco"), el diálogo colgaba la espera de su fila anterior (tarea corta filtrada = hueco huérfano) y el top-10 Supabase agregaba sin cobertura ni flex.

**Qué se implementó** (misma matemática en todas las superficies, verificado contra copia de prod + `tests/baches-uniformity.test.ts`):
1. **Pipeline compartido de planilla** (`lib/services/task-sheets.ts`): `buildGapDetails` acepta tope por día (el overview y los diálogos usan sin capar); `markGapDetailsCoverage` + `applyFlexToGapDetails` + `capGapDetails` aplican cobertura → flex → capa en el writer-merge, el fallback, la rama scoped y el diálogo. El writer consume el flex en cronológico ASC (igual que el overview).
2. **Saneado best-effort de stats viejos**: `findStaleGapDetailDates` compara huecos frescos vs stat persistido (total/máximo/conteo, misma matemática del writer); el render re-sincroniza esas fechas (`recomputeTaskSheetDates`, idempotente) y sirve lo saneado. El fast path también valida contenido (el sello no alcanza: payload "fresco" con stats rancios). Nunca rompe el render.
3. **Diálogo de planilla con cobertura** (`lib/actions/pm-dashboard-core.ts`): filtra cross-task/cross-source con la misma regla y expone `switches` (la UI ya los pintaba).
4. **Top-10 PM Supabase neteado** (`lib/services/pm-dashboard.ts`): `buildNetGaps` + cobertura cross-schema (idle-spans no cubren) y de planilla (acotada a días con huecos) + flex por (persona, tarea). Insights/líderes usan los mismos netos (días y días-largos sobre neto).
5. **Ancla del diálogo (S2)** (`member-dialog.tsx`): `toTaskViews(..., { includeAnchors: true })` conserva la fila portadora de una espera ≥10 min como registro NO-bache ("(tarea corta)", sin badge/badge propio ni pendiente propia — `isBacheDuration`). Default false = contrato histórico intacto. La regla ≥10 min no cambia.
6. **Detalle de planilla**: cards con badge "Break automático" (`TaskGapDetail.autoBreak/autoBreakSeconds`, opcionales) y conteo neto (`countPendingGapDetails`: cubiertos y 100 %-flex afuera, sin netear justificados).

**Hallazgo sobre el snapshot**: en ecardoso/M6 la segunda ventana (12:45→14:28) NO tiene cobertura en ninguna fuente — el stat estaba vieja (el writer nunca recomputó tras las filas de la tarde); el saneado la lleva a 33m/2 huecos. En Valentin/Search el top crudo era 208' + 15' + 11' = 234' exactos; ahora top/overview/diálogo dan 26'. En Mailén el rojo 11:56→12:46 (50') colgaba de una tarea de 80 s; el ancla lo explica.

**Residuales conocidos (no se tocan por alcance)**:
- Header de planilla pre-justificado: con justificaciones activas, el header muestra el neto cobertura+flex mientras overview/PM-top/diálogo netean justificado también (el justify path sigue crudo a propósito).
- KPI `bachesMinutos` y `redZone`/`baches[]` del PM son solo-planilla (scope histórico, no se amplía).
- Micros <5 min de la timeline (grises "Pausa corta") y ámbares 5–10 min huérfanos: split crudo vs ≥10 min preexistente, sin cambios.
- `baches-coverage.test.ts:698` ("sin switches (no filtra cobertura por diseño)") sigue en verde pero su nombre describe el comportamiento anterior (fixture sin cobertura).

---

## Etapa 2 de lecturas Turso: payload derivado de planilla (2026-09-16)

**Qué resuelve**: `SELECT * FROM task_sheet_rows WHERE task_id = ?` (`listAllSheetRows`) = 55,65M de 55,9M de Rows Read/día: la vista de planilla reconstruía stats + gaps + intensidad escaneando TODO el histórico en cada render de cada instancia efímera (el cache de 30s solo ayudaba dentro de un mismo proceso). Y el reporte de rango hacía 1 query de cobertura externa por día con movimiento.

**Qué se implementó** (mismos números, mismos colores; verificado contra copia de prod):
1. **Migración `072_task_sheet_derived.sql`**: tabla `task_sheet_derived (task_id PK, payload, gap_threshold_seconds, computed_at)`. El payload es el MISMO derivado que el cache in-process (`stats` + `gapDetails` + `intensity`, en JSON plano por (miembro, fecha)) más `memberIds` (el roster linkeado con el que se calcularon los stats) y `gapThresholdSeconds`.
2. **Escritura en el WRITER** (`recomputeTaskSheetDates`): después de `upsertDayStatsBatch`, `refreshTaskSheetDerivedPayload` lee los stats de las fechas afectadas (`listStatsByDates`, 1 query indexada) + las filas ya en memoria + el busy index ya calculado, y **mergea solo esas fechas** en el payload existente (saca las entradas de esas fechas y las reemplaza; el resto queda igual — es equivalente a recalcular todo porque todas las piezas son por (miembro, fecha)). Si la tarea no tiene payload, NO se crea uno parcial (lo puebla el render completo la primera vez); si cambió el umbral o el roster linkeado, tampoco se mergea (el render reconstruye).
3. **Lectura en el render** (`getSheetDerivedCached`): cache in-process 30s → payload persistido (1 fila por PK) si es fresco → si no, cálculo completo desde las filas (que además puebla el payload). Frescura: `computed_at >= tasks.last_synced_at`, mismo umbral y mismo set de miembros linkeados. Los writers pasan el MISMO sello ISO al recompute y a `setTaskLastSyncedAt` (`opts.syncStamp`), así el payload no queda "viejo" por milisegundos.
4. **Fallback**: payload ausente, JSON roto, versión desconocida → recálculo completo como antes (peor caso = comportamiento previo). `invalidateTaskSheetDerivedCache` sigue igual (in-process). Nota prod (hotfix 500 /seguimiento M6): si falta aplicar `072_task_sheet_derived.sql`, el render lo trata como miss best-effort (warn con taskId, sin 500) — aplicar la migración igual para recuperar el fast path de 1 fila.
5. **Reporte de rango**: la cobertura externa se carga con **UNA query para todo el rango** (`listDeliveriesByRange` + una pasada de `preloadRpcMatches`), y el slice de cada día se pasa por parámetro a `buildDailyReport` (`preloadedExternalWork`); antes era 1 query por día con movimiento. Mismo resultado (test de equivalencia día por día).

**Verificación de paridad (copia de prod, 143k filas de planilla)**: para M6 (106k filas, 38 fechas, payload 1,4 MB), Tag_Dataset, 1688 y Catalog — derivado del payload == derivado del escaneo (0 diferencias), merge incremental del writer (3 fechas y todas) == recálculo completo (0 diferencias), y payload forzado a viejo ⇒ recalcula (0 diferencias). Tiempo del render en M6: 2.378 ms → 8 ms.

**Tarea 3 — IMPLEMENTADA (2026-09-16, hacia adelante)**: las 2 superficies de PLANILLA sin cobertura cross-task/cross-source (`task-sheet-detail` y cards/KPI "Min. inactivos" del dashboard PM) leían `task_daily_stats`/`gap_windows_json`, que no aplicaban cobertura. Ahora la cobertura se aplica **en el writer** (`recomputeTaskSheetDates`), solo sobre las fechas afectadas:

1. **Cobertura por (miembro, fecha)**: `loadSheetCoverageByMemberDate` junta (a) filas de OTRA tarea de planilla de esos miembros/fechas (`listSheetRowsByMembersAndDate`, 1 query por fecha afectada) y (b) entregas Supabase de esas personas/fechas (`loadSupabaseWorkByPersonByDates`, 1 query por fecha + 1 pasada de matches). La regla de solape es la MISMA del dominio (`externalCoverNames` → `isCoveredByWindows`): overlap estricto de interiores (el borde no cubre), sin prorrateo, nombres deduplicados. **Ojo (2026-10-20)**: el overview de baches prorratea por encima de estos tramos; el writer persistido de stats y `task-sheet-detail` siguen con la marca por ventana entera (pendiente de writer + backfill).
2. **Orden cobertura → flex**: `markCoveredGaps` separa los tramos cubiertos de los sobrevivientes; `total_gap_seconds`/`max_gap_seconds`/`gap_count` persistidos SOLO suman sobrevivientes y el permitido flexible (`flexAutoSecondsOfDayGaps`) se consume únicamente con sobrevivientes — idéntico al overview. Un tramo cubierto no consume permitido (test dedicado).
3. **Marcado para la UI**: el payload derivado guarda esos tramos en `gapDetails` con `coveredBy: string[]` (segundos intactos, sin prorrateo). `task-sheet-detail.tsx` los pinta gris neutro (`COVERED_BAR_COLOR`) y la card dice "Cambio de iniciativa · trabajó en X" en lugar de Descanso/Descanso largo (nunca ámbar/rojo); la barra y las cards siguen sincronizadas por `from|to`.
4. **Idle-spans excluidos**: `loadSupabaseWorkByPersonByDates` descarta los bloques que `isIdleSpan` marca como inactividad probada (≥60 min cubriendo el almuerzo sin heartbeat). Sin esto, un bloque fantasma de 4 h tapaba huecos reales de planilla y el stat decía 0 mientras el front mostraba el bache (encontrado en la parity sobre copia de prod).
5. **Fix de consistencia en el overview**: `buildSupabaseBaches` descartaba las entradas sin baches propios, así que un día de trabajo DENSO en la iniciativa (sin baches ≥10 min) no aportaba su cobertura y el hueco de planilla volvía como phantom en el overview. Ahora la entrada se emite igual (el merge saltea las entradas sin baches para no crear personas/tareas vacías, y el test pura de `pre-pass` ya documentaba esa intención).
6. **Alcance hacia adelante**: el writer reescribe solo las fechas que re-sincroniza; el histórico conserva la matemática que ya tenía (no se reescribe). El camino de fallback del render (payload roto/ausente) recalcula desde filas SIN cobertura: hasta el próximo sync de esa fecha, el `gapDetails` puede volver a mostrar el tramo sin marcar (los números persistidos siguen siendo los del writer).

**Verificación de paridad (copia de prod `tracker-prod-copy.db`, 24 pares (tarea, fecha) en 11 fechas)**: los tramos cubiertos del writer (payload persistido) contra los `switches` del overview para la misma (tarea, persona, día) — suma de segundos, cantidad y nombres: **0 mismatches, 18.442 s == 18.442 s**. Tests: `tests/task-sheets-coverage.test.ts` (10: línea base, cross-task, cross-source, idle-span, bloque no-idle, borde, vista/stat, forward-only, flex no consumido) + `tests/baches-coverage.test.ts` (día denso de plataforma).

---

## Timeline per-iniciativa con cobertura externa (2026-09-16)

**Qué resuelve** (decisión del usuario, reemplaza al "Timelines por iniciativa intactas" de la entrada anterior): en `/seguimiento`, al abrir una iniciativa, el hueco en el que la persona estaba **trabajando en otra iniciativa** se pintaba rojo (descanso/descanso-largo) porque `buildDayTimeline` solo ve las filas de SU schema. Ahora ese tramo se pinta neutro y se marca el cambio de iniciativa.

**Qué se implementó** (opt-in, blast radius cero por defecto):
1. **`lib/domain/seguimiento.ts`**: `buildDayTimeline` acepta `externalWork?: Array<{ startMs, endMs, initiativeName }>` (`TimelineOptions`, opcional). Cada gap que solapa trabajo externo (overlap estricto de interiores — el borde NO cubre) se parte con la primitiva de cobertura: el tramo realmente solapado viaja como un gap propio con `coveredByInitiative` (nombres display deduplicados, fallback `"otra iniciativa"`) y el remanente queda como bache con sus `seconds`/`pieces` reducidos. **Prorrateo por solape real** (decisión usuario 2026-10-20; supersede el "sin prorrateo" de 2026-09-16/28): una sesión de 15 min dentro de un bache de 92 min resta 15 min, no 92. Los tramos cubiertos salen de `totals.gapSeconds` y suman a `totals.coveredGapSeconds` por sus segundos reales. Sin la opción (o sin solapes) el resultado es EXACTAMENTE el de siempre: mismos gaps, severidades, `activePct` y shape de `totals`.
2. **`lib/services/seguimiento.ts`**: `loadExternalWorkByPerson` carga las entregas de la MISMA persona/fecha en OTROS schemas con **UNA query** (`listDeliveriesByDate`, que ya trae `initiative_name` del JOIN) + `preloadRpcMatches` solo para usernames no resueltos (0 si el caller ya los pasó). Se usa en `buildDailyReport` (roster completo) y en `getMemberDayTimeline` (drill-down); con `schemaId` null **no consulta nada** (la vista ya incluye todas las iniciativas). El reporte de rango agrega 1 query por día con movimiento (mismo orden que su query de justificados por día, nunca por miembro).
3. **UI** (`member-timeline.tsx` + `seguimiento-view.tsx`): `timelineGapPaint` devuelve el gris "Cambio de iniciativa" (nunca rojo/ámbar) también para `coveredByInitiative`; el tooltip dice "Cambio de iniciativa: trabajó en X (no es inactividad)"; la card agrega el badge "Trabajó en X" y NO muestra "En tarea"/"Entre tareas" en tramos cubiertos; el header muestra "N en otra iniciativa"; `timelineGapSplit` y los `gapBuckets` del donut excluyen los tramos cubiertos (el tiempo cubierto no es descanso). Sirve igual para el timeline completo y el compacto (misma decisión de pintado, barra ↔ cards).
4. **Drill-down del miembro (2026-09-16, segunda pasada)**: las filas por tarea (`toTaskViews`) también reciben la cobertura (`getMemberDayExternalWork`, misma fuente/regla que el timeline vía `externalCoverNames`): la fila y/o el tramo posterior cubiertos se rotulan "Cambio de iniciativa · trabajó en X", NO dicen `(bache)` ni "En tarea"/"Entre tareas", y salen del neto pendiente (contador aparte en el header). La cobertura se aplica por ÁTOMO (fila self / tramo ≥10 min) antes del flex, igual que el overview ⇒ drill-down, overview y timeline dan los mismos segundos/conteos (test de consistencia con literales).

### Auditoría de superficies (que "todo concuerde")

| Superficie | ¿Muestra el cambio de iniciativa? |
| --- | --- |
| `/members/baches` (supervisor) y `/pm/seguimiento/baches` (PM) | ✅ sección muda "Cambios de iniciativa" + `switchCount`/`switchSeconds` |
| Drill-down del miembro (filas por tarea) | ✅ este cambio (rótulo + fuera del neto) |
| Timeline full y compacto | ✅ gris + badge + sin "En tarea"/"Entre tareas" |
| Diálogos del pm-dashboard (Supabase) | ✅ `BacheWindowsResult.switches` + sección muda |
| Donut/leyenda/stacked de `/seguimiento` | ✅ buckets y totales excluyen los cubiertos |
| Live "Ahora en mi célula" (`hasRealGap`) | ✅ (n/a hoy: llama sin schemaId; guard defensivo agregado) |
| Notificaciones de bache Supabase | ✅ n/a: sin schemaId + filtro por cobertura de planilla ya existente |
| **Detalle de tarea de planilla** (`task-sheet-detail`) | ✅ tramo gris + card "Cambio de iniciativa · trabajó en X" (writer + `coveredBy` en el payload) |
| **Dashboard PM (cards/KPI "Min. inactivos")** | ✅ totales persistidos (`total_gap_seconds`/`gap_count`) ya excluyen los tramos cubiertos |

### Pendientes conocidos (reportados, no arreglados por costo)

- **Histórico de planilla**: la cobertura del writer es **hacia adelante** — una fecha que no se re-sincroniza conserva los `total_gap_seconds`/`gap_count` que ya tenía (no se reescribe pasado). El overview, que recalcula siempre, puede mostrar menos baches que el stat de un día viejo.
- **Diálogo de justificación con path planilla** (`getBacheWindowsCore`): recomputa crudo a propósito (no lee cobertura cross-task) — es el flujo de justificar baches, no un agregado de totales.

---

## Paridad baches PM ↔ supervisor: cobertura prorrateada + CAPTCHA (2026-10-20)

**Qué resuelve** (caso reportado, Search 1P Legacy / Maria del Carmen Nicole Fernandez): el PM listaba un self-bache de 92′ (15:25→17:12) mientras el supervisor lo mostraba como "1 h 32 min en otra iniciativa · Captcha", con 0 baches y 100% activo. Causa doble: (1) captcha se inyectaba solo en `lib/services/seguimiento.ts` (`loadExternalWorkByPerson*`), nunca en `lib/services/baches-overview.ts`; (2) `unionCoverNames` descartaba la ventana PADRE entera por cualquier solape, así que 14.5′ de captcha borraban 92′ (incluido el tramo 16:15→17:12, sin captcha).

**Qué se implementó**:
1. **`lib/domain/coverage.ts`** (nuevo, puro): `splitRangeByCoverage` / `coverageSecondsOf` / `splitDaySecondsRangeByCoverage`. Recorta cobertura al rango, une solapes antes de restar (no descuenta dos veces), respeta el borde (solo interiores) y devuelve tramos cubiertos + no cubiertos.
2. **`lib/domain/seguimiento.ts`**: `unionCoverage` (nombres + segundos + partes) es la fuente única; `unionCoverNames` queda como wrapper de nombres. `buildNetGaps` acepta `coverage` y prorratea por pieza: `seconds`/`pieces` = remanente NO cubierto, `coverageHits` = tramos cubiertos. `buildDayTimeline` y `buildUnifiedDayTimeline` emiten esos tramos como gaps `coveredByInitiative` propios (mismo render gris) y calculan `coveredGapSeconds`/`gapSeconds` por segundos reales. `buildSingleModalGaps` usa los switches del server + `externalWork` como cobertura (ya no dropea el hueco entero).
3. **PM overview** (`baches-overview.ts`): captcha entra como fuente de primer nivel (`loadCaptchaWorkByPersonByDate`, sesiones ≥10 min, puente ≤120 s) SOLO al mapa de cobertura de PLATAFORMA (el path de planilla conserva su paridad tarea↔modal). Los baches de plataforma y planilla se prorratean; el resto de la ventana sigue como bache con la MISMA identidad `date|from|to` (justificaciones intactas). Los tramos cubiertos van a `switches`.
4. **Supervisor server** (`pm-dashboard-core.ts`): captcha + otros schemas como cobertura del canónico; switches y baches prorrateados en ambos paths (plataforma y planilla).
5. **Reporte canónico** (`bache-summary.ts`): `splitByCoverage` recibe `{names, coveredSeconds}` y resta solo el solape; `seguimiento.ts` cablea `unionCoverage`.

**Invariante**: misma persona+día+iniciativa → mismos minutos de bache y mismos switches en PM, supervisor, diálogo y reporte. El remanente de un bache parcial ≥10 min sigue justificable; el `<10 min` no se lista. Regresión: `tests/baches-captcha-parity.test.ts` (caso 2026-10-20: 77′ bache + 14.5′ captcha en ambas superficies) y `tests/coverage-prorating.test.ts`.

---

## Optimización de lecturas Turso — índices de task_sheet_rows (2026-09-16)

**Qué resuelve**: tres lecturas calientes pagaban Rows Read de más (auditoría de Insights sobre M6 = 106.000 filas en 37 fechas): el recompute filtrado por fechas leía toda la tarea (~106k × N), la cobertura cross-task por fecha resolvía con skip-scan `ANY(task_id)` (~143k por día) y la vista scoped leía todas las filas para después filtrar por miembro.

**Qué se implementó** (cero cambios de comportamiento — mismos resultados, mismo orden, mismos números):
1. **`lib/db/migrations/071_sheet_rows_read_indexes.sql`**: `idx_sheet_rows_task_date (task_id, date, member_id, sort_order)` + `idx_sheet_rows_date_member (date, member_id)`, ambos `IF NOT EXISTS` (idempotentes). Ojo: 030 ya había creado `idx_sheet_rows_task_date` con `(task_id, date)` — el `IF NOT EXISTS` es no-op donde existe (mismo seek; las columnas extra no cambian el plan porque la query hace `SELECT *` y ordena) y la crea completa donde falte. Los UNIQUE (`idx_sheet_rows_dedup` / `idx_sheet_rows_unique`) no se tocan: sostienen la idempotencia del insert.
2. **`listSheetRowsByDates`**: `INDEXED BY idx_sheet_rows_task_date`. Sin forzar, el planner puede elegir `idx_sheet_rows_dedup` (su orden satisface el ORDER BY) y caminar toda la tarea; forzado, `SEARCH (task_id=? AND date=?)` + b-tree temporal. Mismo SELECT/WHERE/ORDER BY.
3. **`listSheetRowsByMembers(taskId, memberIds)`** (repo nuevo): la rama scoped de `getTaskSheetView` lee solo los miembros visibles en vez de `listAllSheetRows(...).filter(visibleIds)`. Mismo WHERE+ORDER que el filtro ⇒ mismas filas y orden; `[]` sin miembros.
4. **`listSheetRowsFromDate`**: NO se tocó — no tiene callers (código muerto), así que forzar el índice ahí no ahorraría lecturas.

**Evidencia** (`EXPLAIN QUERY PLAN` sobre temp DB con datos, ver `tests/sheet-rows-read-indexes.test.ts`): `date = ? AND member_id IN (…)` pasa de `idx_sheet_rows_unique (ANY(task_id) AND member_id=? AND date=?)` a `idx_sheet_rows_date_member (date=? AND member_id=?)`; la lectura scoped pasa de 1.920 a 960 filas (payload y orden idénticos); `byDates` mantiene el mismo plan forzado o no (local ya elegía el índice de fecha; el forzado lo garantiza).

---

## Cobertura unificada anti-phantoms (capas 1 y 2)

**Qué resuelve**: rotar A→B→A generaba un bache fantasma en A durante el trabajo en B (y viceversa): el overview agrupaba Supabase por `(día, schema)` sin ver otros schemas, y el merge sumaba esos baches sin chequeo de cobertura (planilla sí lo tenía). Doble conteo: el tiempo figuraba como trabajo en B Y como bache en A.

**Qué se implementó**:
1. **Capa 1 — agregado** (`lib/services/baches-overview.ts`): `SupabaseBacheEntry` gana `coverage` (ventanas de TRABAJO no-idle por fecha, en segundos ART — los idle-spans son inactividad probada y no cubren); el mapa `coverage` las suma con `taskId: "supabase:<schema>"` y AMBOS loops (planilla + merge Supabase) filtran con la MISMA semántica exacta (`isCoveredByWindows` + `continue`: overlap estricto, borde no cubre, sin prorrateo, antes del flex). Alcance solo por personId (`member:<id>` nunca matchea: sub-cobertura segura documentada).
2. **Capa 2 — diálogo Supabase** (`lib/actions/pm-dashboard-core.ts`): `getBacheWindowsCore` carga los intervalos de otros schemas de la persona (UNA query indexada al rango + match bulk; en la práctica los diálogos abren por día) con la misma semántica; además se fijó el par ventana↔segundos (el sort los desalineaba: segundos cruzados entre ventanas). Path Sheets del diálogo sin cambios (fuera de scope).
3. **Timelines por iniciativa (REEMPLAZADO 2026-09-16)**: al principio quedaron intactas (vistas de actividad), pero el usuario decidió lo contrario: el hueco en A durante trabajo en B NO debe pintarse rojo. Ver `Timeline per-iniciativa con cobertura externa (2026-09-16)`.

**Efecto buscado**: baches de planilla que eran phantoms desaparecen del overview (ej: gap 09:05→09:30 con trabajo 09:20–09:30 en otra iniciativa: 50 → 25).

---

## Cambios de iniciativa visibles en el front (2026-09-16)

**Qué resuelve**: los huecos cubiertos se descartaban en silencio (`continue`), así que el PM/supervisor veía "no hay bache" pero no POR QUÉ. Ahora el hueco cubierto se conserva en una estructura SEPARADA y se renderiza como sección muda "Cambios de iniciativa (no cuentan)".

**Qué se implementó**:
1. **`lib/services/baches-overview.ts`**: nuevo tipo `BacheSwitch` (`date`/`from`/`to`/`seconds`/`coveredBy` con los nombres display deduplicados de lo que cubrió: título de planilla o `initiative_name` de plataforma). Los dos loops de cobertura guardan el hueco ahí en vez de tirarlo; `BacheTaskEntry` expone `switches` + `switchCount`/`switchSeconds` y persona/célula los suman. **Los switches NO entran a `baches[]`**: `bacheCount`/`totalSeconds`/`netCount`/`netSeconds`/justificados/flex quedan idénticos.
2. **`components/feature/baches/baches-view.tsx`**: sub-lista muda por día (unión de días con baches y con cambios: un día solo-cambios también se ve), contador `· N cambios de iniciativa` en persona y tarea, y el porqué explícito ("No cuenta como bache: la persona trabajó en otra iniciativa en ese rango") como tooltip + línea de ayuda. Estilo apagado (muted), sin barra ni número grande.
3. **Diálogos (capa 2 ampliada)**: `BacheSwitchWindow` viaja en `BacheWindowsResult.switches` (Supabase coverage-aware; nombres del JOIN de iniciativas; path planilla devuelve `[]` porque no filtra cobertura) y `detail-dialogs.tsx` pinta la misma sección muda + contador en el pie.
4. **Alcance nuevo**: una tarea (o persona) que quedó SIN baches pero CON cambios ahora aparece listada (métricas en cero) — es el caso "no hay bache, ¿por qué?". No altera ningún total; sí puede cambiar el `N tareas`/`N personas` del encabezado y evitar el empty state.

---

## Regla: break-flexible (2026-09-16) — REVERTIDA 2026-09-23 (ver `Revert: breaks-fijos (2026-09-23)` arriba; queda como registro histórico)

**Qué resuelve**: los breaks fijos de la spec 2026-09-14 se eliminan y los reemplazan dos franjas amplias donde los primeros 15 min de inactividad no cuentan, una sola vez por franja: mañana 11:00–13:00 y tarde 16:00–17:00 ART, por persona, por día y por tarea.

**Qué se implementó** (supera a `Feature: breaks-oficiales (2026-09-14)`, que queda como registro histórico):
1. **`lib/domain/baches.ts`** (fuente ÚNICA): `FLEX_BREAK_WINDOWS_SEC` (11:00–13:00 / 16:00–17:00) + `FLEX_BREAK_ALLOWANCE_SEC` (900) + `parseBacheDaySeconds` ("HH:MM" y "YYYY-MM-DD HH:MM:SS") + `flexWindowNetOverlapSec` (overlap menos almuerzo dentro del tramo). `BREAK_WINDOWS_SEC` / `overlapWithBreaksSec` / `breakReasonOfStartSec` eliminados; `PauseCutReason` achicado a `"lunch"`; `netSecondsOfWindowHM` queda lunch-only (el auto-break vive por-gap en el agregado, independiente de las justificaciones).
2. **`lib/domain/seguimiento.ts`**: `splitGapByWindows` parte SOLO por almuerzo (`breaks` siempre vacío, compat); `sumGapsLunchAware` lunch-only; `getBreaksOverlapSeconds` eliminado; `member-dialog` (`toTaskViews`) expone solo `lunchExcludedSeconds`.
3. **`lib/services/baches-overview.ts`**: `applyFlexBreaks` marca el primer bache ≥10 min que solape cada ventana (`auto = min(900, overlap-neto)` capeado a `seconds`); `BacheItem` gana `autoBreak` + `autoBreakSeconds`; tarea/persona/célula ganan `autoBreakSeconds`/`autoBreakCount` con `netSeconds = total − justified − autoBreak` (clamp ≥0) y `netCount` que excluye SOLO los 100 % cubiertos (los parciales cuentan 1).
4. **UI**: badge "Break automático · X" (esmeralda, espejo del badge azul de justificado) en `baches-view.tsx` + contadores en totales/día/tarea; copy actualizado ("sin almuerzo"; el break flexible no corta piezas).
5. **Consistencia PM ↔ overview (resuelta 2026-09-16, decisión del usuario)**: `getBacheWindowsCore` (`lib/actions/pm-dashboard-core.ts`, diálogo PM) aplica el MISMO permitido vía `applyFlexBreaks` (fuente única, sin duplicar lógica: adapta cada ventana a ítem temporal con segundos exactos y vuelca `autoBreak`/`autoBreakSeconds`; `totalMinutes` queda neto). El diálogo muestra badge "Break automático · X" por ventana (cruda + badge, igual que el overview). Superficies que siguen con finalización propia (reportadas, no forzadas): `getPmDashboard` (cards/KPI desde `task_daily_stats` agregados por día — ahora netos de flex hacia adelante, pero sin atribución por ventana) y timelines visuales (actividad, no ranking).
6. **Drill-down `toTaskViews` (resuelto 2026-09-16, decisión "hacia adelante")**: re-finaliza por pieza contada ANTES del merge en `gapAfter` (el merge fusionado diverge: caso 12:50→16:05 consume 300s de mañana fusionado vs 0 partido) con la fuente única (`applyFlexBreaks` vive en `lib/domain/baches.ts`, client-safe, re-exportada desde el overview para compat). Las filas siguen crudas (`durationSeconds`/`gapAfterSeconds`); el automático viaja en `autoBreakSeconds`/`gapAfterAutoBreakSeconds` (badges + neto pendiente del header). Paridad de minutos con el overview salvo knife-edges de truncado HH:MM (<60 s).
7. **Writer de stats HACIA ADELANTE (régimen 2026-09-16, sin backfill)**: `recomputeTaskSheetDates` (punto único que usan sync CSV y push) persiste `totalGapSeconds` neto del permitido (fuente única, alcance miembro/tarea/fecha/ventana). `gapCount`/`maxGapSeconds`/`gapWindowsJson` siguen crudos de detección. Corte de régimen: fechas nunca re-sincronizadas conservan matemática vieja (breaks fijos); cada fecha que el sync/push vuelve a tocar se reescribe con regla flexible. Notificaciones (`detectSheetGaps`, umbral 10 min sobre rows desde 2026-09-30) siguen crudas a propósito.
8. **Seguimiento /seguimiento cards netas (2026-09-16)**: `timelineFlexAutoBreak` (`lib/domain/seguimiento.ts`, fuente única `applyFlexBreaks`) netea focos (`stats.baches`), stacked (`gapSeconds` neto, `work` intacto), donut (por gap, 100 % a break fuera) y minutos-en-tarea (`workSeconds`, una sola definición de trabajo); la timeline visual sigue cruda (`seconds`, auto en `autoBreakSeconds`).
9. **Timeline visual parte neto+auto (caso Mai 2026-09-16, solo presentación)**: la barra del gap pinta neto (severidad por neto) + tramo auto en gris lunch/break con tooltip "Break automático · 15 min" (100 % a break = toda gris, neto 0 ya fuera de donut/stacked); `timelineGapSplit` expone el neto (`gapSeconds` neto + `autoBreakSeconds`/`autoBreakCount`, paridad timeline↔dialog↔cards vía `timelineGapNetSeconds`/`timelineGapAutoSeconds`) y las cards llevan badge "Break automático · X" espejo del diálogo. El ancla del diálogo aclara "Esta tarea no es el bache — el bache es su espera de X hasta la siguiente". Paridad timeline↔dialog con tolerancia <60 s por truncado HH:MM (`toArgTime` pisa segundos).
10. **Drill-down seguimiento: modal único día completo ≥10′ incl. justificados, sin encadenado (2026-09-16, supera al doble-modal)**: el click en la timeline abre UN solo `MemberDayDialog` con TODO lo ≥10′ de esa iniciativa+día (self tarea-y-espera + gap espera, `buildNetGaps` counted + `applyFlexBreaks` + justificados, misma fuente que el día completo del PM — `buildSingleModalGaps` pura en `member-dialog.tsx`, sin segundo fetch). Cada fila: ventana HH:MM + origen `bacheOriginOfKind` (En tarea/Entre tareas) + minutos canónicos `bacheMinutes` + badges Justificado / Break automático / Bache largo (≥30) + Justificar/Anular inline por fila (mismo payload que el PM, sin abrir otro dialog). Header único `N gaps · X total neto · Y pendientes · Z justificados · W break` (canónicos, total = pendientes + justificados netos). El botón Ver encadenado (`BachePersonDialog` dentro del drill-down) se eliminó — el resto de superficies que usan `BachePersonDialog` (baches-view, alert-cards, task-sheet-detail) intactas. Ancla corta con explainer, severidad por neto, `coveredByInitiative` fuera (sección muda) y tolerancia <60 s HH:MM intactos.

### Reglas de negocio

- **Permitido 15 min por ventana, por persona, por día, por tarea**; baches <10 min no existen para la regla ni la consumen; 10–15 min van enteros a break, el resto parcial (ej: 11:30→12:00 = 15 break + 15 bache); almuerzo 12:55–14:05 se resta primero.
- **PM y supervisores ven lo mismo**: el diálogo PM (`getBacheWindowsCore`) y el overview (`aggregateBachesOverview`) comparten `applyFlexBreaks` (mismos netos para los mismos gaps).
- **Las stats ya persistidas toman la regla desde el próximo sync** (mismo comportamiento histórico que el almuerzo).

---

## Push delta 1688: variante del mirror-push sin site-split (2026-09-15)

`apps-script/mirror-push-1688.gs` + sección 1688 en `apps-script/README.md`: misma lógica que M6 (`m1688*`, propiedades `1688_*`, estado propio `_push_state_1688`, slots de mirror vía `desdeFila`/`hastaFila`) sobre headers 1688 (`STATUS`/`USER_ID`/`TIM_DAY`, `TIM_DAY` gana a `SEARCH_DATE`; `Completed` vale como done). Extras propios: `DETAIL`→`detail_json.detail`, decisiones a sus columnas, resto `MSO_*`/`OFFERING_*`→resto de `detail_json` (server sin cambios — ya caía ahí; M6 intacto). Sin site-split (`isPerSiteCounting` solo M6): gate `member|fecha|producto|resultado` igual que el sync, `planilla: "1688"` resuelve por título. Detalle + nuance del gate con distinto resultado en `docs/sheets-ingest.md` (sección 1688). Tests: `tests/mirror-push-1688-parity.test.ts` (4: paridad filas+stats incl. `TIM_DAY` dd/mm/aaaa, mapeo, guards, no-site-split en ambos paths; solo temp DBs).

---

## Pull CSV desactivable por tarea: push-only M6 (2026-09-15)

`isSheetPullDisabled(task)` (`lib/services/task-sheets.ts`, fuente única: `SHEET_PULL_DISABLED_IDS` por id + fallback `SHEET_PULL_DISABLED_TITLES` exacto): `syncAllTaskSheets` (worker + cron fallback) saltea las listadas con log `pull deshabilitado (push)` y `ok:true + skipped:true` (no failed); el sync manual ("Sincronizar ahora", alta/edición) ignora el flag (backfill explícito). Wiring prod + checklist en `docs/sheets-ingest.md`. Tests: `tests/sheet-pull-disabled.test.ts` (4).

---

## Push delta M6: Apps Script espejo→push con slots de mirror (2026-09-15)

`apps-script/m6-sync-and-push.gs` + `apps-script/README.md`: un solo trigger que encadena copia pesada y push (el push solo corre si la copia terminó OK, imposible leer a medio copiar) que difunde filas trabajadas de `Hoja 1` (gate done/completed + `FECHA`==día de inicio + par same-day, clave `LOWER(mail)|día|producto|site|resultado`, hash SHA-256 vs hoja oculta `_push_state` — única escritura, en hoja separada) en páginas de filas consecutivas con `desdeFila`/`hastaFila` = bounds del mirror para que `sort_order` == nº de fila (los UNIQUEs posicionales 030/041 descartarían contenido nuevo con slot ocupado; así el reenvío es byte-idéntico y la edición in-place converge con el re-pull CSV, append-only). Prueba local solo-temp: `tests/m6-mirror-push-parity.test.ts` (5: paridad filas+stats, guards, delta/idempotencia con re-pull en paralelo, dupes de origen, costo 10k: CSV-full 874 KiB vs push-delta 2 POSTs × 12 filas 2.1 KiB, estable 0 POSTs). Detalle + seguridad del polling en `docs/sheets-ingest.md` (sección delta M6).

---

## Push planillas Apps Script: POST /api/ingest/sheets (2026-09-15)

Endpoint push para Apps Script (`app/api/ingest/sheets/route.ts` + `lib/services/sheets-ingest.ts`): auth `x-ingest-secret` vs `SHEETS_INGEST_SECRET` en tiempo constante (401 sin header / 403 inválido / 500 sin configurar, secreto jamás en logs); body `{planilla (id o título), desdeFila, hastaFila, filas: [{mail, inicio, fin, iniciativa?, intento?, extras?}]}` validado estricto (400) con cap 2000 filas (413 → paginar). Mapeo fila→`task_sheet_rows` con las mismas funciones del CSV (`classifyResult`/`normalizeTimestamp`/`parseElapsed`, alias manual + auto-match global, gate de duplicados por producto +site en M6, corte `SYNC_FROM_DATE`); inserta idempotente (`insertSheetRows`) y recalcula SOLO miembro-día afectados vía `recomputeTaskSheetDates` — el bloque del sync extraído sin cambios (mismos umbrales/ventanas: piso 10 min, remanente intra `net − M`, almuerzo/breaks/reuniones) + `detectSheetGaps` best-effort. Responde `{ok, insertadas, fechasRecalculadas}`. Contrato + tabla de mapeo + rotación del secreto en `docs/sheets-ingest.md`. Tests: `tests/sheets-ingest.test.ts` (11: auth, paridad CSV↔push, vacío, shape, 404, 413, idempotencia).

---

## Retry fetch planillas: 3 intentos con backoff+jitter (2026-09-15)

`fetchSheetCsv` (`lib/services/task-sheets.ts`) reintenta 3 intentos total con backoff exponencial + jitter SOLO ante red/timeout/abort y HTTP 429/5xx (timeout 30s por intento, log intento/duración/error con título+taskId); 4xx, parseo, validación y DB fallan directo al `last_sync_error`. Tests: `tests/task-sheets-fetch-retry.test.ts` (8).

---

## Copy: baches headers cortos (2026-09-14)

Headers baches a ≤2 líneas ("Tarea ≥10′ o espera ≥10′ · sin almuerzo/breaks", umbrales/ventanas en tooltip); conteo y badges intactos.

---

## Fix: etiquetas-motivo-corte-lunch-vs-break (2026-09-14) — motivos break eliminados en `Regla: break-flexible (2026-09-16)` (`PauseCutReason` = `"lunch"`; ver arriba)

**Qué resuelve**: reporte usuario (PM view, autoritativo): tarea corta 15:49→16:26 mostraba "10′ neto almuerzo excluido / 11′ neto almuerzo excluido" cuando el corte 16:00–16:15 es BREAK tarde, no almuerzo (almuerzo es 13→14). Causa: las etiquetas decían siempre "almuerzo excluido" / "corta en almuerzo" aunque el splitter ya excluía breaks — el motivo del corte no viajaba hasta la UI.

**Qué se implementó** (solo etiqueta, conteo intacto — ventanas 12:55–14:05 + 11:00–11:15/16:00–16:15 y matemática sin cambios):
1. **`lib/domain/baches.ts`** (fuente única de copy): `PauseCutReason` ("lunch"|"break-morning"|"break-afternoon") + `PAUSE_CUT_WINDOW_LABEL` + `pauseCutHeaderLabel` ("corta en almuerzo" / "corta en break 16:00–16:15" / "corta en pausa (almuerzo/break)" multi) + `pauseCutPieceLabel` ("neto, break … excluido") / `pauseCutGapLabel` ("pausa neta, …") + `pauseCutExclusionNoun` ("Excluye …") + `breakReasonOfStartSec`.
2. **`lib/domain/seguimiento.ts`**: `splitGapByWindows` devuelve `cuts` (ventanas excluidas con motivo, cronológico) y cada `SplitPiece` lleva `cuts` (todos los motivos del padre); `DayTimelineBreakWindow.reason?`, `NetGap`/`DayTimelineGap` ganan `cuts?` + piezas con `cuts`; `buildNetGaps`/`buildDayTimeline`/`buildUnifiedDayTimeline` los propagan (conteo intacto). Nuevos `getBreaksOverlapSeconds` + `getPauseCutReasons` (misma matemática del splitter) para el diálogo.
3. **`lib/services/baches-overview.ts` (`BacheItem`) + `lib/actions/pm-dashboard-core.ts` (`BacheWindow`)**: ganan `cuts?` + piezas con `cuts` (passthrough del canónico, totales intactos).
4. **UI (todas las superficies con subtramos)**: `baches-view.tsx` + `pm-dashboard/detail-dialogs.tsx` (header + subfilas por tramo con motivo) + `seguimiento/member-timeline.tsx` (tooltip por pieza + card con header y subfilas) + `seguimiento/member-dialog.tsx` (`TaskView` gana `breakExcludedSeconds`/`pauseCuts` + `gapAfterBreakExcludedSeconds`/`gapAfterPauseCuts`; header "almuerzo y breaks nunca cuentan"; fila "Excluye {motivo} (X no contados)"; gapAfter "pausa neta, {motivo} excluido").
5. **Tests**: `tests/baches-canonical.test.ts` suma bloque motivo (15:49→16:26 corta en BREAK: 2×11 min, lunch null/0, break 15, cuts ["break-afternoon"], header/pieza break sin "almuerzo", self net 22 + timeline + diálogo; 7f2e729c corta en lunch+break: cuts ["break-morning","lunch"], header genérico + pieza combinada con ambos y "excluidos").

### Reglas de negocio

- **Break ≠ almuerzo en etiquetas**: el motivo viene del splitter (lunch 12:55–14:05 vs break 11:00–11:15/16:00–16:15 exactos); la UI nunca dice "almuerzo" cuando el corte fue un break.
- **Solo etiqueta, nunca conteo**: `cuts` no suma ni resta (seconds/net/totales/justificaciones intactos); una sola ventana = etiqueta específica, varias = genérica "corta en pausa (almuerzo/break)" + pieza combinada en plural.
- **Ventanas SIN cambios** (12:55–14:05 + 11:00–11:15/16:00–16:15).

---

## Feature: rotacion-crossover-iniciativa (2026-09-14)

**Qué resuelve**: reporte usuario (autoritativo): el paso de tarea a tarea no se veía — si una persona estaba en una iniciativa Supabase, pasaba a otra y volvía, ni la UI ni los cálculos lo decían. Tampoco el crossover planilla↔Supabase.

**Qué se implementó** (solo etiqueta, conteo intacto — severidad rojo/ámbar y totales sin cambios):
1. **`lib/domain/seguimiento.ts`**: `NetGapInput` gana `source?` + `initiativeName?`; `NetGap`/`DayTimelineGap` ganan `transition` (`GapTransition`: fromKey/toKey + from/toInitiative + from/toSource + isRotation + crossSource) con atajos `fromInitiative/toInitiative/isRotation/crossSource` en el gap. `buildNetGaps` la puebla en cada gap inter con covered (historial de keys de trabajo del día: destino ya visto = rotación A→B→A; fuente distinta por `source` o namespace `sheets:*` = crossover). Helpers `gapSourceOfKey`/`gapSourceLabel`/`gapRotationLabel` ("Rotación: X → Y" + " · vuelve a X")/`gapCrossSourceLabel` ("Planilla → Supabase" o viceversa). `buildDayTimeline` (todo Supabase + nombres para el tooltip) y `buildUnifiedDayTimeline` (cross real, `coveringSource` "cross" intacto) la propagan. `coveredBySwitch`/cobertura y `counted`/`totalSeconds`/`netSeconds` intactos (la transición es informativa; solo la unificada excluye cubiertos por su regla vigente).
2. **`components/feature/seguimiento/member-timeline.tsx`**: tooltip del gap cubierto = rotación + cruce + horarios (`HH:MM → HH:MM · N min`); cards suman "X → Y" + badge "vuelve a X" + badge "Planilla → Supabase". Badges En tarea/Entre tareas + severidad intactos.
3. **`components/feature/seguimiento/member-dialog.tsx`**: `TaskView` gana `gapAfterFrom/To/IsRotation/CrossSource` + etiquetas listas (`gapAfterRotationLabel/gapAfterCrossLabel`, computadas en orden cronológico con TODAS antes del filtro ≥10); la línea del gapAfter las pinta como badges con title "Rotación de iniciativa a …".
4. **`lib/services/baches-overview.ts` (`BacheItem`) + `lib/actions/pm-dashboard-core.ts` (`BacheWindow`)**: ganan `fromInitiative/toInitiative/isRotation/crossSource` (passthrough del `transition` canónico, totales intactos); **`components/feature/baches/baches-view.tsx` + `components/feature/pm-dashboard/detail-dialogs.tsx`**: badge "Rotación: X → Y · vuelve a X" + "Planilla ↔ Supabase" cuando vienen definidos.
5. **Tests**: `tests/baches-canonical.test.ts` suma bloque rotación (A→B→A Supabase, cambio A→B, crossover planilla→Supabase→planilla en unificada con `coveringSource` cross, timeline con switches con retorno, diálogo gapAfter con vuelve; asserts de etiquetas + totales idénticos con/sin keys).

### Reglas de negocio

- **Solo etiqueta, nunca conteo**: la transición no suma ni resta (los cubiertos siguen la regla vigente: visual en simple, excluidos en unificada); la severidad no cambia.
- **Rotación = destino ya visto en el día** (cualquier anterior, no solo la inmediata); **crossover = cambio de fuente** (planilla `sheets:*` ↔ Supabase `supabase:<id>`, por `source` explícito o namespace).
- **Overview/PM por iniciativa**: `buildSupabaseBaches`/`getSupabaseBacheWindows` agrupan por (día, schema), así sus gaps intra-grupo nunca rotan — el passthrough queda cableado y la rotación vive en timeline/unificada + diálogo (mismo día, todas las iniciativas).

---

## Feature: origen-visible-en-tarea-vs-entre-tareas (2026-09-14)

**Qué resuelve**: reporte supervisor (autoritativo): en los baches Supabase no se distinguía si el bache era con tarea abierta (intra, self net>=10min) o espera hasta la próxima (inter, gap net>=10min).

**Qué se implementó** (solo etiqueta, conteo intacto — severidad rojo/ámbar sin cambios):
1. **`lib/domain/baches.ts`**: `BacheOrigin` ("en-tarea"|"entre-tareas") + `BACHE_ORIGIN_LABEL/TIP` + `bacheOriginOfKind(self=>en-tarea, gap=>entre-tareas)` (fuente única de copy/tooltips).
2. **`lib/services/baches-overview.ts` (`BacheItem.kind?`) + `lib/actions/pm-dashboard-core.ts` (`BacheWindow.kind?`)**: solo Supabase lo setea (viene de `buildNetGaps` kind); planilla queda undefined (su `buildGapDetails`/`computeBacheWindows` no taggea intra vs inter).
3. **`components/feature/seguimiento/member-dialog.tsx` (`TaskView.isIntraTask`)**: la fila ES self (siempre true, en-tarea); el gap posterior es siempre inter (entre-tareas). Timeline ya traía `DayTimelineGap.kind`.
4. **UI**: badge "En tarea" (title "En tarea: pausa dentro de una tarea abierta ≥10min (neto, sin almuerzo/breaks)") vs "Entre tareas" (title "Entre tareas: espera hasta la próxima ≥10min") en diálogo (fila + gapAfter), timeline cards/tooltips (barras self-piezas dicen "En tarea"), baches-view y PM dialogs (solo cuando kind definido). Las piezas heredan la etiqueta del padre.
5. **Tests**: `tests/baches-canonical.test.ts` suma bloque origen (631220f9 self=>en-tarea + gapAfter 21=>entre-tareas; corte con piezas conserva kind self; paridad supervisor/PM exponen kind).

### Reglas de negocio

- **Solo etiqueta, nunca color**: la severidad (rojo/ámbar) no cambia; la diferencia es el badge neutro + tooltip.
- **Supabase-only**: planilla no expone origen en estas vistas (su intra ≥15min se mergea sin tag en `buildGapDetails`); no se miente con default — sin kind no hay badge.
- **Piezas conservan etiqueta**: el self con cruce sigue siendo UNA entrada en-tarea; los cortes son solo pintado.

---

## Fix: cortes-ui-anti-sesgo-almuerzo (2026-09-14)

**Qué resuelve**: reporte usuario (autoritativo): la línea roja del timeline iba continua 10:43→14:01 y sesgaba como si consumiera el almuerzo. Causa: el self-bache viaja colapsado (from/to = bounds wall, seconds = net) y el render pintaba UNA barra wall continua por encima del gris de almuerzo/break. Mismo sesgo en listas que mostraban el rango wall continuo (supervisor/PM).

**Qué se implementó** (solo RENDER, conteo intacto — ventanas 12:55–14:05 + 11:00–11:15/16:00–16:15 y matemática sin cambios):
1. **`lib/domain/seguimiento.ts`**: `NetGap` + `DayTimelineGap` ganan `pieces?` (copia del split lunch/breaks, solo self con cruce; gap ya viaja partido). `pushSelf` la adjunta; `buildDayTimeline`/`buildUnifiedDayTimeline` la propagan en ISO. `counted`/`totalSeconds`/`netSeconds` intactos (una sola entrada).
2. **`components/feature/seguimiento/member-timeline.tsx`**: el self con cruce pinta UNA barra POR PIEZA neta (severidad por pieza vía `getDayTimelineSeverity`, tooltip "neto, almuerzo excluido", `gapKey` compartido para hover sync) + gris lunch/break en el medio; la card única suma nota "corta en almuerzo" + subfilas por tramo.
3. **`lib/services/baches-overview.ts` + `lib/actions/pm-dashboard-core.ts`**: `BacheItem`/`BacheWindow` ganan `pieces?` (solo self Supabase con cruce); `buildSupabaseBaches`/`getSupabaseBacheWindows` las pueblan sin tocar totales.
4. **`components/feature/baches/baches-view.tsx` + `components/feature/pm-dashboard/detail-dialogs.tsx`**: filas con `pieces` muestran badge "corta en almuerzo" + subfilas por tramo ("neto, almuerzo excluido").
5. **Tests**: `tests/baches-canonical.test.ts` suma bloque cortes (pieces sin cambiar counted; timeline 7f2e729c 2+ cortes + gris, ningún rojo cruza 12:55–14:05 ni breaks, severidad por pieza; cruce completo 3 cortes pre/post almuerzo).

### Reglas de negocio

- **Nunca una barra roja continua cruzando 12:55–14:05 ni breaks**: el rojo se parte en piezas netas con el gris en el medio; el tooltip de cada corte dice "neto, almuerzo excluido".
- **Una entrada contada, N barras pintadas**: el corte es solo visual (cards/filas únicas + "corta en almuerzo"); totales, conteos y justificaciones no cambian.

---

## Fix: almuerzo-prioritario-ui (2026-09-14)

**Qué resuelve**: caso 7f2e729c 10:43→14:01 (wall 198 min) se mostraba como "1 h 56 min (bache)" sin dejar claro que el almuerzo no cuenta. Regla usuaria (autoritaria): el almuerzo es prioritario — se avisa y NUNCA cuenta como bache.

**Qué se implementó**:
1. **`lib/domain/seguimiento.ts`**: nuevo `getLunchOverlapSeconds(startMs, endMs)` (misma fórmula que `splitGapByWindows`, guard medianoche ART, 0 en inválidos); `netTaskSeconds` documenta prioridad (lunch computado PRIMERO y restado ANTES del piso 600 s). Sin doble-conteo con breaks (ventanas disjuntas + walk por complemento). Constantes lunch 12:55–14:05 + breaks 11:00–11:15/16:00–16:15 SIN cambios.
2. **`components/feature/seguimiento/member-dialog.tsx`**: `TaskView` gana `lunchExcludedSeconds` + `gapAfterLunchExcludedSeconds` (vía helper); header suma "El almuerzo 12:55–14:05 nunca cuenta como bache"; fila self con lunch>0 muestra "Excluye almuerzo 12:55–14:05 (X no contados)"; gapAfter con lunch>0 suma "· pausa neta, almuerzo excluido". Filtro net>=10 intacto.
3. **`components/feature/seguimiento/member-timeline.tsx`**: tooltip lunch "Almuerzo (no cuenta como bache) · X" + `title`/`aria-label`/`role="img"` en el tramo gris. Colores intactos.
4. **Tests**: `tests/baches-canonical.test.ts` suma bloque 7f2e729c (wall 198 − lunch 66 − break 15 = net 117 self; helper 66 min ±60 s; invariante wall = net+lunch+break; diálogo expone lunchExcluded + gapAfter lunch 70 min).

### Reglas de negocio

- **Almuerzo prioritario**: se resta PRIMERO del wall (self y gaps) antes del umbral; lo totalmente dentro del almuerzo da net 0 (no es bache ni se lista).
- **UI lo dice**: el diálogo siempre aclara que el almuerzo nunca es bache + minutos exactos excluidos por fila; la timeline lo dice en tooltip/título/aria.
- **Ventanas SIN cambios** (12:55–14:05 + 11:00–11:15/16:00–16:15).

---

## Feature: tarea-y-espera (2026-09-14)

**Qué resuelve**: la regla anterior solo contaba la espera entre tareas (el intra era un caso borde para spans que cruzaban lunch/break). Regla del usuario (verbatim, autoritativa): si una tarea misma dura +10 min ya es bache, y si luego tarda +10 min en pasar a otra también. Ejemplo: Agustín 631220f9 36 min + espera 21 → 57 min de bache (36 self + 21 gap).

**Qué se implementó**:
1. **`lib/domain/seguimiento.ts`**: `buildNetGaps` emite DOS clases (`NetGap.kind`): `self` (cada tarea no-idle no-sheets con net >=600 vía `splitGapByWindows`, single entry colapsada from/to = bounds, seconds = net) + `gap` (inter waterfill + interiores idle/intra). `netTaskSeconds`/`isSelfBache` exportados; `selfThresholdSeconds` default 600 (no sigue al threshold 0 del render). El self subsume al intra (sin doble-vía self+piezas). `DayTimelineInterval` gana `isBache/isIdle/netSeconds`; `workSeconds` excluye ambos (el verde es solo trabajo real <10 min net). `aggregateMemberDeliveries` usa `buildNetGaps` counted (self+gap >=600).
2. **`components/feature/seguimiento/member-timeline.tsx`**: bloques verdes solo de `!isBache && !isIdle` (merge <2 min solo entre trabajo real); los self se ven como gaps ámbar/rojo por severidad del net (decisión documentada: bache no es verde).
3. **`components/feature/seguimiento/member-dialog.tsx`**: `toTaskViews` filtra por NET >=600 (cada fila ES bache), `durationSeconds` = net, `gapAfterSeconds` = solo inter (sin own); fila "X min (bache)" + "bache de Y hasta la siguiente" si Y>=10; header "Tareas-bache del día (≥10 min; tarea y espera cuentan)".
4. **Tests**: `baches-canonical` 25 (36+21, breaks excluidos en ambos, sin doble-conteo, b848fdd8 sigue idle 2-split, paridad supervisor/PM/diálogo); fixtures vecinas con tareas de 10 min ajustadas a cortas o a totales con self (breaks, overview, justified-net, timeline, range).

### Reglas de negocio

- **Tarea >=10 min net ES bache + espera >=10 min net ES bache** (breaks/lunch excluidos de ambos vía splitter; ventanas 12:55–14:05 + 11:00–11:15/16:00–16:15 SIN cambios).
- **Idle intacto**: b848fdd8 sigue lunch-split en 2 gaps (no self); sheets intacto (`sheets:*` no emite self, su intra lo owns `buildGapDetails`).
- **Neto = total − justificadas** (self se justifica por bounds de la tarea); raw preserva self (>=600) + tramos gaps (micros incluidos para el render).

### Pendientes conocidos

- El self-bache no se resta del wall de la tarea en el label inicio→fin (se muestra el wall con el net como "(bache)"); Sheets no cuenta self (solo Supabase/canónico).

---

## Fix: dialogo-10min-intra-inter (2026-09-14)

**Qué resuelve**: el click del diálogo listaba todas las tareas (sin piso) con copy confuso ("bache ≥10min" sobre la lista), y el canónico solo emitía interior intra para idle-spans ≥60 min full-lunch (una tarea larga anómala cruzando break/lunch fuera de ese caso no contaba su interior).

**Qué se implementó**:
1. **`components/feature/seguimiento/member-dialog.tsx`**: `toTaskViews` filtra `durationSeconds >= BACHE_MIN_SECONDS` (600) DESPUÉS de computar el gapAfter sobre TODAS (preservado canónico, no recomputado sobre el subset — el trabajo corto oculto no infla el gap); header "Tareas del día (≥10 min, ordenadas por duración; badge = bache canónico ≥10 min)".
2. **`lib/domain/seguimiento.ts`**: nuevo `shouldEmitIntraGap` (no-idle + duración ≥600 + aislado sin overlap + no-sheets + cruce lunch/break con piezas) usado por `buildNetGaps` y el diálogo; `isIdleSpan` (≥60 min full-lunch) intacto para la reclasificación trabajo-vs-idle.
3. **`tests/baches-canonical.test.ts`** (20: 13 previos + 7 nuevos): filtro ≥10 min con gapAfter canónico, intra 12 min cruzando break, inter intacto, Agustín b848fdd8 sigue idle, sin fantasma own-duration, solapados sin duplicar, intra en diálogo.

### Reglas de negocio

- **Click = solo ≥10 min**; el gapAfter visible es el canónico neto (own intra + inter waterfill, piezas ≥600), nunca la propia duración.
- **Intra Supabase a 10 min**: span largo anómalo (la típica dura 1-4 min) aislado que cruza lunch/break emite su interior split; sigue contando como trabajo (doble-conteo parcial consciente, igual que el intra Sheets aditivo) — solo los idle-spans se excluyen de `workSeconds`.
- **Planilla intacta**: ventanas `sheets:*` no emiten intra canónico (su intra lo owns `buildGapDetails`, 15 min); tareas cortas (<10 min) que pisan breaks/lunch siguen siendo trabajo normal.
- **Ventanas lunch/break sin cambios** (12:55–14:05 + 11:00–11:15/16:00–16:15).

### Pendientes conocidos

- El intra canónico Supabase es aditivo (trabajo + bache) por diseño anomalía-flag, igual que el intra Sheets; una futura reestimación podría restar el interior del trabajo.

---

## Feature: baches-unificados (2026-09-14)

**Qué resuelve**: Sheets + Supabase contaban distinto (5 vs 10 min, builders divergentes) y el tiling `[submitted_at−duration, submitted_at]` con gap 0 pintaba falso-verde (caso Agustín 2026-09-14 bloque b848fdd8 12:19:44→14:48:30 ART cubriendo el almuerzo). El diálogo tenía off-by-one (`gapAfter=nextStart−prevCursor`) + filtro 5 min.

**Qué se implementó**:
1. **`lib/domain/seguimiento.ts`** (fuente única): export `splitGapByWindows` (lunch 12:55–14:05 + breaks 11:00–11:15/16:00–16:15, guard medianoche) + `buildNetGaps(sorted, {thresholdSeconds=600, justifiedKeys, date})` → `{raw, counted, totalSeconds, netSeconds}` (threshold filtra totals/display, raw intacto; net = total − justificadas) + `isIdleSpan` fijo (≥60 min cubriendo lunch completo sin heartbeat interior). `buildDayTimeline`/`buildUnifiedDayTimeline` delegan (raw para render; unificada excluye `coveredBySwitch` de totales; trabajo excluye idle).
2. **`lib/domain/baches.ts`**: piso único `BACHE_MIN_SECONDS=600`, parámetro canónico `thresholdSeconds`.
3. **`lib/services/task-sheets.ts`**: `effectiveGapSeconds`/`gapBetweenRows` shims sobre el splitter canónico (busy como aditivo); `buildGapDetails` conserva lote + intra ≥15 min + dedupe.
4. **`lib/services/baches-overview.ts`**: Supabase delega a `buildNetGaps` (persona vía `preloadRpcMatches` compartido); planilla vía `buildGapDetails` canónico.
5. **`lib/actions/pm-dashboard-core.ts`**: `computeBacheWindows` (piso 10 min) + `getSupabaseBacheWindows` delegan a canónico; PM read-only (`canJustify=false` sin supervisor).
6. **`components/feature/seguimiento/member-dialog.tsx`**: `toTaskViews` delega a canónico (`splitGapByWindows` + `isIdleSpan` + piso 10 min, idle-interior + inter-gap waterfill); sin filtro 5 min.
7. **`tests/baches-canonical.test.ts`** (13): splitter, idle b848fdd8, threshold raw-preserve (6+12→12), justified net (50−20=30), intra sin doble-conteo, Sheets vs Supabase, timeline net == supervisor/PM/PM-diálogo.

### Reglas de negocio

- **Un bache = ≥10 min** (`thresholdSeconds` 600) en todas las vistas; el raw (<10 min) se preserva pero no ordena/totaliza.
- **Idle-span ≥60 min cubriendo 12:55–14:05 sin heartbeat no es trabajo**: su interior lunch-split es bache neto (green% baja como correctness fix, no como regresión).
- **Neto = total − justificadas** (clamp ≥0); solo `active` descuenta.
- **Covered-by-switch** (cambio de iniciativa) excluye de totales solo en unificada; en simple es flag visual.

### Pendientes conocidos

- Shims por vista se mantienen hasta migrar 14× `buildDayTimeline` callers + `scripts/backfill-gap-windows.ts`; luego borrar.
- Intra ≥15 min sigue aditivo (no se reestima contra idle más allá del dedupe por disjunción).

---

## Feature: breaks-oficiales (2026-09-14) — VIGENTE (revert 2026-09-23; la regla flexible 2026-09-16 queda como registro histórico)

**Qué resuelve**: la jornada tiene dos breaks oficiales además del almuerzo — **11:00–11:15** y **16:00–16:15 ART** — y hasta ahora ese tiempo se contaba como bache igual que cualquier hueco. Un break tomado dentro de la jornada inflaba el bache y la cuenta de inactividad.

**Qué se implementó**:
1. **`lib/domain/baches.ts`** (fuente ÚNICA): `BREAK_WINDOWS_SEC` (11:00–11:15 / 16:00–16:15) + `overlapWithBreaksSec()`. La importan sheets y el dominio de seguimiento; no se duplican los números.
2. **`lib/services/task-sheets.ts`**: `effectiveGapSeconds` resta el break además del almuerzo y las reuniones — cubre gaps entre tareas, intra-tarea (`buildGapDetails`), el sync/notificaciones y las stats persistidas.
3. **`lib/domain/seguimiento.ts`**: `sumGapsLunchAware` resta breaks; `splitGapByLunch` → `splitGapByWindows` (walk genérico de exclusiones, misma matemática que el almuerzo); `DayTimeline.breakWindows` en `buildDayTimeline` y `buildUnifiedDayTimeline`.
4. **`components/feature/seguimiento/member-timeline.tsx`**: `kind: "break"` con el MISMO gris del almuerzo (`BREAK_BAR = LUNCH_BAR`) y hover **"Break"**; sin cards (es tramo visual).
5. **`tests/baches-breaks.test.ts`** (13 casos): bordes, sin gracia, break de tarde, gap entero dentro del break, almuerzo intacto, sheets y Supabase.

### Reglas de negocio

- **Breaks = almuerzo, con una diferencia**: se restan del bache con la misma semántica, pero **SIN período de gracia** (el almuerzo tiene 12:55–14:05; los breaks son el tramo exacto).
- **Regla GLOBAL**: aplica a sheets y Supabase, a baches inter e intra-tarea, y a todas las vistas/cálculos (seguimiento, `/members/baches`, dashboard PM, weekly review, sync/notificaciones).
- **El tramo gris es solo el pedazo de break que cae dentro de un hueco**: si la persona trabajó en ese horario no se pinta nada.
- **Un bache entero dentro del break deja de ser bache** (0 min efectivos: no se cuenta ni se lista).
- **Ejemplo canónico**: break tomado 10:50–11:30 → 10 min de bache (10:50–11:00) + 15 min de bache (11:15–11:30) = **25 min**, con el tramo 11:00–11:15 en gris.

### Pendientes conocidos

- Las stats ya persistidas del dashboard PM (sheets) toman la regla a partir del **próximo sync** — mismo comportamiento histórico que tuvo el almuerzo. Recomputar el histórico requiere re-correr sync/backfill.

---

## Fix: baches-justificados-neto (2026-09-14)

**Qué resuelve**: un bache recién justificado seguía contando como pendiente en `/members/baches`, `/pm/seguimiento/baches`, el dashboard PM (totales/sort/KPI crudos aunque el split ya existía) y `weekly-review/mis-tareas` — `aggregateBachesOverview` recomputaba gaps crudos sin consultar `gap_justifications`.

**Qué se implementó**:
1. **`lib/services/baches-overview.ts`**: `BacheItem` gana `justified` + `justificationMotive`; tarea/persona/célula ganan `justifiedSeconds`/`justifiedCount` + `netSeconds`/`netCount` (raw intacto). `BachesOverviewInput.justifications?` + `loadBachesOverview` carga `getActiveForRange(desde, hasta)` UNA vez; `aggregateBachesOverview` construye `buildActiveJustificationIndex` una vez y marca cada ventana con `gapJustificationKey` (planilla por `memberId` crudo con fallback `member:<id>`; Supabase por `personId` con `supabase:<schema>`; extremos por `normalizeGapHM`). Rankings y subtotales ordenan por neto.
2. **`components/feature/baches/baches-view.tsx`**: header, secciones, persona, tarea y día muestran el neto pendiente; cada bache justificado sigue visible con badge "Justificado" + tooltip del motivo (mismo azul `blue-600/blue-500-10` del split PM).
3. **`lib/services/pm-dashboard.ts`**: el split subió antes del loop M6; leaders e insights ordenan y totalizan por `unjustifiedMinutes`, `topBaches` ordena por neto y `kpis.bachesMinutos` resta lo justificado por jornada con tope (en segundos: sin justificaciones el redondeo no cambia). `redZone.gaps` y `baches` por día siguen crudos (feed de alertas, no ranking).
4. **`lib/services/weekly-review.ts`** (solo `loadBachesByPerson` + import): carga activas del rango y publica `netSeconds`/`netCount` — mismo helper, mismos números que las vistas.
5. **Tests `tests/baches-justified-net.test.ts`** (8): active descuenta pero el registro sigue marcado (sheets + Supabase), voided no descuenta, coherencia supervisor/PM ante el mismo rango, dashboard (KPI/insight/sort netos, raw intacto) y weekly-review neto.

### Reglas de negocio

- **Solo `active` descuenta**; `voided` sigue como bache normal (nunca llega al índice).
- **Descontar ≠ borrar**: lo justificado resta tiempo y conteo pendientes pero la fila/motivo quedan visibles en todas las vistas y roles.
- **Permisos intactos**: solo el supervisor crea/anula (dueño de célula + autor); la PM es read-only. **(SUPERADO 2026-10-28: el gate de célula se eliminó; anular sigue siendo solo del autor — ver entrada superior.)**
- **Crudos intactos para display**: `totalSeconds`/`bacheCount`/`minutes` no cambian; el neto (`netSeconds`/`netCount`/`unjustifiedMinutes`) es lo que ordena y totaliza.

### Pendientes conocidos

- El neto del overview es por VENTANA exacta (fecha|desde|hasta); el del dashboard PM sigue por AGREGADO (task, member|person[, fecha]) con tope — mismo tradeoff documentado de costo (~100 queries por render si se recomputara por fila).
- `bacheDays`/`longBacheDays` del dashboard siguen contando jornadas (sin atribución por ventana en el path por agregado).

---

## Feature: guardias-board-autoritativo-fase1 (2026-09-11)

**Qué resuelve**: el sync del tablero de `/guardias` dejó de ser P2P por ops cliente-a-cliente (LWW por celda con índices calculados localmente), que en concurrencia producía celdas pisadas, la misma persona en dos celdas y clientes desincronizados sin recuperación. Ahora el servidor es la única autoridad y el cliente converge por polling de revisión. Fase 1: solo el core (estado + reglas + revisión + lectura); el filtro por célula y el resto de la UX quedan para Fase 2.

**Qué se implementó**:
1. **Migración 067** (`weekend_board_state(id TEXT PK, payload TEXT, revision INTEGER, updated_at TEXT)`): una fila por tablero. `payload` = `{rows: Array<{sab,dom}>, onDuty: string[]}` (claves `p:personId` / `fecha|clave`). Aditiva: no toca `weekend_drafts` / `weekend_assignments`.
2. **Core puro** (`lib/actions/guardias-board-core.ts`): `applyGuardiasOp(payload, op, isSupervisor)` con `place`/`remove`/`toggle-onduty`; move si la persona ya está en el día, primer-que-llega-gana en celda ocupada, clamp de índice, dedupe por día y `packRows` (partición estable: usuarios arriba, supervisores abajo). `parseBoardOp` estricto con errores en español.
3. **Repo CAS** (`lib/db/repos/weekend-board.ts`): `getBoardState` (crea con seed del cliente o vacío 20 filas) y `applyBoardMutation(mutator)` con `UPDATE ... WHERE revision = ?` y retry hasta 8; sin `transaction()` (conexión huérfana libsql), statements autocommit + retry BUSY.
4. **Actions** (`lib/actions/guardias-board.ts` + `guardias-auth.ts`): `getGuardiasBoardStateAction(seed?)`, `getGuardiasBoardRevisionAction()` (chequeo barato) y `applyGuardiasBoardOpAction(op)`; guard supervisor/PM compartido con `guardias.ts`.
5. **Cliente** (`guardias-board.tsx` + `use-guardias-realtime.ts`): el hook realtime quedó SOLO cursor + presencia (se eliminaron `client-op`, `client-op-batch`, `client-saved`, `client-dragging` y todo el ghost/espejo remoto). Cada mutación aplica optimista con el MISMO core y llama al action; el resultado autoritativo reemplaza el estado. Polling de revisión ~2s (visible + /guardias) que adopta el payload cuando cambia la revisión. Guardar/borrador/export/día-guard/lista RRHH intactos.
6. **Tests**: core (FWW, move, remove, toggle, unicidad, zona de supervisores, clamp, parser en español) y repo (creación idempotente, revisión monótona, CAS concurrente).

### Reglas de negocio

- **Servidor autoritativo**: el cliente nunca pisa el estado por su cuenta; toda mutación pasa por el action con CAS por `revision`. Revisión monótona.
- **Primer-que-llega-gana**: `place` sobre una celda ocupada por otra persona NO se aplica (`changed:false`) y no consume revisión.
- **MOVE sin duplicados**: `place` de alguien ya presente en el día primero libera su celda; `normalizeBoardPayload` dedupe la misma persona por día.
- **Zona de supervisores**: `packRows` garantiza que ningún no-supervisor quede debajo de la primera fila con supervisor; la clasificación llega por parámetro (`isSupervisor`), nunca desde el core.
- **Socket = solo cursor/presencia**: sin envs de Soketi el tablero sigue sincronizado por polling (modo básico, sin cursor).
- **Day-guard y Guardar intactos**: las asignaciones reales siguen escribiéndose solo con Guardar; el formato de `weekend_drafts`/`weekend_assignments` no cambia.

### Pendientes conocidos

- **Tablero global sin clave de finde**: `weekend_board_state` es una fila única (`id='guardias'`); no rota al cambiar de finde. Fase 2 puede usar `id = weekendKey` o un reset explícito.
- **Swap multi-op no atómico**: el reorden entre celdas ocupadas se manda como secuencia (`remove` + `place` + `place`); cada op tiene CAS propio. Fase 2 puede definir una op `swap` atómica.
- **Day-guard solo en cliente**: el server no rechaza un `place` en un día no habilitado por la encuesta (el cliente sí valida antes de emitir).

---

## Feature: guardias-ciclo-vida-semanal (2026-09-11)

**Qué resuelve**: el tablero de `/guardias` era una fila única (`weekend_board_state`, migración 067) que nunca rotaba: el armado del finde viejo seguía visible al finde siguiente y los candidatos manuales se acumulaban. Ahora el tablero tiene scope por finde y, cuando el finde terminó, la vista queda vacía (sin armado ni candidatos) hasta la encuesta próxima.

**Qué se implementó**:
1. **Migración 068** (`weekend_board_state.weekend_key` / `cleaned_weekend_key`, TEXT nullable): `weekend_key` = `sábado|domingo` (ISO) del finde vigente; `cleaned_weekend_key` = último finde ya limpiado (guard de idempotencia). Aditiva; no toca `weekend_assignments` ni `weekend_drafts`.
2. **Core puro** (`lib/actions/guardias-board-core.ts`): `weekendKeyOf`, `isValidWeekendKey` y `isWeekendOver(hoy, domingo)` (true solo si hoy > domingo; fechas inválidas → false).
3. **Repo** (`lib/db/repos/weekend-board.ts`): `ensureWeekendLifecycle({weekendKey, weekendOver})` con CAS + retry. Reset de payload por cambio de finde; adopción de una fila sin `weekend_key` (pre-068) SIN resetear para no perder el armado en curso; limpieza del finde terminado una sola vez. `getBoardLifecycle` expone los metadatos para tests. `lib/db/repos/weekend.ts`: `deleteAllManualCandidates()`.
4. **Página** (`app/guardias/page.tsx`): `weekendOver = isWeekendOver(todayISO(), sundayDate)`; `ensureWeekendLifecycle` corre en el primer read, ANTES de leer candidatos manuales; con el finde terminado se pasan candidatos/armado/borrador vacíos al board.
5. **Board** (`guardias-board.tsx`): prop `weekendOver`; muestra "El fin de semana terminó. Esperando los candidatos del próximo finde.", oculta toolbar/armado/pool y el bloque de candidatos manuales, pero mantiene accesible la configuración del canal general.
6. **Tests**: helpers de finde (core), adopción/reset por cambio de finde, borrado idempotente de manuales, `weekendOver` no toca `weekend_assignments`.

### Reglas de negocio

- **El finde termina el lunes**: desde `todayISO() > sundayDate` el tablero queda vacío y se borran TODOS los candidatos manuales (nunca las asignaciones reales).
- **Limpieza UNA vez por finde**: se corre en el primer read de la página (no en un job del worker VPS) y se apoya en `cleaned_weekend_key`; correrla N veces es seguro e idempotente.
- **Scope por finde**: un payload con `weekend_key` distinto al efectivo se resetea (mismas `LINEUP_SLOTS` filas nulas); un `weekend_key` NULL se adopta sin resetear.
- **`weekend_assignments` intocable**: es la fuente de "quién trabajó el finde pasado" para los colores de sugerencia.

### Pendientes conocidos

- El ciclo de vida corre en el read de la página: un tablero abierto de forma continua cruzando el fin de semana se actualiza al refrescar (comportamiento esperado, igual que la regla de fecha de la vista).
- `getGuardiasBoardStateAction` no recibe el `weekend_key`: la página es quien garantiza el scope antes de renderizar el board.

---

## Feature: justificacion-baches-anuladas-dialogo (2026-09-10)

**Qué resuelve**: al anular una justificación, el motivo desaparecía del `BachePersonDialog` donde se anuló (solo quedaba en `/pm/actividad`). Ahora cada ventana muestra debajo su trazo de anuladas.

**Qué se implementó**:
1. **Repo `lib/db/repos/gap-justifications.ts`**: `listVoidedForTaskMember` / `listVoidedForTaskPerson` (mismo alcance task/member-o-person + rango que las activas, `status='voided'`, UNA query con nombre del autor, sin N+1). Solo lectura.
2. **Core `lib/actions/pm-dashboard-core.ts`**: cada ventana trae `voidedJustifications: [{id, motive, link, authorName, createdAt, voidedAt}]` (misma clave `gapJustificationKey` + `normalizeGapHM` reusado; puede haber varias por ciclos justificar→anular→justificar). Match de activas, `canJustify`/`canVoid`, totales y cálculos intactos.
3. **UI `detail-dialogs.tsx`** (mismo componente supervisor/PM): trazo muted compacto por anulada (motivo, badge "Anulada" outline, autor, fecha de anulación, link "Ver link justificado" si hay; sin botones). Re-justificar sigue siendo el botón Justificar de la ventana.
4. **Tests**: carga de ventanas con anuladas, activa + anuladas viejas sin mezclarse, keys ISO vs HH:MM.

### Reglas de negocio

- **Trazo informativo, ambos roles**: la anulada se ve donde se anuló; no habilita acciones ni cambia permisos.
- **Motivo/link INMUTABLES y totales intactos**: igual que antes, re-justificar es fila NUEVA.

### Pendientes conocidos

- (ninguno bloqueante)

---

## Feature: pm-actividad-tabs-justificaciones (2026-09-10)

**Qué resuelve**: `/pm/actividad` mezclaba asignaciones y justificaciones en una sola página con doble carga, y el filtro solo ofrecía día custom. Ahora hay dos pestañas por URL con carga condicional y rangos rápidos, y el tab de justificaciones muestra todo de un vistazo.

**Qué se implementó**:
1. **Página server-first** (`app/pm/actividad/page.tsx`): `?tab=` validado (`justificaciones`, otro valor → `asignaciones`); cada tab carga SOLO sus datos (`getSupervisorActivity` o `listHistoryGrouped`, condicional). Los links de tab preservan `desde`/`hasta`.
2. **Vista cliente** (`components/feature/supervisor-activity/activity-view.tsx`): tabs como Links con `aria-current` (sin precargar ambos datasets), presets Hoy (today→today), Última semana (today−6→today) y Último mes (today−29→today) con `todayISO`/`addDays` de `lib/domain/date` (cálculo ART-safe) más el formulario custom con `tab` oculto. El tab de asignaciones conserva su marcado y comportamiento.
3. **UI justificaciones** (`justifications-history.tsx`, mismas props): tira de resumen (activas, minutos activos, supervisores, usuarios, `tabular-nums`), header por supervisor con avatar de iniciales + badge de célula + pill de activas/minutos (+N anuladas en muted), fila compacta por usuario (pill azul de activas, minutos, última fecha) expandible con `<details>` (mismo patrón que tareas archivadas) y registros con la info actual (tarea, fecha, ventana, minutos, motivo, "Ver link", autor, fechas, badge Anulada). Tokens existentes, dark mode OK.

### Reglas de negocio

- **Activa = `status !== 'voided'`**; los minutos suman solo activas; los ordenamientos del server se preservan (sin re-ordenar en UI).
- **Repo y shape intactos**: `listHistoryGrouped` no se tocó, solo presentación.

### Pendientes conocidos

- El preset activo se compara contra el today del render (borde de medianoche ART si la página queda abierta al cambiar el día; recargar lo resuelve).

---

## Feature: justificacion-baches-pintado-timeline (2026-09-10)

**Qué resuelve**: un gap justificado se veía azul en el modal `BachePersonDialog` pero seguía rojo/ámbar en la timeline de `task-sheet-detail` (barra + cards solo miraban `GAP_SEVERITY`). Ahora barra y cards matchean justificaciones activas y pintan azul.

**Qué se implementó**:
1. **Dominio `lib/domain/gap-justification-keys.ts`** (client-safe, sin BD): `normalizeGapHM` ("YYYY-MM-DD HH:MM[:SS]" con espacio o T → "HH:MM"; "HH:MM" tal cual), `justifiedGapViewKey(fecha, desde, hasta)`, `buildJustifiedGapKeys` e `isGapJustified`. El server y el cliente comparten LA MISMA normalización — sin esto el match ISO vs HH:MM es un bug silencioso.
2. **Core + action** (`listActiveGapJustificationsCore` en `gap-justifications-core.ts`, wrapper `listActiveGapJustificationsAction` en `gap-justifications.ts`): lectura liviana de activas de UN (task, member) en el rango, solo (fecha, desde, hasta) normalizados. Gate = sesión válida (mismo nivel que `getTaskWindowsAction`; display de datos que el viewer ya ve en el diálogo, nada nuevo expuesto).
3. **UI `task-sheet-detail.tsx`**: al expandir un miembro se traen las activas UNA vez por (miembro, días) en el mismo ciclo on-demand que `windowsByDay` (Set de keys memoizado por miembro); al cerrar el modal se refresca solo ese día (sin refetch de ventanas). Segmento de barra matcheado → azul (+ "· Justificado" en el tooltip); card matcheada → borde/fondo azul + insignia "Justificado" (botón Justificar y su gate por célula intactos; la key de highlight barra↔card `from|to` no se tocó). Leyenda con entrada azul "Justificado".
4. **Tests `tests/gap-justification-paint.test.ts`**: normalización (ISO vs HH:MM), misma key card↔justificación, match/no-match, core con BD (anulada y otro miembro no pintan; sin sesión/parámetros inválidos rechazados).

### Reglas de negocio

- **Solo capa visual + una lectura**: totales, stats, intensidades y cálculos intactos.
- **Solo activas pintan**: anuladas no figuran (igual que en el diálogo).
- **PM lee, no justifica**: la action de lectura admite cualquier sesión válida; crear/anular sigue exigiendo supervisor dueño + autor.

### Pendientes conocidos

- La vista es sheets-only (task, member): Supabase (anclaje por persona) no pasa por esta timeline.
- Si la planilla cambia tras justificar, la key fecha|desde|hasta puede dejar de matchear y el gap vuelve a severidad (mismo tradeoff documentado del split por agregado).

---

## Feature: justificacion-baches-supabase (2026-09-10)

**Qué resuelve**: los baches de iniciativas Supabase no se podían justificar: la fila viajaba con `memberId: ""`, el diálogo pedía ventanas de planilla y el schema exigía `member_id NOT NULL`. Ahora la fila es clickeable, el modal muestra ventanas reales desde deliveries y el botón Justificar crea/anula por persona.

**Qué se implementó**:
1. **Migración `066_gap_justifications_person.sql`**: `gap_justifications.person_id TEXT NULL` + índice (task_id, person_id, gap_date). No toca la 065. Row type en `lib/db/schema.ts`.
2. **Repo `lib/db/repos/gap-justifications.ts`**: anclaje dual — sheets por (task, member) con person_id NULL, Supabase por (task, person) con member_id "" (`isSupabaseTaskId`, `gapJustificationKey(..., personId?)`, `listActiveForTaskPerson`). `getActiveForRange` trae ambas variantes; `listHistoryGrouped` hace JOIN a `initiatives` para el título Supabase y agrupa super → persona (personName/personId + primera célula del roster).
3. **Service `lib/services/pm-dashboard.ts`**: `TopBacheRow` y `GapMemberLeader` ganan `personId?: string`; las filas Supabase lo propagan (general top-10 y top-personas) y el split `justifiedMinutes`/`unjustifiedMinutes` resta activas por persona con el mismo tope al total crudo que sheets (`bacheTone()` sin cambios).
4. **Core + actions**: `getBacheWindowsCore(taskId, memberId, desde, hasta, viewer, personId?)` — si `taskId` empieza con `supabase:`, computa ventanas desde `listDeliveriesByRangeAndSchema` + `preloadRpcMatches` + `buildDayTimeline` con el mismo filtro `>= BACHE_MIN_SECONDS` del servicio (threshold 10 min) y adjunta justificaciones por persona con `canJustify`/`canVoid`. Wrapper `getBacheWindowsAction(..., personId?)` y `BachePersonDialog({personId})` lo propagan; `clickable()` exige memberId O personId.
5. **Permiso (`lib/actions/gap-justifications-core.ts`)**: `isSupervisorOwnerOfPerson` (≥1 member row con ese person_id en una célula del supervisor, vía `listSupervisorsByCelula`; fallback al owner sin célula). Crear/anular Supabase solo ese supervisor; PM siempre read-only; void además solo autor + status active; motivo/link inmutables. **(SUPERADO 2026-10-28: cualquier supervisor justifica cualquier célula — ver entrada superior.)**
6. **UI**: claves de lista con personId (sin colisiones por member ""), historial con key por persona.
7. **Tests `tests/gap-justifications-supabase.test.ts`**: repo por persona, permiso (otra célula y PM rechazados), core con ventana 07:00→07:18 justificada y split del dashboard.

### Reglas de negocio

- **Crear/anular Supabase SOLO el supervisor con ≥1 member row linkeado a ese personId en su célula** (PM read-only, rechazada en el server, no solo en UI).
- **Void solo el autor** (`author_user_id === currentUserId`) y solo si está activa; re-justificar es fila NUEVA.
- **Totales crudos intactos**: lo justificado solo resta para el split/tono; `minutes` y KPIs no cambian.
- **Anclaje**: sheets `task|member|fecha|desde|hasta`, Supabase `task|person|fecha|desde|hasta`; fechas inválidas/inputs malos → error en español, nunca throw crudo al cliente.

### Pendientes conocidos

- El split del dashboard sigue por agregado (task, person[, fecha]), no por ventana recomputada — mismo tradeoff documentado que sheets.
- `longBacheDays` Supabase cuenta por agregado de persona (puede sobrestimar si hay varios días, igual que antes).

---

## Feature: justificacion-baches (2026-09-10)

**Qué resuelve**: los supervisores veían baches (tiempo inactivo) de sus usuarios sin poder explicarlos, y la PM tenía que preguntar uno por uno. Ahora el supervisor deja una justificación (motivo libre + link opcional) sobre un bache concreto; el bache justificado se pinta AZUL en vez de rojo, la PM ve el motivo y abre el link, y el historial queda agrupado super → usuario.

**Qué se implementó**:
1. **Migración `065_gap_justifications.sql`**: tabla `gap_justifications` (id, task_id, member_id, gap_date, window_from/window_to "HH:MM", minutes, motive NOT NULL, link NULL, author_user_id, status 'active'|'voided', created_at, voided_at NULL) + índice (task_id, member_id, gap_date). Row type en `lib/db/schema.ts`.
2. **Repo `lib/db/repos/gap-justifications.ts`** (patrón login-logs): `createJustification` (valida motivo no vacío, link solo http(s)), `voidJustificationById` (idempotente; solo el autor), `getActiveForRange` (join del dashboard, UNA query), `listActiveForTaskMember` (diálogo, con nombre del autor) y `listHistoryGrouped` (super → usuario con tasks/members/users en UNA query, incluye anuladas). Clave de anclaje `task|member|fecha|desde|hasta`.
3. **Core + actions** (`lib/actions/gap-justifications-core.ts` testeable + wrappers `gap-justifications.ts`): `createGapJustificationCore` / `voidGapJustificationCore` con permiso autoritativo (supervisor dueño de la célula vía `listSupervisorsByCelula`; PM rechazada sin efecto en BD). **(SUPERADO 2026-10-28: el gate de célula se eliminó — ver entrada superior.)** `getBacheWindowsCore` ahora acepta viewer y cada ventana trae `justification` + `canJustify`/`canVoid` (el wrapper `pm-dashboard.ts` resuelve la sesión).
4. **Service `lib/services/pm-dashboard.ts`**: `TopBacheRow` y `GapMemberLeader` con split `justifiedMinutes`/`unjustifiedMinutes` (UNA query extra de activas, match en memoria por (task, member[, fecha]) con tope en el total crudo). Tono en `bacheTone()` (`lib/domain/baches.ts`, compartido con la UI).
5. **UI**: ranking general y top-personas muestran ambos números inline (rojo sin justificar + azul justificado, chip "Justificado" si todo); `BachePersonDialog` ancla justificadas arriba (motivo + "Ver link justificado" en pestaña nueva + autor/fecha + Anular del autor) y formulario motivo/link en las sin justificar (PM: solo lectura). Nueva sección "Justificaciones" en `/pm/actividad` (mismos filtros desde/hasta). Botón "Justificar" por bache en `task-sheet-detail` (solo supervisor, solo su célula; PM readOnly sin botón).
6. **Azul**: `PM_SEMANTIC.justified` (`#3b82f6`) + clases `text-blue-600 dark:text-blue-400` / `bg-blue-500/10` (mismo patrón que amber/destructive; dark mode OK).

### Reglas de negocio

- **Crear/anular SOLO el supervisor dueño de la célula del member** (PM read-only en V1, rechazada en el server, no solo en UI).
- **Void solo el autor** (`author_user_id === currentUserId`) y solo si está activa; el bache vuelve a rojo/amarillo pero el registro queda.
- **Motivo/link INMUTABLES**: no hay UPDATE — re-justificar tras anular es una fila NUEVA.
- **Totales crudos intactos**: lo justificado solo se RESTA para el split/tono; `minutes` y KPIs no cambian.
- **Anuladas**: no se muestran en el diálogo (solo en el historial, marcadas "Anulada").

### Pendientes conocidos

- El split del dashboard matchea por agregado (task, member[, fecha]), no por ventana recomputada: si la planilla cambia tras justificar, los minutos igual restan (con tope). Recomputar por fila costaría ~100 queries por render.
- Supabase ya admite justificación (ver `justificacion-baches-supabase` arriba).
- El botón "Justificar" del supervisor abre el diálogo del día (desde=hasta=día del bache), no la ventana exacta aislada.

---

## Feature: pm-dashboard-backing (2026-08-25)

**Qué resuelve**: cada métrica del bento /pm ahora tiene respaldo (backing data) con un modal: baches por persona e iniciativa con ventanas de→hasta reales, y accesos del día de una persona desde logins tardíos y primeros accesos.

**Qué se implementó**:
1. **`lib/actions/pm-dashboard.ts`** (server action on-demand): `getBacheWindowsAction(taskId, memberId, desde, hasta)` reconstruye las ventanas de bache desde `task_sheet_rows` con el MISMO criterio del sync (gap entre inicio y siguiente ≥ umbral, parseo naive UTC que cancela offsets). Carga solo al abrir el modal — nunca en el render del dashboard.
2. **`components/feature/pm-dashboard/detail-dialogs.tsx`**: `BachePersonDialog` (ventanas fecha/de→hasta/minutos, badge "Bache largo") y `AccessDayDialog` (todos los accesos de una persona un día, client-side desde `accessLogs`).
3. **Donut clickeable**: `mono-rounded-donut.tsx` acepta `onSegmentClick` (passthrough por `PmChart`); las filas del top-5 de baches, de logins tardíos y de primeros accesos también abren su respaldo.
4. **`gapInsights` en el service**: desglose por iniciativa → persona (minutos, jornadas con bache, jornadas con bache largo) derivado de la misma pasada sobre `gapStats`; nombres resueltos con el roster global.

### Reglas de negocio
- **Bache mínimo = 10 min** (PISO GLOBAL, `lib/domain/baches.ts`): un bache es una desconexión de AL MENOS 10 min entre tareas consecutivas — los gaps de 2-3 min son el ritmo normal de trabajo. Aplica en el sync (cálculo de `total_gap_seconds`) y en la reconstrucción de ventanas; el umbral por tarea (`gapThresholdSeconds`) solo aplica si es MAYOR a 10 min. El umbral FIJO de notificaciones (10 min in-app / 20 min Slack desde 2026-09-30; 15 antes) es otra regla y no cambia el piso de lectura.
- **Bache largo = jornada con ≥ 30 min acumulados** (`LONG_BACHE_MINUTES`, mismo archivo de dominio).
- **Arquitectura cliente**: los componentes client SOLO importan tipos del service — cualquier import de valor arrastra `@/lib/db/query` → `node:fs` → panic de Turbopack en build. Las constantes compartidas viven en `lib/domain/`.

---

## Feature: pm-ui-revamp (2026-08-25)

**Qué resuelve**: el bento /pm funcionaba pero su capa visual era plana (recharts con colores hardcodeados, logs con un contador de "re-ingresos" descartado por el usuario y cero analítica de accesos). Ahora /pm es una capa visual estilo Apple: mono-charts Amicro animados, entrada escalonada del bento, navbar PM con indicador activo que se desliza, lista plana de TODOS los accesos y 3 analíticas nuevas de "cómo vienen los usuarios".

**Qué se implementó**:
1. **Service extendido al mínimo** (`lib/services/pm-dashboard.ts`): +`accessByHour` (SIEMPRE 24 buckets {hour,count} ART 0..23) y +`accessByGeo` ({location,count} desc por conteo, empate alfabético; sin ubicación no figura), derivados de las MISMAS `accessRows` matched=1 que alimentan `accessLogs` (una sola pasada en JS; respetan el filtro de célula). `queryAccessRows` LIMIT 200→2000 (constante `ACCESS_ROWS_LIMIT`) para no subcontar períodos largos. `ChartSpec` salió del service → vive en el adaptador de charts (el server ya no acopla a recharts). M1/M2/M6/KPIs intactos.
2. **Mono-charts vendored** (`components/ui/mono-rounded-{line,bar,area,donut,stacked-bar,kpi}.tsx`): fuentes oficiales de Amicro reescritas como núcleo de chart — sin chrome del sitio demo, sin dependencias upstream inexistentes (`DitherChartTooltipContent`, `useIsMobile`) y con colores vía tokens CSS (theme-agnostic). Cada uno acepta `data` tipado + `colors?[]`; area/stacked usan series declarativas `{key,label}`. Tooltip compartido: `mono-chart-tooltip.tsx`. El CLI `npx @subhanhq/amicro add` está roto arriba (paquete publicado sin bin) — se vendorizó desde el repo.
3. **Wrapper declarativo** (`components/feature/pm-dashboard/mono-charts.tsx`): `PmChart({spec})` union por `kind: line | bar | donut` + constantes semánticas `PM_SEMANTIC = { onTime: "#22c55e", late: "#ef4444" }` — los ÚNICOS colores no monocromos del dashboard.
4. **Bloques** (`blocks.tsx`): ingresos por día vía stacked-bar semántico + ranking de tardes por célula (bar); `LogsBlock` aplana `AccessLogGroup[]` en UI a lista plana cronológica de TODOS los entries (persona/hora/IP/ubicación, más recientes primero) SIN badge ni contador de re-ingreso; nuevos `AccessHourBlock` (bar), `AccessGeoBlock` (donut) y `PuntualidadTrendBlock` (línea verde sobre % a horario diario de `ingresos.daily`). `chart-kit.tsx` ELIMINADO (`recharts` queda como dep: lo usan chart.tsx, rating-evolution, sparkline y el ranking de `/analytics` en `components/feature/analytics/times-ranking.tsx`).
5. **KPIs** (`kpi-row.tsx`): tarjetas stat+sparkline vía `mono-rounded-kpi`; sparklines derivadas de `ingresos.daily` (puntualidad) y `tasksDaily` (asignadas/sin abrir). Monocromo salvo semánticos (puntualidad verde, baches rojos).
6. **Bento animado** (`view.tsx`): contenedor motion con entrada escalonada (`staggerChildren` 0.06s, ease out-expo); fila nueva histograma horario ancho + donut geo.
7. **Navbar PM** (`app-nav.tsx`): raíl PM propio estilo Apple — tipografía refinada (tracking-tight), pill activo que se desliza entre ítems con `layoutId` de motion (spring) y micro-interacción al presionar; el foco de teclado aplica la MISMA respuesta visual que hover. Los demás roles mantienen el raíl clásico.

### Reglas de negocio
- **Analítica de accesos ≠ M1**: la distribución horaria cuenta TODOS los accesos matched=1 (los re-ingresos SÍ suman); M1/puntualidad siguen contando solo el PRIMER ingreso de la jornada ART. Los buckets respetan el filtro de célula.
- **Lista plana**: el service sigue exponiendo `AccessLogGroup[]` (no rompe tests ni drilldowns); el aplanado a entries es responsabilidad exclusiva de la UI.
- **Colores**: monocromo por defecto (tokens del tema); color solo si es semántico del dominio puntualidad (verde a-horario / rojo tarde).

### Pendientes conocidos
- El CLI npm de Amicro sigue sin `bin`: nuevos componentes mono-* se vendorizan a mano desde el repo oficial.

---

## Feature: pm-dashboard-rework (2026-08-25)

**Qué resuelve**: el PM entraba célula por célula y tab por tab para ver ingresos, accesos y baches. Ahora /pm es UNA vista macro tipo bento con toda la información operativa de todas las células, priorizando lo que está mal (zona roja M1/M2/M6). El drilldown /pm/[userId] queda intacto.

**Qué se implementó**:
1. **Dominio puro M2** (`lib/domain/location.ts`): `LOCATION_HISTORY_WINDOW=8`, `LOCATION_PREVIOUS_COUNT=4`, `previousLocations(history)` (filtra non-null, slice 4) e `isLocationChange(prev, current)` (≥1 previa y no incluida). `detectLocationChange` (notifications.ts) se refactorizó para usarlos — el dashboard evalúa la MISMA regla como lectura (cero drift, design D1). `utcMinutesOfDay` se movió a `lib/domain/date.ts` (fuente única para M1 sin cutoff).
2. **Service de agregados** (`lib/services/pm-dashboard.ts`): `getPmDashboard(filters)` — un contrato que orquesta en `Promise.all` consultas SQL read-only por bloque (patrón analytics.ts). Nada de matrices completas. Mapeo persona→célula con `celulaByPersonIndex` (design D2).
3. **Página server-first** (`app/pm/page.tsx`): force-dynamic + nodejs + `requirePm()`; searchParams `desde/hasta/celula` validados con `isISODate` + lista real de células (patrón app/analytics); default hoy, todas las células; rango inválido → default.
4. **Componentes client solo visuales** (`components/feature/pm-dashboard/`): `view.tsx` (bento + filtros GET + strip de supervisores → drilldown), `alert-cards.tsx` (zona roja), `kpi-row.tsx`, `blocks.tsx` (ingresos, tareas-diarias, logs, iniciativas, baches) y `chart-kit.tsx` (`DashboardChart({spec})` config-driven sobre recharts ^3.8: stacked-bar | area | bar-ranking; tablas sin recharts). `PmOverviewCards` se ELIMINÓ del tree (dead code — `git revert` restaura page.tsx en ambos casos; `getPmOverview`/lib/services/pm.ts quedan intactos).
5. **Tests**: `tests/location-rule.test.ts` (unit, dominio puro) + `tests/pm-dashboard.test.ts` (integración con testDb, seed SQL directo: users/células, members, people, login_logs, attendance, tasks+stats, assignments+open_events).

### Reglas de negocio

- **M1 — logins tardíos**: TODOS los primeros ingresos del día posteriores a 09:25 ART (12:25 UTC), por persona y célula, SIN `LATE_LOGIN_CUTOFF` (12:00 ART) — superficie de revisión, no alerta. Solo el PRIMER ingreso de la jornada ART cuenta (re-ingresos no generan filas ni cuentan para puntualidad). Puntualidad = % de primeros ingresos ≤ 09:25 ART.
- **M2 — cambio de ubicación**: la ubicación actual (último login del período) no está entre las 4 previas non-null de la ventana de 8 logins → figura. Sin historial previo → no figura. Evaluación como lectura (sin escribir eventos).
- **M6 — baches**: `SUM(total_gap_seconds)` de `task_daily_stats` result='done' por iniciativa; el sync ya acumula solo gaps ≥ `gap_threshold_seconds` (task-sheets.ts) → figura si SUM > 0; minutos = total_gap_seconds/60.
- **Día ART**: jornada [D 12:00 UTC, D+1 12:00 UTC) — misma convención que listAccessLogs/hasEarlierLoginToday; `date(logged_in_at, '-12 hours')` en SQL (libsql parsea el sufijo Z).
- **Filtro célula centralizado**: persona en célula X ⇔ `celulaByPersonIndex()[personId]?.includes(X)`; sin personId o sin member → bucket "Sin célula". Los logs de acceso filtran matched=1 (sin emparejar no sirve en esta vista).
- **KPIs**: activos (members active), presentes (asistencia en la fecha `hasta`, default hoy), asignadas/sin abrir (task_assignments ± task_open_events del período), baches del período (SUM gaps/60).

### Pendientes conocidos
- (ninguno bloqueante)

---

## Feature: task-groups (2026-08-25)

**Qué resuelve**: el supervisor asigna hoy persona por persona; quería agrupamientos preguardados con nombre, cross-célula, para asignar eligiendo el grupo igual que hoy elige la célula. Prioridad: facilidad de uso.

**Qué se implementó**:
1. **Dos tablas owner-scoped** (migración `039_task_groups.sql`): `task_groups(id, name, owner_user_id REFERENCES users, created_at, UNIQUE(owner_user_id, name))` + `task_group_members(group_id REFERENCES task_groups ON DELETE CASCADE, person_id REFERENCES people, UNIQUE(group_id, person_id))` + 2 índices. Aditiva, auto-aplicada al boot.
2. **Repo** (`lib/db/repos/task-groups.ts`): `createGroup`, `listGroupsForOwner`, `getGroupWithMembers`, `updateGroupName`, `setGroupMembers` (replace DELETE+INSERT con UNIQUE + ON CONFLICT DO NOTHING), `deleteGroup` (CASCADE), `resolveGroupActivePersonIds` (DISTINCT activos vía `members.status='active'`). TODAS filtran por `owner_user_id`.
3. **Servicio** (`lib/services/task-groups.ts`): invariantes — nombre no vacío, UNIQUE por owner (con catch de race UNIQUE), ≥1 miembro real (`getPersonById`), `resolveGroupPersonIds` (ownership → "no tiene miembros activos").
4. **Core + acciones** (`lib/actions/task-groups-core.ts` + `lib/actions/daily-tasks.ts`): `createGroupCore/updateGroupCore/deleteGroupCore` con guard server-side "Solo los supervisores pueden administrar grupos"; `createGroupAction/updateGroupAction/deleteGroupAction` + `assignTasksAction(groupId?)` con `revalidatePath("/daily-tasks")`.
5. **Asignación por grupo** (en `assignTasks`): si viene `groupId`, resuelve los personIds activos del grupo (snapshot server-side) y los INTERSECA con la selección explícita (`personIds` vacío = grupo entero, back-compat con "Asignar a todos"); asigna por el flujo existente, idempotente (ON CONFLICT DO NOTHING). El grupo NO se referencia en `task_assignments` → borrar grupo no toca asignaciones previas.
6. **Badge "asignado por X"**: `listByDate` hace LEFT JOIN `users` para `assignedByUsername`; `buildSummary` mapea `assignedBy`/`assignedByName`. En la vista supervisor se oculta en filas propias (`row.assignedBy !== currentUsername`); en la vista PM siempre se muestra; se omite si el usuario que asignó ya no existe.
7. **UI** (`daily-task-assign.tsx`, `task-group-dialog.tsx`, `daily-task-summary.tsx`, `daily-task-pm-view.tsx`): selector célula|grupo con optgroups, botón "Nuevo grupo" (PlusIcon) y edición (PencilIcon) desde el selector; dialog de crear/editar/borrar con checkboxes sobre la lista global de personas; badge outline en el resumen.

### Actualización (2026-08-25): grupos compartidos + ajustes UX
- **Grupos COMPARTIDOS para lectura/asignación**: todos los supervisores ven todos los grupos en el selector (con `ownerUsername` vía JOIN `users`) y pueden asignar por cualquier grupo (`listGroups`, `getGroupById`, `resolveGroupActivePersonIds(groupId)` sin scoping de owner). El CRUD sigue owner-scoped: `getGroupWithMembers`, `updateGroupName`, `setGroupMembers`, `deleteGroup` filtran por `owner_user_id` — solo el dueño edita/borra. En el selector, los grupos ajenos muestran `(owner)` y el botón de editar (PencilIcon) aparece solo en grupos propios.
- **Badge sutil**: "asignado por X" pasó de badge de texto a un icono (`UserRoundIcon`) con tooltip — el nombre aparece al hover; se mantiene oculto en asignaciones propias y visible siempre en la vista PM.
- **Buscador de miembros** en el dialog de crear/editar grupo (filtra por nombre o email).
- **Preselección al elegir grupo**: al seleccionar un grupo se marcan automáticamente todos sus miembros (se pueden desmarcar antes de asignar).

### Reglas de negocio
- **Owner-scoped**: cada supervisor ve y administra SOLO sus grupos; PM sin CRUD (rechazado server-side en todas las acciones).
- **Nombre UNIQUE por owner**: dos supers pueden usar el mismo nombre; duplicado propio → "Ya existe un grupo con ese nombre".
- **Snapshot al asignar**: `assignTasks` resuelve los miembros ACTIVOS del grupo en el momento de asignar; grupo vacío de activos → error y cero asignaciones. Borrar/editar el grupo no altera asignaciones pasadas.
- **Sin group_id en v1**: las asignaciones por grupo son indistinguibles de las manuales (evolución futura opcional).
- **Badge propio oculto / PM siempre**: el supervisor no ve "asignado por él"; el PM ve el de todos.
- **Sin cache() de grupos**: un solo call site por request; `revalidatePath` refresca tras CRUD.

### Pendientes conocidos
- (ninguno bloqueante)

---

## Feature: orden-tareas-diarias (2026-08-19)

**Qué resuelve**: el supervisor asigna tareas diarias, pero el usuario (en `/mis-tareas`) las veía alfabéticas por título. Ahora el supervisor define un ORDEN explícito con botones ↑/↓ en el banco de tareas, y ese orden fluye tal cual a cada persona asignada.

**Qué se implementó**:
1. **Columna `task_bank.position`** (migración `034_task_bank_position.sql`, `INTEGER NOT NULL DEFAULT 0` + índice `idx_task_bank_position`). Aditiva, auto-aplicada al boot. Las filas legacy en 0 conservan un orden determinista por (`created_at DESC`, `id`).
2. **Reordenar** — `moveBankTask(userId, taskId, direction)` en `lib/db/repos/task-bank.ts`: swapea `position` con el vecino inmediato en el banco *visible* del supervisor (`scope='shared' OR created_by=?`). Primero/último = no-op. El primer empate en 0 densifica el banco visible a 1..N, luego son swaps puros.
3. **Lecturas ordenadas** — `listVisibleBankTasks` (`position, created_at DESC, id`), `listForPersonOnDate` (`b.position, b.title COLLATE NOCASE`) y `listByDate` (`display_name, b.position, b.title`). El orden del usuario sale del JOIN, sin escrituras por persona.
4. **Acción server-side** — `reorderBankTasksAction` (delega al guarda `reorderBankTasksCore`); el PM es rechazado server-side, no solo por `canEdit`. `revalidatePath` de `/daily-tasks` y `/mis-tareas` tras guardar.
5. **UI** — `components/feature/daily-task-bank.tsx`: botones ↑/↓ por card (deshabilitados en primero/último y en banco de 1), solo desktop, auto-guardado con `useTransition` + indicador "Guardando…/Listo".

### Reglas de negocio
- **Orden banco-global por supervisor vía `scope`**: `shared` se comparte → dos supers comparten un orden (last-writer-wins, limitación v1 documentada). `private` aísla por `created_by`.
- **PM no reordena**: rechazado en el server action (REQ-4), no solo por UI.
- **Legacy `position=0` válido**: sin backfill; el tiebreak mantiene el orden actual hasta el primer movimiento.

---

## Feature: auto-notifications (2026-08-18)

**Qué resuelve**: el equipo no tenía visibilidad temprana de señales críticas: logins fuera de horario o sin emparejar, cambios de IP/ubicación, baches largos en las planillas y fallos de sync. Ahora una capa base de notificaciones in-app detecta esas 5 señales fire-and-forget y las muestra a supervisores/PM con badge + panel + toast, sin bloquear jamás el login ni el sync.

**Qué se implementó**:

1. **Tabla `notifications`** (migración `033_notifications.sql`) — una fila por destinatario (`recipient_user_id` o `recipient_role`, CHECK exactamente-uno), `type`, `severity`, `metadata` (JSON), `unique_key` UNIQUE (idempotencia), `read_at`, `created_at` + 2 índices. Aditiva, auto-aplicada al boot.
2. **Repo + servicio** — `lib/db/repos/notifications.ts` (`insertIdempotent` con `ON CONFLICT DO NOTHING`, `listUnread`, `markRead`, `markAllRead`; "solo propias" = `user_id = ? OR role = ?`) y `lib/services/notifications.ts`: `notify(input)` es la ÚNICA API de entrega con contrato `NotificationChannel` (Fase 2 agrega web push sin tocar detectores). Materializa una fila por target con `unique_key` sufijado por audiencia (`:user:{id}`/`:role:{role}`). Gated por `NOTIFICATIONS_ENABLED` (default true): en false, cero detección y cero escrituras.
3. **Detectores de login** (en el `after()` del callback OAuth) — `detectLoginSignals` (late-login si hora UTC de `logged_in_at` > 12:25 = 09:25 ART; `unmatched` si `matched=0`; `ip-change` si la IP actual no está entre las 4 previas del mismo person, excluyendo el log actual, con ≥1 previo) + `detectLocationChange` en la segunda pasada del geolocate existente (location non-null vs 4 previas non-null). `listRecentByPerson` nuevo en `lib/db/repos/login-logs.ts`.
4. **Detectores de planilla** (en `lib/services/task-sheets.ts`) — `detectSheetGaps(task, allRows)` post-sync (huecos INTER efectivos > umbral FIJO 600s (10 min) + baches INTRA (`net − M` ≥ 600s) reutilizando `allRows` ya cargado — 0 lecturas extra, sin N+1; watermark `gap:{taskId}:{memberId}:{date}:{fromTs}` (intra: `…:intra:{fromTs}`) estable porque las rows son inmutables) y `detectSyncError` (solo transición vacío→seteado de `last_sync_error`; `getTaskById` hoisteado fuera del try; no tapa el error original).
5. **Routing por célula** — login/IP/location → supervisores de la célula de la persona + PM (cada supervisor solo recibe las acciones de SUS usuarios, no las de todos; fallback a org-wide si no hay célula resoluble); `unmatched` (sin célula, persona no emparejada) → todos los supers + PM; gap → supervisor(es) dueño(s) de la célula del miembro (`listSupervisorsByCelula` en `lib/db/repos/users.ts`, fallback `member.userId`) + PM; sync-error → creador de la tarea + PM.
6. **API + UI** — `app/api/notifications/route.ts` GET authed (supervisor/PM) que devuelve `{ notifications, unreadCount }`; server actions `markNotificationReadAction`/`markAllNotificationsReadAction` en `lib/actions/notifications.ts`; campana `components/feature/notifications-bell.tsx` en `AppNav` (solo sesiones user): badge + panel popover (no leídas primero, últimas N), polling cada 60s (patrón sync-watcher), toast sonner cuando el conteo sube, abrir una notif la marca leída y decrementa el badge.

### Reglas de negocio

- **Una fila por destinatario**: `recipient_user_id` XOR `recipient_role` (exactamente uno, CHECK). Las notifs por rol no duplican filas por usuario.
- **Idempotencia por `unique_key` + audiencia**: re-intentos de la misma señal no re-notifican (INSERT idempotente, sin error).
- **Contrato de canal**: los detectores llaman UNA API (`notify`); cada canal (in-app hoy) la implementa. Fase 2 (web push) agrega un canal sin tocar detectores.
- **Fire-and-forget**: toda detección corre en `after()`/catch con try/catch total — un fallo de detección JAMÁS rompe el login ni el sync.
- **Umbral FIJO de bache para notificar = 600s (10 min in-app / 20 min Slack, desde 2026-09-30; 900s antes)**, independiente de `task.gapThresholdSeconds` (que es el umbral visual por tarea); aplica igual al inter y al intra (`net − M`). Gracia de almuerzo 12:55–14:05 (misma fuente que el sync).
- **sync-error solo en transición ok→error**; fallos repetidos en estado error no re-notifican.
- **Privacidad**: login/IP/location jamás se notifican a la persona, solo a supers/PM. Una persona sin cuenta user no ve ni recibe notificaciones.
- **Kill-switch**: `NOTIFICATIONS_ENABLED=false` → cero detección y cero escrituras (rollback sin tocar código).

### Pendientes conocidos

- Web push (Fase 2): VAPID, service worker, tabla de suscripciones, `/api/push/*` — solo el contrato de canal quedó definido.
- Señales diferidas (poller/EOD): no abrió tareas asignadas, timeoff pendientes, objetivos atrasados, baja actividad — fuera de scope.
- Cron dedicado para gaps si se confirma Vercel Pro.

### Notificaciones nativas del browser — browser-native-notifications (2026-08-19)

**Qué agrega**: con la pestaña abierta, notificación NATIVA de Chrome/Windows (Notifications API + service worker trivial) cuando llega una notificación nueva, además del toast/badge in-app. NO requiere VAPID ni suscripciones (eso es Fase 2 con pestaña cerrada).

- `public/sw.js` — SW trivial: solo `notificationclick` → focus/openWindow; `skipWaiting()` + `clients.claim()`. Sin listener de push en esta fase.
- `components/feature/use-native-notifications.ts` — registro lazy del SW (`updateViaCache: "none"`), estado de permiso, feature-detect y preferencia `tracker:desktop-notifications` en localStorage (leída post-hidratación).
- `lib/domain/notification.ts` — helper puro `newNotificationIds(prevSeen, current)` para el diff por ids (reemplaza el diff por conteo).
- `components/feature/notifications-bell.tsx` — toggle "Notificaciones de escritorio" en el footer del panel; dispara la notificación nativa solo con `document.visibilityState === "hidden"`, con diff por ids sobre la lista completa (antes del slice), coalescing con tag fijo, y marker multi-pestaña `tracker:last-native-notification` (id:timestamp, TTL 90s).
- `next.config.ts` — headers `no-cache` para `/sw.js` (que el navegador siempre pida la versión fresca).

**Limitación conocida**: iOS Safari no soporta Notifications API en contexto de página (solo PWA instalada + push, Fase 2) — degrada a toast/badge; el toggle se oculta por feature-detect. Requiere secure context (HTTPS).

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

## Feature: peopleforce-leaves (2026-09-08)

**Qué resuelve**: las licencias aprobadas en PeopleForce ahora aparecen donde importan: calendario del supervisor, calendario/drilldown PM, bloqueo de NUEVAS asignaciones de tareas y badges "Licencia" en daily-tasks / mis-tareas / ausentes del PM. El sync corre 1–2x/día (worker VPS + lazy ensure en lecturas + ruta cron con CRON_SECRET).

**Qué se implementó**:
1. **Fixture-first** (`tests/fixtures/peopleforce-leave-requests.json`): UNA respuesta real congelada (GET leave_requests con header `X-API-KEY`, ventana today−7d → today+60d; la key vive solo en env del server). El payload real difiere del supuesto: la raíz es `data[]` (no `entries[]`) y `entries[]` trae amount 0.0/1.0/2.0 con starts_at/ends_at null — la normalización se ajustó antes de tocar UI.
2. **Migración 058** (aditiva): `peopleforce_leaves` (espejo person-scoped, PK = PF id, `half_day`, `official` defensivo, índice `(person_id, starts_on, ends_on)`), `peopleforce_sync_meta` (day-marker ART) y `peopleforce_unmatched` (reporte PM-only).
3. **Sync** (`lib/services/peopleforce.ts` + `lib/db/repos/peopleforce.ts`): normaliza, matchea employee.email → `people.google_email` (COLLATE NOCASE) → persona → member (`getMemberByPersonGlobal`, regla de 1 fila); fallback `normalizePersonName`; miss → `peopleforce_unmatched` y el sync continúa. Upsert por PF id, cleanup de ventana, day-marker, fail-open (sin key o fetch caído → warn + servir stale, nunca error a la UI). Worker: `runPeopleForceRefreshIfDue`. Ruta `app/api/cron/peopleforce` con `isAuthorizedCronRequest` (CRON_SECRET, fail closed).
4. **Merge (REQ-5)**: `listAllTimeOff` (merge point de las 3 superficies: /calendario, /pm/[userId]/calendar, /pm/[userId] drilldown) = manual ∪ PF con lazy ensure. Las filas PF son `TimeOffEntry` read-only: id `pf-<id>`, type `license`, status `approved`, note = PF leave_type, source `peopleforce`. `TimeOffItem` es source-aware: nunca ofrece Editar/Eliminar para PF (gatekeeper MED-2).
5. **LeaveTimeline v2**: lane packing (`packLanes`, helpers puros en `lib/domain/timeline.ts`), popover de día (click en el número → quién falta y por qué), barras PF violetas con etiqueta "PF · <leave_type>" + leyenda, y el contrato `barMeta`/`hideLegend` intacto (vacation-cell-calendar hereda sin cambios).
6. **Bloque de asignaciones (REQ-6)**: `assignTasks` llama `assertNoneOnOfficialLeave(uniquePersonIds, assignDate)` ANTES de insertar (all-or-nothing, lista nombres + fecha; lazy ensure previo cierra la carrera matinal — REQ-2). Filas pre-existentes intactas; el ON CONFLICT legacy sigue aplicando.
7. **Badges (REQ-7)**: `DaySummary.leaveByPerson` (persona → PF leave_type) en DailyTaskSummary y DailyTaskPmView; /mis-tareas badge "Estás de licencia hoy" (sesión); PM ausentes ganan `onLeave: boolean` — nunca se filtran, counts y exclusions intactos.

### Reglas de negocio

- **Oficialidad (REQ-1, invariante — decisión del usuario 2026-09-08, refinamiento por célula 2026-09-14)**: approvals `state:"approved"` para AMBOS 333401 (Lopez Sofía, fija para todas) Y el supervisor PF de la célula propia del empleado (Celula 1: 333509 Antonella Rossi, Celula 2: 333471 Martin Costa, Celula 3: 333476 Diego Ortino, Celula 4: 333413 Iara Aguilar, Celula 5: 709322 Gonzalo Ramirez, Celula 6: 333408 Lobello Sofía, Celula 7: 333897 Eliana Loza); 331174 (Gomez Pamela) NUNCA cuenta; cualquier leave_type (incluida Enfermedad). El state propio del leave NO se consulta: un leave con ambos internos approved es oficial aunque su estado global siga "pending" (lo mantiene pendiente Pamela, externa). El pre-filtro del sync solo exige Lopez + ventana (today−7d → today+60d) para no descartar nada antes del matching; el chequeo por célula corre después de resolver la célula del dueño. Casos reales: Mudanza Franco Huarte 4654127 (7–8/9) y Estudio Bruno Rojas 4706621 (14–15/9) con ambos internos approved quedan pendientes por Pamela.
- **API PeopleForce (contrato del usuario)**: SOLO `GET /api/public/v3/leave_requests?starts_on&ends_on` con header `X-API-KEY`. Nada de employees/departments/positions ni POST/PUT/PATCH/DELETE. Matching por EMAIL únicamente.
- **Ventana**: today−7d → today+60d. Rows que salen de la ventana se borran en el próximo sync; filas in-window que dejan de ser oficiales también se borran (cleanup por IDs oficiales). Un leave unmatched que luego matchea limpia su fila de reporte. `time_off` (dominio manual) NUNCA se toca.
- **Fail-open**: sin `PEOPLEFORCE_API_KEY` el módulo se saltea (lazy ensure no-op) — rollback = sacar la key y el tick del worker; 058 es aditiva y reversible.
- **Ruta cron**: requiere `CRON_SECRET` (401 sin él, incluso en dev). Falta setearlo en `.env.local` para usarla.

### Pendientes conocidos

- `half_day` se deriva de `entries[].starts_at/ends_at` si algún día los trae (morning/afternoon); el fixture actual los trae null → siempre NULL hasta que PeopleForce los emita.
- `CRON_SECRET` no está en `.env.local` (el usuario lo setea; la ruta 401 fail-closed).

---

## Fix: justificacion-wall-vs-net (2026-09-14)

**Qué resuelve**: dual accounting wall-vs-net. Fila prod 6f20a902 (M6/Juana/2026-09-14 11:02→11:44, minutes=41 wall, active) vs ventana neta 1757s = 29' tras el break 11:00–11:15 (overlap 731s). La card hacía splitJustified(total 61 = 3673s, SUM 41) => 41+20; el detalle mostraba nets por ventana 29 (1757s) + 32 (1916s) = 61. Sin meetings, key match OK, causa = minutos wall restados de un total neto.

**Qué se implementó** (código + validación solamente; prod data/tracker.db NUNCA escrito en esta tarea):
1. **`lib/domain/baches.ts`** (fuente única, client-safe): `LUNCH_GRACE_START/END_SEC` + `parseHMToSecondsOfDay`/`netSecondsOfWindowHM` (raw − lunch 12:55–14:05 − breaks 11:00–11:15/16:00–16:15, misma matemática que el splitter, sin meetings) + `netMinutesOfWindowHM` + `clampedJustificationSeconds` (min(wall*60, net)) + `clampJustificationMinutesToNet`.
2. **`lib/services/pm-dashboard.ts`**: el agregado del split pasa de SUM wall (minutos) a SUM de aportes por ventana min(wall*60, net) en segundos (O(1) queries, sin recomputar filas; solo matemática pura por justificación). `splitJustified`/leaders/topBaches/KPI consumen segundos/60 con el mismo tope al total crudo. Totales intactos (61); el split pasa a 29+32 == detalle.
3. **Create-time**: `lib/db/repos/gap-justifications.ts#createJustification` clampeea en escritura a round(net/60) (rechaza neto 0 con error en español); `components/feature/pm-dashboard/detail-dialogs.tsx` muestra hint en el form ("La ventana neta es 29' (sin almuerzo/breaks) — se registra 29'"). El diálogo ya autofilleaba `window.minutes` (neto); el server cubre APIs viejas/manuales.
4. **Stale rows**: NO se actualiza prod. `scripts/detect-stale-justifications.ts` (solo lectura, sin mutate) lista activas con `minutes*60 != neto de su ventana` para corrida del maintainer sobre copia temp (ejemplo Juana 41→29 en el log). Backfill = UPDATE manual explícito fuera de esta tarea.
5. **Tests**: `tests/baches-justified-clamp.test.ts` (fixture Juana: daily 3673 + stale wall 41 + 3 rows => card 29+32 == detalle `getBacheWindowsCore` 29+32 + KPI/insight; `buildGapDetails` puro 29+32; create-time 41=>29 y 16=>16). `tests/baches-justified-net.test.ts` ajusta la ventana fully-justified a 11:20→11:50 (30' netos; 11:00→11:30 cruzaría el break y hoy clampeea a 15').

### Reglas de negocio

- **Se registra el neto, no el wall**: crear = min(wall, round(net/60)); leer (card) = SUM min(wall*60, net) por ventana con tope al total crudo. El crudo (`minutes`/totales) queda intacto para display.
- **Ventanas SIN cambios** (12:55–14:05 + 11:00–11:15/16:00–16:15); los meetings no entran en el aporte puro (el total del día, que sí los incluye, cape la suma como segunda red).
- **Prod intacto**: filas viejas wall se corrigen en lectura; el backfill es manual y fuera de esta tarea, siempre sobre copia temp.

### Pendientes conocidos

- Filas stale wall siguen con minutes wall en BD (solo se ven netas por el clamp de lectura); el maintainer decide el UPDATE con el script de detección.
- Si una ventana pisaba una reunión, el neto puro (sin busy) sobrestima el aporte; el tope al total del día lo contiene pero el split por ventana puede quedar 1' alto en ese borde.

---

## Fix: auditoria-baches-3-criticos (2026-09-14)

**Qué resuelve** (orden aprobado, sin commits, prod `data/tracker.db` NUNCA escrito — solo copias bajo `C:/Users/Gonza/AppData/Local/Temp/opencode/`):
1. **Aliasing `byPersonDay`**: `pm-dashboard.ts` guardaba la referencia al `personAgg` acumulativo y `longBacheDays` contaba global por schema (inflado cuando el acumulado superaba 30' aunque ningún día lo hiciera, y contaminaba a todos los leaders del schema).
2. **Justificación a minutos en overview**: `baches-overview.ts:534` descontaba la ventana completa por boolean; el PM ya clampeaba por ventana (`min(wall*60, net)`) y el diálogo ya era exacto por ventana (neto vivo).
3. **Backfill staging**: 6 `done` con `total_gap_seconds>86400` (imposibles) + 482 `done` con `gap_windows_json IS NULL` (congelados) — solo copia staging/temp + comparar PM-vs-diálogo antes/después.

**Qué se implementó**:
1. **`lib/services/pm-dashboard.ts`**: `byPersonDay.set(key, { seconds: gapsSeconds, days: 1 })` (snapshot por día, copia, nunca referencia) + `longBacheDays` por persona (`key.startsWith(personId|)`). Test `tests/pm-dashboard-supabase-longdays.test.ts` (dos schemas mismo día, leaders distintos: s1/Juan 20+20→0 largas + s1/Ana 40→1 larga + s2/Lucía 10→0; antes daba 3 a todos).
2. **`lib/services/baches-overview.ts`**: `BacheItem.justifiedSeconds?` = `min(gap.seconds, clampedJustificationSeconds(minutes, windowFrom, windowTo))` en sheets + Supabase (misma matemática del PM); agregación suma aportes (fallback a boolean para viejos) — `justifiedCount`/`netCount` siguen boolean. Diálogo intacto. Test `tests/baches-overview-justified-minutes.test.ts` (25' con 10' parcial → net 15', coherente con PM). `tests/baches-justified-net.test.ts` suma `justifiedSeconds` en los dos `deepEqual` fully-justified (1500/900).
3. **`scripts/audit-staging-backfill.ts`** (solo staging, rehúsa prod; documenta el comando prod con `forceRecomputeDates` vía `remediate-dup-rows --recompute-only`): ANTES `PM sum=2889567s live sum=1807525s diff=1082042s mismatches=447/482`; UPDATE offline de 482 jornadas (sin fetch Sheets); DESPUÉS `restantes=6` (las 6 imposibles, aún >86400). Resultado en `C:/Users/Gonza/AppData/Local/Temp/opencode/staging-backfill-compare.txt`. Tarea-y-espera, ventanas (12:55–14:05 + 11:00–11:15/16:00–16:15), badges, cortes y rotación intactos (suites canonical/overview/pm-dashboard/justified/breaks en verde; `tsc --noEmit` 0; `eslint` 0 errores).

### Reglas de negocio

- **Snapshot por día, conteo por persona**: `byPersonDay` es neto de ESA jornada; `longBacheDays` (≥30') cuenta solo días propios del leader en SU schema.
- **Se descuenta el aporte, no la ventana**: overview = SUM `min(wall*60, net ventana)` capeado a `seconds` (igual que PM); el crudo y el badge/contéo no cambian; el diálogo sigue exacto por ventana.
- **3 parciales bajan el justificado** (sube el neto vs boolean): `09:45→10:41 42 vs 56 (+14' neto)`, `09:22→09:48 25 vs 26 (+1')`, `09:20→10:46 85 vs 86 (+1')` — total +16' neto en overview tras el fix.

### Pendientes conocidos

- **Backfill REAL en prod PENDIENTE EXPLÍCITO — requiere confirmación**: `await syncTaskSheet(taskId, { forceRecomputeDates: [...] })` por las 3 tareas/16 fechas del log staging (ej: `db3d3abc…` 16 fechas, `c5e4f29b…` 8 fechas). NO correr sin aviso; esta tarea solo tocó la copia staging.
- **6 imposibles restantes son overnight**: `c5e4f29b…` 2026-08-19/21 con `task_sheet_rows.date` ≠ día de sus timestamps (ej: `date=2026-08-19` con starts `2026-08-18 22:39`) + lote duplicado (mismo start, N ends) → `buildGapDetails` agrupa por `date` y cuenta el hueco nocturno (~10h ×5). Requiere fix cross-day (agrupar por día de timestamp + nunca contar overnight, como `computeBacheWindows`) fuera de este orden.

---

## Fix: justificar-baches-supabase (2026-09-14)

**Qué resuelve**: las iniciativas Supabase mostraban baches pero no se podían justificar: `BachesView` (supervisor) no tenía entrada (Sheets se justifica desde `task-sheet-detail`, Supabase no tiene detalle) y `listActiveGapJustificationsCore` solo aceptaba (task, member) — con memberId "" rechazaba en vez de leer por persona. El diálogo PM ya soportaba `personId` pero la PM es read-only.

**Qué se implementó** (código + validación solamente; prod data/tracker.db NUNCA escrito):
1. **`lib/actions/gap-justifications-core.ts` + `lib/actions/gap-justifications.ts`**: `listActiveGapJustificationsCore/Action` aceptan `personId?`; Supabase (`supabase:<schema>`) exige persona y lee por `listActiveForTaskPerson` (misma clave `supabase:<schema>|personId|fecha|desde|hasta` que la escritura); sheets intacto (exige `memberId`).
2. **`components/feature/baches/baches-view.tsx`**: subtotal del día minutes-aware (`min(seconds, justifiedSeconds)`, igual que el agregado y el PM clampado — antes descontaba la ventana completa por boolean) + botón Justificar/Ver por bache Supabase solo en vista supervisor (`celulas === undefined`; PM sigue solo lectura) que abre el MISMO `BachePersonDialog` (misma UX/reglas: clamp a neto, validación, match exacto HH:MM, badges Justificado) con `memberId=""`, `personId=person.key`, `desde=hasta=fecha`; al cerrar hace `router.refresh()`.
3. **Tests**: `tests/baches-supabase-justify.test.ts` (Supabase crear → descontado igual en overview/card y diálogo + lectura por persona → void restaura; regresión Sheets por member intacta). Suites justificadas + overview + pm en verde; `tsc --noEmit` y `eslint` limpios.

### Reglas de negocio

- **Misma clave en lectura y escritura**: Supabase ancla por persona (`supabase:<schema>|personId|fecha|desde|hasta` HH:MM exacto); sheets por member. Solo `active` descuenta; `voided` nunca.
- **Se descuenta el aporte, no la ventana**: card/día, overview, PM y diálogo usan `min(wall, net)` por ventana con tope al total; el crudo y el badge/contéo no cambian.
- **Permisos intactos**: solo el supervisor dueño de la célula justifica/anula (PM read-only); el diálogo resuelve `canJustify`/`canVoid` en el server. **(SUPERADO 2026-10-28: cualquier supervisor, cualquier célula — ver entrada superior.)**

### Pendientes conocidos

- Sheets en `BachesView` sigue sin botón (se justifica desde el detalle de la tarea, intacto); solo Supabase ganó entrada ahí.
- `MemberTimeline`/`MemberDayDialog` (seguimiento) siguen sin pintado azul ni botón justificar.

---

## Feature: justificar-desde-member-day-dialog (2026-09-15)

**Qué resuelve**: el modal del día de seguimiento (click en timeline "Día en línea" → `MemberDayDialog`) mostraba baches pero no dejaba justificarlos ahí mismo — había que ir a Baches. PM sigue read-only.

**Qué se implementó** (solo agregar, sin remover botones existentes; prod data/tracker.db NUNCA escrito):
1. **`components/feature/seguimiento/member-dialog.tsx`**: `TaskView` gana `gapAfterFromHM/ToHM` (ventana HH:MM del gap posterior para el match, null sin gap ≥10 min); el diálogo fetchkea justificados del día vía `getBacheWindowsAction(supabase:<schema>, "", fecha, fecha, personId)` (display, no bloquea) y pinta badge Justificado (self exacto `fecha|desde|hasta`, gap exacto o contenidas con cruce lunch/break) + header `pendientes · justificados` minutes-aware; cada fila-bache (self) y cada gapAfter ≥10 min neto trae botón Justificar/Ver (solo supervisor con persona, `!readOnly && personId`) que abre el MISMO `BachePersonDialog` (misma UX/reglas: clamp a neto, validación, HH:MM exacto) con `desde=hasta=fecha`; al cerrar refresca badges + `router.refresh()`. Sheets usa el mismo diálogo por member (`task-sheet-detail`, intacto).
2. **`components/feature/seguimiento/seguimiento-view.tsx`**: pasa `personId` + `readOnly` al drill-down (PM sin botones, badges visibles).
3. **Tests**: `tests/baches-supabase-justify.test.ts` suma bloque dialog (`toTaskViews` self 06:40→07:00 + gapAfter 07:00→07:20 → claves `supabase:<schema>|person|fecha|HH:MM` → crear self+gap con clamp 99→20 → descontado 40 min en overview/diálogo → void restaura; regresión Sheets intacta). Suites baches en verde; `tsc --noEmit` y `eslint` limpios.

### Reglas de negocio

- **Misma clave y mismo diálogo**: Supabase ancla por persona (`supabase:<schema>|personId|fecha|desde|hasta` HH:MM); sheets por member — el diálogo y el clamp/validación no se duplican.
- **Se descuenta el aporte, no la ventana**: listado minutes-aware (`min(seconds, justified)`, tope al total); el crudo y el conteo no cambian; con cruce el gap suma contenidas.
- **Permisos intactos**: solo supervisor dueño justifica/anula (server `canJustify`/`canVoid`); PM read-only ve badges sin botones. **(SUPERADO 2026-10-28: cualquier supervisor, cualquier célula — ver entrada superior.)**

### Pendientes conocidos

- `MemberTimeline` compacto sigue sin botón (las cards con justificar viven en el drill-down).
- Fix triple-modal (2026-09-15): `Justificar` del day-dialog abre el mismo `BachePersonDialog` con `initialFormKey=fecha-desde-hasta` → auto-abre el form de esa ventana (un paso); `Ver`/sin clave sigue en detalle; `BachesView` intacto.

---

## Fix: timeline-justificado-azul (2026-09-15)

**Qué resuelve**: el bache justificado (Benjamin Aranda 10:06→10:21 15', badge Justificado, 0 pendientes) seguía ámbar/rojo en `MemberTimeline`; ahora `DayTimelineGap` lleva `justified/justifiedBy/justifiedDate` (match exacto `fecha|desde|hasta` HH:MM ART como el diálogo, vía `TimelineJustifiedOptions` en `buildDayTimeline`/`buildUnifiedDayTimeline` + `buildDailyReport`/`getMemberDayTimeline` con UNA query con autor) y el render pinta azul barra/cards/tooltips ("Justificado por X · fecha") en compact y full con split pendiente/justificado en el header y leyenda azul — severidad y totales intactos. Tests `tests/timeline-justified-blue.test.ts` (Supabase + Sheets, full + compact, regresión pendiente); `tsc`/`eslint` limpios.

---

## Fix: tiempo-efectivo-cruce-iniciativas (2026-10-29)

**Qué resuelve**: una entrega deriva su inicio como `submitted_at − duration_seconds`; si la tarea quedó abierta mientras la persona entregaba en otra iniciativa, el mismo minuto se contaba dos veces (`initiative_user_time_days.net_seconds` por iniciativa). Caso auditado 20/10 `ext_gusalced`: 26.842 s netos contra 19.869 s reales.

**Qué se implementó**:
1. Migración **116**: columnas `effective_union_seconds`, `effective_intervals_json`, `net_effective_seconds`, `net_effective_intervals_json` en `initiative_user_time_days`. Las crudas (`union_seconds`, `net_seconds`, `intervals_json`, `net_intervals_json`) NO cambian de semántica.
2. Puro `foldEffectiveUserDayUnion` (`lib/domain/user-day-time.ts`): barrido por (persona, día) ordenado por fin; cada entrega **reclama los segundos que ninguna entrega anterior ya reclamó**, así una tarea anidada conserva su prefijo libre y la franja disputada queda para la que la cerró primero. Los tramos se fusionan en ms y los huecos de hasta 1 s se absorben (resolución del payload); los escalares se calculan en ms, no sumando tramos redondeados.
3. Writer `recomputeEffectiveUserDays` (`lib/db/repos/initiatives.ts`): UNA lectura por rango con TODAS las iniciativas y `replaceEffectiveUserDayTime`; invalida las filas de las otras iniciativas del mismo (persona, día). Se dispara en `upsertDelivery`/`upsertDeliveriesBatch` (best-effort, limpiando a NULL si falla), `deleteInitiative`, `repairDirtyDeliveryProjection` y `backfillDeliveryDaily`.
4. `/analytics` por iniciativa (`getInitiativeTimes`) usa el efectivo con fallback a la cruda cuando la columna es NULL (`rowEffectiveSeconds`).
5. Backfill `scripts/backfill-user-day-effective.ts` (`npm run backfill:user-day-effective`), idempotente y reanudable desde 2026-09-01.

### Reglas de negocio

- Una persona no trabaja dos tareas a la vez: los segundos que ya reclamó una entrega anterior no se atribuyen a una tarea abierta. Si la tarea abierta contiene a otra, conserva las partes que nadie cubrió.
- El alcance es plataforma (`source = 'supabase'`): la planilla registra `timestamp_start` real y sus claves son `memberId`.
- Los escalares efectivos se calculan en milisegundos (una cadena densa de entregas perdería minutos si se sumaran los tramos redondeados); el payload queda en segundos y puede diferir del escalar en decenas de segundos. Los totales se leen del escalar, nunca sumando el payload.
- La suma entre iniciativas de un día es la unión real: ningún minuto se cuenta dos veces.

---

## Feature: renombrar-iniciativas (2026-10-29)

**Qué resuelve**: las iniciativas de plataforma se mostraban con el `table_name` crudo (`iniciativas_1p_3if_1793276612181`) y no había forma de editarlo. El sync solo usa ese nombre al CREAR una iniciativa desconocida; después conserva `initiatives.name` (`supabase-sync.ts`, `resolvedName`), así que el rename persiste.

**Qué se implementó**:
1. `renameSupabaseInitiativeAction` (solo supervisor) con validación pura `normalizeInitiativeName` (`lib/domain/initiative-name.ts`): trim, espacios colapsados, 1–80 caracteres.
2. `updateInitiativeConfig` acepta `name` (misma vía que tolerancia/archivado; no pisa las otras columnas).
3. La fila de configuración de `/seguimiento` suma el campo **Nombre visible** al formulario que ya editaba el máximo tolerable.

### Reglas de negocio

- El nombre es solo de presentación: `schema_id` sigue siendo la identidad (APIs y joins).
- El rename aplica a `/seguimiento`, `/analytics` y `/pm/seguimiento` (se revalidan las tres).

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
