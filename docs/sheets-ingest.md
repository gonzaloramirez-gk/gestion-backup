# Push de planillas — POST /api/ingest/sheets

El proyecto Apps Script empuja las filas trabajadas de cada planilla sin
esperar el pull CSV. El pipeline es el MISMO que el del sync: mismas columnas y
mismos umbrales/ventanas, pero con INSERT y RECOMPUTE separados (migración 092)
— el push inserta y encola las fechas, y un drain del worker corre
`recomputeTaskSheetDates` por tarea. Ver "Push encola, el drain recalcula".

## Endpoint

`POST /api/ingest/sheets` · runtime nodejs · `force-dynamic`.

Auth: header `x-ingest-secret` igual a `SHEETS_INGEST_SECRET`
(comparación en tiempo constante; el secreto jamás se loguea ni vuelve en
respuestas). El proxy deja pasar `POST /api/ingest/sheets` sin sesión (sin 307 a `/login`): la ruta responde 401/403/200 JSON directo.

| Caso | Status |
|---|---|
| Sin header | 401 |
| Secreto inválido | 403 |
| `SHEETS_INGEST_SECRET` sin configurar | 500 (`Ingesta no configurada.`) |
| Shape inválido | 400 |
| `planilla` desconocida | 404 |
| Título ambiguo / archivada | 400 |
| Mail sin miembro mapeado | 200 con `omitidas` (lote parcial: inserta lo mapeado, omite el resto) |
| > 2000 filas | 413 (paginar) |
| OK | 200 `{ ok: true, insertadas, omitidas, fechasRecalculadas, colisiones, slotsReasignados }` |

Respuesta OK exacta: `{ ok: true, insertadas: number, omitidas: Array<{ mail: string, filas: number }>, fechasRecalculadas: string[], colisiones: number, slotsReasignados: number }`
(`omitidas` = mails sin miembro mapeado agrupados con su conteo de filas,
vacía cuando todo mapeó; `fechasRecalculadas` = fechas `YYYY-MM-DD` ordenadas
que se **encolaron** para el drain de recompute — desde la migración 092 el push
no recalcula, ver "Push encola, el drain recalcula" más abajo; vacía cuando el
lote no trajo nada nuevo; `colisiones`/`slotsReasignados` = filas que llegaron a
un slot ya ocupado por otro contenido, y cuántas de ellas consecaron un slot
libre. **Son la señal de salud del espejo**: si `slotsReasignados < colisiones`
alguna fila NO entró y el origen NO debe darla por consumida).

## Body

```json
{
  "planilla": "M6",
  "desdeFila": 2,
  "hastaFila": 3,
  "filas": [
    {
      "mail": "juan.perez@empresa.com",
      "inicio": "2026-09-15 09:00:00",
      "fin": "2026-09-15 09:05:00",
      "iniciativa": "M6",
      "intento": 1,
      "extras": { "FINAL_RESULT": "Hard_match", "GLOBAL_USER_PRODUCT_ID": "U5099854836" }
    },
    {
      "mail": "Juan Perez",
      "inicio": "2026-09-15 09:20:00",
      "fin": "2026-09-15 09:25:00",
      "extras": { "FINAL_RESULT": "Soft_match" }
    }
  ],
  "resumen": { "origen": "apps-script", "hoja": "M6!A2:G" }
}
```

Reglas:

- `planilla`: id de la tarea o título exacto (case-insensitive). Varios títulos
  iguales → 400 (usar el id). Archivada → 400.
- `desdeFila`/`hastaFila` (opcionales, enteros ≥ 1): si vienen ambos y el lote
  NO trae `fila`, `filas.length` debe ser `hastaFila − desdeFila + 1` (detecta
  truncados). Definen el `sort_order` base (`desdeFila + índice`).
- `fila` por fila (opcional, entero ≥ 1): número de fila REAL en el espejo.
  Aditivo y backward compatible — sin él, el `sort_order` sale del offset de
  página como siempre. Sirve para mandar páginas NO contiguas (el origen puede
  agrupar filas dispersas del espejo en un solo POST) y es lo que hace el slot
  correcto aunque dos páginas compartan `desdeFila`. Cuando el lote trae
  `fila`, se saltea el chequeo de contigüidad del rango.
