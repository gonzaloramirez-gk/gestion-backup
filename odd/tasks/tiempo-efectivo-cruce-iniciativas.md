# Tiempo efectivo entre iniciativas (clamp por actividad de la persona)

Objetivo: que `initiative_user_time_days` exponga un tiempo **efectivo** por
iniciativa que no cuente dos veces el mismo minuto cuando una tarea queda
abierta mientras la persona entrega en otra iniciativa.
Rama: `feat/tiempo-efectivo-cruce-iniciativas`. Runner: `npm test` (`node --test`).

## Specs

- **S1 — Clamp por última actividad.** El inicio de cada entrega de plataforma
  se recorta al fin de la última entrega de la MISMA persona en el día
  (cualquier iniciativa, incluida la propia) que terminó antes. Quote:
  "Clamp al último fin de actividad de la persona en el día (no "última entrega
  de otra iniciativa": usar todas, incluida la propia, es más simple y cubre
  también los huecos internos)." Si el recorte deja el tramo vacío, la entrega
  no aporta segundos. Cada entrega reclama solo los segundos que ninguna
  anterior reclamó: una tarea anidada conserva su prefijo libre.
- **S2 — Fusión en ms antes de redondear.** Los tramos efectivos se fusionan en
  milisegundos y recién después se convierten a segundos ART, para no dejar
  huecos de 1 s entre entregas contiguas. Quote: "Fusionar intervalos en ms
  antes de redondear, que arregla los huecos de 1 s."
- **S3 — Columnas nuevas, sin pisar las crudas.** `initiative_user_time_days`
  suma `effective_union_seconds`, `effective_intervals_json`,
  `net_effective_seconds`, `net_effective_intervals_json`. `union_seconds`,
  `intervals_json`, `net_seconds` y `net_intervals_json` conservan su semántica.
  Quote: "Columnas nuevas (`net_effective_seconds`,
  `net_effective_intervals_json`), no pisar `net_seconds`."
- **S4 — Invalidación cruzada.** Recalcular una iniciativa/día recalcula las
  filas efectivas de TODAS las iniciativas de esa persona/día. Quote: "Si llega
  una entrega en A, hay que recomputar las filas de B del mismo (persona, día).
  Sin eso el número depende del orden de sync."
- **S5 — Alcance plataforma (supuesto).** El clamp aplica solo a
  `source = 'supabase'`: la planilla ya registra `timestamp_start` real y sus
  claves de identidad son `memberId`, no username. Las filas de planilla dejan
  las columnas efectivas en NULL y los lectores caen a las crudas.
- **S6 — Población.** Backfill idempotente y reanudable desde 2026-09-01
  (`scripts/backfill-user-day-effective.ts`) más una pasada best-effort al
  final de `syncAllInitiatives` sobre las fechas tocadas.
- **S7 — Lector.** La vista por iniciativa de `/analytics`
  (`getInitiativeTimes`) usa efectivo con fallback a crudo cuando
  `net_effective_seconds IS NULL`.
- **S8 — Invariantes verificables.** Por (persona, día), Σ neto efectivo entre
  iniciativas = unión de los tramos efectivos (sin solape) y nunca supera la
  unión de las entregas ya deduplicadas. La unión efectiva puede quedar por
  encima de las **columnas crudas** por los huecos ≤1 s que absorbe la
  resolución del payload (hasta ~7 min en cadenas densas), y los escalares en ms
  pueden diferir del union del payload redondeado en decenas de segundos: los
  totales se leen del escalar, nunca sumando el payload. Caso auditado 20/10
  `ext_gusalced`, medido sobre el snapshot local: M6 11.185 + Search 1P 8.684 =
  19.869 s contra 26.842 crudos (−6.973 s ≈ 1 h 56).

## Tasks

- T1 [S1,S2,S8] Puros `foldEffectiveUserDayUnion` + fusión en ms, con tests
  RED→GREEN en `tests/user-day-time.test.ts` — inline — ✅ `72d7e89`
- T2 [S3,S4,S5,S6] Migración 116 + rollback + repo (`recomputeEffectiveUserDays`)
  + hooks de escritura + backfill — inline — ✅ `0d5aa73`