- `filas`: 0–2000. Vacío → `200 { ok: true, insertadas: 0, omitidas: [], fechasRecalculadas: [] }`.
- `mail`: identificador del operador (email o nombre de la planilla).
- `inicio`/`fin`: `"YYYY-MM-DD HH:MM:SS"` (fecha calendario real), mismo día
  los dos. `fin <= inicio` se acepta con `elapsed` null (igual que el CSV).
- `iniciativa`/`intento` (opcionales): solo auditoría, van a `detail_json`.
- `extras` (opcional): objeto plano (máx. 20 claves, valores
  string/número/booleano/null, sin anidados). Claves con columna propia van a
  su columna; el resto va a `detail_json`.
- `resumen` (opcional): observabilidad del origen, se ignora.
- Reenvíos byte-idénticos no duplican (dedupe por contenido de
  `insertSheetRows`): si cambia cualquier campo se considera fila nueva.

## Mapeo fila push → `task_sheet_rows` (sin reinventar columnas)

| Campo push | Columna | Regla (misma que el parseo CSV de hoy) |
|---|---|---|
| `planilla` | `task_id` | id o título exacto de `tasks` |
| `mail` | `member_id` | alias manual `task_sheet_members.sheet_user` (trim + lowercase) gana; si no, auto-match global `normalizePersonName(mail)` → `getMemberByPersonGlobal` (exactamente 1) con la misma regla del sync; el link auto-creado se persiste. Sin match → la fila se omite y el mail se agrupa en `omitidas` (200, lote parcial) |
| `inicio` (fecha) | `date` | `YYYY-MM-DD` de `inicio`; anterior a `SYNC_FROM_DATE` (2026-08-13) se omite (histórico sellado, igual que el sync) |
| `extras.FINAL_RESULT` / `DECISION` / `RESULTADO_*` / `result` | `result` | mismo `classifyResult` del CSV; ausente → `"done"` (el push ya aplica el gate de estado en origen); `"omitted"` descarta la fila entera |
| `inicio` | `timestamp_start` | mismo `normalizeTimestamp(inicio, date)` |
| `fin` | `timestamp_end` | mismo `normalizeTimestamp(fin, date)` |
| `inicio`+`fin` | `elapsed_seconds` | mismo `parseElapsed` (null si no positivo) |
| `fila` ?? `desdeFila + índice` | `sort_order` | slot físico de la fila: el `fila` real del espejo si viene, si no el offset de página (el CSV usa nº de fila ×10) |
| `iniciativa` + `intento` + resto de `extras` | `detail_json` | JSON determinista (claves ordenadas); `detail` de extras va como `detail` |
| `extras.OFFERING_ATT_VALOR_DECISION` / `offering` | `offering_att_valor_decision` | mismo alias del CSV |
| `extras.RIVAL_ATT_VALOR_DECISION` / `rival` | `rival_att_valor_decision` | mismo alias del CSV |
| `extras.GLOBAL_USER_PRODUCT_ID` / `PRODUCT_ID` | `product_id` | gate de duplicados del origen: misma clave que el sync (`member\|date\|product\|result`, + site en M6) — la 2ª copia del lote se ignora |
| `extras.SIT_SITE_ID` / `site` | — (solo gate) | en M6 (`isPerSiteCounting`, título "M6") la clave de duplicados suma el site, igual que el sync; no se persiste (igual que el CSV) |

Pipeline post-insert (desde la 092): el push **NO** recalcula — encola las
fechas tocadas en `task_recompute_queue` y las recalcula el drain del worker
(`drainRecomputeQueue`, un `recomputeTaskSheetDates` por tarea con la unión de
las fechas pendientes). El recompute es conteos por (miembro, fecha, resultado)
+ agregado `"done"`, elapsed, gaps (piso global 10 min, umbral por tarea si
mayor, remanente intra `net − M`, almuerzo 12:55–14:05 + breaks fijos
11:00–11:15/16:00–16:15 + reuniones restados) y `detectSheetGaps` best-effort
(in-app 10 min / Slack 20 min, inter e intra).

El push sí estampa `last_synced_at` e invalida el cache derivado. NO estampa
`task_sheet_derived.computed_at`: hasta que el drain corre, los stats de esas
fechas no existen, y marcar el payload como fresco lo serviría rancio. Sin sello
el render cae al recálculo completo y se auto-cura.

El hash CSV (`sheet_csv_hash`) NO se toca: el próximo tick pull con CSV idéntico
sigue siendo no-op.

## Paginado (contrato)

Máximo 2000 filas por request. Lotes mayores → `413` con mensaje que pide
paginar.

Apps Script pagina **por cantidad** (`*_BATCH_SIZE`, default 1000), no por
rangos contiguos: cada fila lleva su `fila` real del espejo, así que una página
puede mezclar filas dispersas y `desdeFila`/`hastaFila` quedan como min/max
informativos. Medido sobre un espejo de 10k filas (6.667 trabajadas): el
paging por runs contiguos daba **3.334 páginas**, el paging por cantidad da
**4**. Cada página es independiente e idempotente (mismo `fila` + mismo
contenido → el dedupe por contenido la colapsa a 0 inserts), así que un
reintento de página no duplica ni corrompe.

**ACK contractual**: el origen sólo guarda las claves de una página en su hoja
de estado cuando el servidor confirmó que la consumió (`GET /ingest/status?id=`
con `status: "done"`, o respuesta directa `200` con `ok: true`). Si el job queda
`error`, o el `result` reporta `colisiones > slotsReasignados`, la página NO se
marca y se reintenta el próximo tick. Esto importaba: antes se marcaba al
`202`, así que una fila descartada por el server quedaba como enviada para
siempre.

## Rotar el secreto

1. Generar el nuevo valor (p. ej. `openssl rand -hex 32`).
2. Setear `SHEETS_INGEST_SECRET` en el server (Vercel → Environment Variables;
   VPS → `.env` + restart). Durante el cambio, los pushes con el secreto viejo
   reciben 403 — es la señal para confirmar el corte.
3. Compartir el nuevo secreto con el dueño del proyecto Apps Script **por canal
   seguro** (gestor de contraseñas o 1:1 cifrado; nunca por chat/email plano ni
   en el código del script commiteado — usar Propiedades del proyecto).
4. Actualizar la propiedad en Apps Script y mandar un lote de prueba (1 fila)
   para verificar `200`.
5. No hay ventana dual: el corte es atómico por deploy. Coordinar una pausa de
   envíos de ~2 min alrededor del cambio.

## Push delta M6 (mirror `Hoja 1` → push)

## Push Shipping (mirror `Hoja 1` → push)

Script: `apps-script/shipping-sync-and-push.gs` (mismo diseño unificado que
M6: un solo trigger `shippingSyncAndPush` cada 5 min — copia y, solo si
terminó OK, push sobre lo recién copiado; setup en `apps-script/README.md`,
propiedades con prefijo `SHIPPING_`, estado oculto propio
`_push_state_shipping`). Diferencias con M6, todas del lado de la forma de la
hoja (el contrato HTTP es el mismo):

- Sin columna de resultados: el `.gs` filtra por `IS_COMPLETED` verdadero y
  manda solo filas trabajadas; el server defaultea `result = "done"` cuando
  no vienen extras de resultado (verificado en `tests/shipping-push.test.ts`
  con 2 filas reales: 2 `done` con elapsed 40/58, reenvío idéntico → 0).
- Fecha + horas sueltas: `Fecha` (D/M/YYYY, ISO o Date) + `START_TIME` /
  `FINISH_TIME` como hora sola; el `.gs` las combina en
  `"YYYY-MM-DD HH:MM:SS"` (par same-day) y el server calcula `elapsed` del
  par como siempre. `TIME_PER_TASK` se ignora (no viaja, no entra al hash).