- T3 [S4] Test de integración: entrega en A recalcula efectivo de B — inline — ✅ `0d5aa73`
- T4 [S7] `getInitiativeTimes` lee efectivo con fallback + test — inline — ✅ `e49aadd`
- T5 [docs] `docs/architecture.md` + comentarios de migración/script — inline — ✅ (este commit)

## Log

- L1 (2026-10-29, pedido del usuario): "hacer 2 entonces" — ejecutar el punto 2
  del plan: un solo cambio de writer con clamp al último fin de actividad,
  fusión en ms, columnas nuevas, invalidación cruzada y backfill.
- L2 (2026-10-29, verificación previa): el reporte del IRM se confirmó contra
  `data/tracker.db`: el intervalo se deriva como `submitted_at − duration_seconds`
  (`lib/domain/seguimiento.ts:201`), la unión se agrupa solo por
  (día, iniciativa, usuario) (`lib/domain/user-day-time.ts:143`) y no hay clamp
  cruzado. Ejemplo 20/10 reproducible al segundo; la magnitud de octubre no se
  reprodujo (153 vs 334 días-persona) y queda pendiente del lado del IRM.
- L3 (2026-10-29, ejecución): T1–T5 cerradas. Evidencia: `tests/user-day-time`
  14/14, `tests/user-day-effective` 3/3, `tests/initiative-times-service` 10/10,
  `tsc --noEmit` limpio y eslint sin errores. Suite completa: 2.524/2.531; los 5
  rojos son preexistentes o flaky (en HEAD fallan captcha-public-vps, ingest-jobs
  y task-sheets-repair-convergence; captcha-public-route y slack-notifications
  pasan aislados con este cambio).
- L4 (2026-10-29, verificación end-to-end): backfill corrido sobre una copia del
  snapshot local (`data/tracker.db` → temporal) con la migración 116 aplicada.
  Caso 20/10 `ext_gusalced`: M6 11.170 → 11.185 y Search 1P 15.672 → 8.684;
  total 26.842 → 19.869 s (−6.973 s ≈ 1 h 56), consistente con el solape medido
  (6.995 s).
- L6 (2026-10-29, correcciones post-verificación): la verificación independiente
  encontró cuatro defectos que se corrigieron antes de cerrar:
  (a) el recorte "inicio = último fin" perdía el prefijo libre de una tarea que
  contiene a otra (138 persona-días, peor −1 h 50) → se pasó a reclamar solo los
  segundos no reclamados por entregas anteriores;
  (b) el dedupe se aplicaba a todo el lote del backfill (20 días) y colapsaba la
  misma tarea repetida en otro día → ahora es por (día, iniciativa, usuario);
  (c) los escalares sumaban tramos redondeados y perdían minutos en cadenas
  densas → se calculan en ms;
  (d) las ventanas de pausa se restaban en epoch ms contra segundos-del-día y no
  descontaban nada → se anclan al inicio del día ART. Test nuevo: 13.834 s de
  11:57:56 a 15:48:30 → neto 9.634.
  Además: `deleteInitiative` y `repairDirtyDeliveryProjection` recalculan el
  efectivo; si el recompute del batch falla, las columnas se limpian a NULL para
  que el backfill las repare.
- L7 (2026-10-29, recheck): sin blockers. A1–A5 corregidos y confirmados sobre
  una copia fresca del snapshot (columnas crudas con hash idéntico, 2.193
  persona-días con Σ efectivo = unión de sus tramos, peor −0,014 s). Residuos
  aceptados y documentados: la absorción de huecos ≤1 s puede dejar el efectivo
  por encima de las columnas crudas (+432 s en el peor caso denso) y el escalar
  en ms puede diferir del union del payload redondeado (máx. 56 s, sin lector
  actual).
- L5 (2026-10-29, pendiente operativo): correr
  `npm run backfill:user-day-effective` en prod; el IRM cambia su lectura de
  `net_seconds` a `net_effective_seconds`. La planilla queda en fallback crudo
  (S5).