- Clave estable `LOWER(mail)|día|inicio|fin` + SHA-256 del contenido
  canónico (`TASK_ID` se ignora a propósito: la procedencia la da el slot
  posicional). Sin site-split ni gate de producto (sin producto).
- `planilla: "Shipping"` resuelve por título exacto (case-insensitive) vía
  `resolveIngestTask` — el mismo path que M6/1688, sin código extra de
  servidor (el push no necesitó ningún cambio: solo el `.gs`, docs y test).

Cutover igual que M6: verificar 2 ticks (push inserta, pull converge a lo
mismo si sigue activo) y recién entonces sumar `Shipping` a
`SHEET_PULL_DISABLED_TITLES` (o su id a `SHEET_PULL_DISABLED_IDS`).

Script: `apps-script/m6-sync-and-push.gs` (setup completo en
`apps-script/README.md`). UN solo trigger cada 5 min sobre `m6SyncAndPush`:
corre la copia y, SOLO si terminó OK, el push sobre lo recién copiado (así
es imposible leer a medio copiar). Lee `Hoja 1`, filtra
`TASK_STATUS` done/completed + `FECHA` == día de `TIMESTAMP_START` + par
same-day, clave estable `LOWER(mail)|día|producto|site|resultado-clasificado`,
hash SHA-256 vs hoja oculta `_push_state` (`key|hash`, creada una vez —
la ÚNICA escritura al spreadsheet, en hoja separada) y POSTea SOLO cambios,
cada fila con su `fila` real del espejo, agrupadas en páginas **por cantidad**
(≤ 2000) sin exigir contigüidad: así `sort_order` == nº de fila del mirror y
las filas dispersas no obligan a una página por bloque. Las claves se guardan en
`_push_state` sólo cuando el servidor confirmó el consumo.

Por qué el slot importa: `task_sheet_rows` tiene el UNIQUE posicional
`(task_id, member_id, date, sort_order)` (índice del 030; el del 041 añade
`result` pero convive con él y el del 030 manda). Desde la 092 el
`INSERT OR IGNORE` ya NO descarta la fila: si el slot está ocupado con otro
contenido se le reasigna el primer slot libre del grupo `(member, fecha)`
(`max(sort_order) + 1`, `+2`, …), y el resultado reporta `colisiones` /
`slotsReasignados`. El reenvío byte-idéntico sigue dando 0 insertadas (dedupe
por contenido) y la edición in-place entra como fila nueva, igual que un
re-pull CSV (append-only: la vieja no se actualiza ni se borra). Regla: jamás
renumerar 1..N filas dispersas.

Seguridad del polling de producción (intacto por diseño): el script solo lee
`Hoja 1` (la copia es otro archivo/trigger, sin modificar); `_push_state` no
la lee la copia, no sale en el export CSV y no la ve el endpoint; el pipeline
del server es el mismo del CSV (`insertSheetRows` + `recomputeTaskSheetDates`,
que ahora corre el drain sobre las fechas encoladas, sin tocar
`sheet_csv_hash` — el próximo pull idéntico sigue no-op). Fallo del push =
"llega por el próximo pull", nunca corrupción.

## Push encola, el drain recalcula (migración 092)

Desde 2026-10-01 el push **no recalcula**: inserta y encola las fechas tocadas
en `task_recompute_queue`. El drain del worker (`drainRecomputeQueue`, una
vez por tick de `INGEST_POLL_MS`) agrupa por tarea y corre UN
`recomputeTaskSheetDates` con la unión de las fechas pendientes.

Por qué: el lock por planilla de `ingest_jobs` deja un solo job `running` en
toda la flota, así que recalcular dentro del push ataba el throughput de M6 a
la duración de UN recompute (medido: 1.800 jobs en 9 h, o sea un job cada 16 s;
un job colgado frozeó la planilla 27+ min con 80 encolados y 0 procesados, y la
UI reportó "1 hora de inactividad" a gente que sí había trabajado). Insert es
de milisegundos y queda cubierto por el lock; recalcular corre coalescido
(~10–20 recomputes/día en vez de ~1.800).

Consecuencias observables:

- `fechasRecalculadas` = fechas **encoladas**, no ya recalculadas. Los stats
  aparecen uno a un drain de distancia (~15 s).
- El push NO estampa `task_sheet_derived.computed_at` cuando cambia algo: los
  stats de esas fechas todavía no están listos y estampar el payload lo
  serviría rancio. Sin sello, el render cae al recálculo completo y se auto-cura
  si el drain no llegara a correr.
- Una fecha reencolada durante su propio recompute no se pierde: el drain borra
  sólo las fechas del lote que terminó de procesar (PK `(task_id, date)`).
- `/health` expone `pendingOldestAgeSeconds`, `jobsColgados` y, por planilla,
  `lagSeconds` (ahora − última fila de hoy) + `dirtyDates` (fechas encoladas).

Prueba local (solo DBs temporales, cero writes a `data/tracker.db`):
`tests/m6-mirror-push-parity.test.ts` (paridad filas+stats CSV↔push+drain,
guards del push, delta/idempotencia con re-pull CSV en paralelo, duplicados
del origen, contraste de costo);
`tests/sheets-ingest-row-number.test.ts` (`fila` explícita: páginas no
contiguas, validación, mixto con/sin `fila`);
`tests/sheet-row-slot-collision.test.ts` (reasignación de slot, colisión
intra-lote, y lo que NO es colisión);
`tests/task-recompute-queue.test.ts` (cola idempotente + drain coalescido).
Costo medido por tick en fixture 10k: CSV-full baja+parsea 10000 filas
(874 KiB); push-delta manda 2 POSTs × 12 filas (2.1 KiB); tick estable sin
cambios: CSV re-descarga 10000 igual, push manda 0 POSTs.

## Push delta 1688 (mirror `Hoja 1` → push)

Script: `apps-script/mirror-push-1688.gs` (misma lógica que M6; setup en
`apps-script/README.md`, propiedades con prefijo `1688_`, estado oculto
propio `_push_state_1688` para no colisionar con `_push_state`).

- `planilla: "1688"` resuelve por título exacto (case-insensitive) vía
  `resolveIngestTask` — el mismo path que M6, sin código extra (verificado;
  la suite pushea por título, no por id).
- Sin site-split: `isPerSiteCounting` es solo M6 (título `"m6"`), así que
  para `1688` el gate de duplicados es `member|fecha|producto|resultado`
  (igual que el sync): mismo producto en dos sites con igual resultado
  cuenta UNA vez en ambos paths (probado CSV↔push). La key del push conserva
  el segmento site (paridad de código con M6) — el server lo ignora.
- Nuance heredado de M6 (documentado, no fixeado acá): el gate clásico del
  CSV no incluye el resultado (`member|fecha|producto`) mientras el push sí
  lo suma (paridad Price Validation multi-resultado). Mismo producto con
  DISTINTO resultado en filas físicas distintas converge en CSV (2ª
  descartada) pero cuenta doble vía push — mismo comportamiento que M6 hoy;
  1688 trabaja un FINAL_RESULT por fila física, fuera de ese caso.
- Extras 1688 → columnas (sin cambios de server, verificado):
  `DETAIL` → `detail_json.detail` (misma columna del CSV),
  `OFFERING_ATT_VALOR_DECISION` / `RIVAL_ATT_VALOR_DECISION` → sus columnas,
  resto `MSO_*` / `OFFERING_*` → resto de `detail_json`. El push es más rico
  en `detail_json` que el CSV a propósito (el CSV solo persiste DETAIL);
  filas+stats idénticos (probado). Headers `STATUS` / `USER_ID` / `TIM_DAY`
  resuelven en ambos paths (aliases + lookup del `.gs`); `TIM_DAY` gana sobre
  `SEARCH_DATE` y acepta ISO y dd/mm/aaaa.

Prueba local (solo DBs temporales): `tests/mirror-push-1688-parity.test.ts`
(4: paridad filas+stats con headers 1688 incl. `TIM_DAY` dd/mm/aaaa,
mapeo DETAIL/decisiones/contexto, guards del push, gate sin site-split en
ambos paths).

## Pull CSV desactivable por tarea (push-only M6, sin migración)

`isSheetPullDisabled(task)` (`lib/services/task-sheets.ts`, fuente única):
`SHEET_PULL_DISABLED_IDS` (coma-separado de task ids) o fallback
`SHEET_PULL_DISABLED_TITLES` (título exacto, coma-separado). `syncAllTaskSheets`
(worker + `GET /api/cron/sync`) saltea las listadas con log
`pull deshabilitado (push)` y `ok:true + skipped:true` (cuenta como skipped,
no failed). El sync manual (`syncTaskSheet` directo: botón "Sincronizar ahora",
alta/edición con hoja) IGNORA el flag a propósito (acción explícita = backfill).
Tests: `tests/sheet-pull-disabled.test.ts`.

## Cutover a push-only en prod (checklist)

Envs:

- Vercel (server): `SHEETS_INGEST_SECRET` (= secreto compartido con Apps Script;
  `TURSO_*` ya están) + redeploy.
- Worker/Dokploy: `SHEET_PULL_DISABLED_IDS=db3d3abc-2989-43ac-ba8e-2ced105df3f6`
  (solo M6; las otras 2 planillas siguen por pull).
- Apps Script prod: `M6_PUSH_URL=https://<prod-host>/api/ingest/sheets` (+ el
  secreto en Propiedades del proyecto, nunca en el código).

Orden:

1. Deploy del server con el endpoint + secreto (`SHEETS_INGEST_SECRET`).
2. Setear envs (Vercel + worker SIN activar aún el disable en el worker).
3. Apuntar el script prod a `M6_PUSH_URL` y mandar 1 lote de prueba (200).
4. Verificar 2 ticks: push inserta y el pull aún converge (mismos stats).
5. Recién entonces setear `SHEET_PULL_DISABLED_IDS` en el worker (M6 queda
   push-only; el pull manual sigue disponible como backfill).

## Push IgnaWeb (Input → push, sin espejo)

Script: `apps-script/ignaweb-push.gs` (setup en `apps-script/README.md`). A
diferencia de M6/Shipping, **no hay copia ni espejo**: la hoja `Input` original
es el insumo y el script va container-bound a esa planilla. Empuja directo con
el mismo contrato HTTP (`POST /api/ingest/sheets`); **el server no necesita
ningún cambio** — `resolveIngestTask` resuelve `planilla` por id o título exacto
y el resto del pipeline es idéntico.

Forma distinta de la hoja:

- Cada fila es UNA tarea. Un usuario puede tener hasta 10 tareas por día (a
  veces menos); ~250 filas/día. No hay columna de resultado/estado.
- Columnas relevantes: usuario (`Users`), inicio (`TIMESTAMP_INIT`) y fin
  (`TIMESTAMP_FINISH`); `FECHA` es opcional. Nombres configurables por
  `IGNAWEB_COL_*`.
- Gate de fila trabajada: usuario no vacío + par inicio/fin same-day con
  `fin > inicio`, día ≥ `2026-08-13`. Sin extras de resultado → el server
  defaultea `result = "done"`; el server deriva `date` de `inicio`.
- Clave estable `LOWER(user)|día|inicio|fin` + SHA-256 del contenido; cada fila
  lleva su `fila` real de `Input` como `sort_order`.

**Sin producto, el gate de duplicados del origen NO colapsa** (verificado en
`lib/services/sheets-ingest.ts`): ese gate sólo aplica cuando la fila trae
`product_id` (misma clave `member|date|product|result`). IgnaWeb no manda
producto, así que las hasta-10 tareas del mismo usuario/día entran TODAS. Si en
el futuro se agregara una columna de producto, ese gate volvería a aplicar y
colapsaría filas del mismo usuario/día — no agregarla sin revisar esto.
