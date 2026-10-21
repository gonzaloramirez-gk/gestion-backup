# Feature: captcha-seguimiento

## Objective
Seguimiento simple de iniciativa captcha (sin baches) con icono robot al lado de guardias. Consume endpoint externo `GET https://tasks.joinvillecontrol.com/api/turker/completed` con session cookie manual diaria (usuario se loguea cada día). Worker polea cada 2 min. UI simple ordenada por células o todos, siempre filtrada por fecha.

## Decisions (usuario, 2026-10-07)
- Ingesta: opción A desde el worker (tick cada 10 min con el token del día) con fallback manual (subir JSON) cuando la sesión vence.
- Vista única PM + supervisores, como guardias: mismo contenido para ambos roles, robotito de icono que lleva a captcha y ahí toda la data.
- Token diario en `/profile` de supervisores: se carga al comienzo del día. Si no hay nada cargado, no se hace el tick. Cuando se carga por primera vez en el día, inicia el tick cada 10 minutos trayendo el JSON.
- Siempre cortar por fecha e insertar solo lo nuevo (dedupe por `id`), no lo que ya estaba: ahorra espacio y procesamiento.
- Alcance UI por ahora SOLO: hora de primer ingreso del día, ranking Completed por célula/todos, ranking Banned phone / Timed out, quienes no ingresaron en el día hasta el tick. Sin baches, sin timelines.
- Filtro: siempre por fecha (un día, default hoy). Vista: por célula o todos.
- Mapeo a célula: `completed_by` email contra roster existente (`people.google_email` / `members`), igual que seguimiento. No mapeados → "Sin célula".
- Timestamps del JSON son unix float en segundos (`created_at`, `claimed_at`, `completed_at`). Día = `completed_at` en ART; primera vez = min(`claimed_at`|`completed_at`) del usuario en el día.

## Scope (authorized)
- Tabla nueva `captcha_tasks` (aditiva, sin tocar `initiative_deliveries`): `id` PK, `phone_id`, `host`, `provider`, `completion_reason`, `completed_by`, `created_at`, `claimed_at`, `completed_at`, `art_date`, `fetched_at`.
- Vault mínimo en `/profile` (solo supervisor): campo token diario para los 2 `AWSELBAuthSessionCookie-*`, update manual al inicio del día. Sin token del día → sin tick. Primer cargado del día → inicia tick cada 10 min. Cron valida 401 → marca sesión vencida y frena reintentos (sin retry storm).
- Worker sync: mismo UA iPhone + referer del curl, jitter, backoff en 429, stop en 401, log de status. Un solo egress (el worker); el usuario no polea en paralelo. Ingesta con corte por fecha + dedupe por `id`: solo upsert de ids nuevos.
- UI única PM/supervisores (como `/guardias`) con icono robot (`Bot` lucide) junto a guardias (`components/layout/app-nav.tsx` `GUARDIAS_ITEM`): ruta `/captchas` con `?fecha=` + `?celula=` (celula o todos). KPIs + rankings + tabla tomaron/no tomaron. Charts con `recharts` existente.
- `completion_reason` confirmado con JSON real 2026-10-07 (1813 tasks, 78 usuarios): `solved`→Completed (1682), `timed_out`→Timed out (85), `phone_banned`→Banned phone (46); razones desconocidas se agrupan en "Otros".

## Constraints
- Secreto: cookies NUNCA en repo ni en logs. Solo vía UI supervisor o `.env.local` para prueba. No persistir el curl crudo.
- Plataforma ajena: polling cada 10 min es tasa baja, pero la sesión puede invalidarse si se usa desde 2 IPs a la vez. Mitigar: worker único, mismo UA, sin paralelismo, jitter ±60s, backoff. Si hay bloqueo, bajar a 30 min + aviso. Revisar ToS del proveedor.
- Un writer, single-thread. Commits work-unit en Conventional Commits. Tests del dominio en verde + `tsc`/`eslint` en tocados.
- Proporcionalidad: sin review pesada por checkbox; review del slice al cerrar.

## Tasks
- [x] T1 — Dominio + migración captcha (direct inline, ruta declarada: parsing puro + 1 DDL, sin research adicional)
  - Parser timestamps float→ISO/ART + `art_date`, clasificación `completion_reason` (solved/banned/timed_out/otros), agregados puros por usuario/día: primera vez, tomadas, completadas, tasa, tiempos espera/resolución/lead, por hora.
  - Migración aditiva `captcha_tasks` + repos upsert por `id`.
  - Aceptación: parser + agregados con tests para solved/banned/timed_out/desconocido y día ART borde.
  - Checks: `tests/captcha-*` nuevos en verde.
- [x] T2 — Worker tick cada 10 min + token en profile (delegated direct, dispara writer-trigger: 2+ archivos no triviales)
  - Token diario en `/profile` (supervisor-only, ver `app/profile/page.tsx` + `ProfileForm`): guarda los 2 cookies del día; sin token → sin tick; primer guardado del día → habilita tick. Cron 10 min (ver `vercel.json` crons) + fetch con headers del curl (UA iPhone, referer) + corte por fecha y dedupe por `id` (solo inserta nuevos) + manejo 401/429 con backoff y flag sesión vencida + fallback import manual JSON.
  - Aceptación: con cookie válida trae y hace upsert; con 401 marca vencida y no reintenta en loop; sin cookie no rompe la UI.
  - Checks: tests del sync con fetch mockeado (200/401/429) + doc de cómo pegar la cookie.
- [x] T3 — UI /captchas simple por célula/todos (delegated direct, dispara writer-trigger: page + componentes + nav)
  - Icono `Bot` junto a guardias en `app-nav.tsx`, ruta `/captchas?fecha=&celula=`, secciones: primera vez por usuario, ranking Completed (célula/todos), ranking Banned/Timed out, no ingresaron hasta el tick, Sin célula. Recharts existente.
  - Aceptación: con fecha siempre aplicada; orden por célula o todos; muestra las 4 datas pedidas sin baches.
  - Checks: render smoke + suite área verde, `tsc`/`eslint`.
- [ ] T4 — Verificación y cierre (direct inline, un batch de checks)
  - Suite tocada en verde + spot-check parent + next step.
  - Checks: `node --import tsx --test` área, `npx tsc --noEmit`, `npx eslint` tocados.

## Delivery
- Estrategia: `single-pr` por defecto salvo que el forecast supere ~400 líneas authored (se avisa antes del siguiente commit).
- Commits work-unit en rama de feature con tests al lado del comportamiento; push/PR/merge los decide el usuario.
- 2026-10-07 (pedido usuario): merge fast-forward de `feature/captcha-seguimiento` a `main` + push a `origin/main`. Las migraciones 098/099 aplican solas en el próximo boot (VPS y Vercel).

## Progress
- 2026-10-07: creado tras explore (recharts 3.8, app-nav GUARDIAS_ITEM, roster global). 5 decisiones registradas. Next: T1.
- 2026-10-07 (refino): vista única PM/supervisores como guardias, token diario en `/profile` supervisores, sin token no hay tick, primer cargado inicia tick 10 min, corte por fecha + solo nuevos por `id`.
- 2026-10-07 (cobertura, rama `feature/captcha-coverage`): captcha como fuente externa en seguimiento (`loadCaptchaWorkByPersonByDate` + merge en ambos loaders) con sesiones ≥10 min / puente ≤120s; display existente "Trabajó en Captcha" sin cambios de UI. Tests captcha 11/11 + cross-source/baches 66/66, `tsc`/`eslint` limpios.
- Riesgo: subagent delegado bloqueado (`permission.rejected`) en esta sesión — se sigue con degradación transparente: T1/T4 inline acotados, T2/T3 vía writer único cuando el runtime lo permita; sin continuar multi-file inline en silencio.
- 2026-10-21 (pedido usuario): "podemos hacer que para todo el tracker, la peticion del captcha sea cada 2 minutos?" — default de `CAPTCHA_SYNC_MINUTES` pasa de 10 a 2 (`captchaSyncIntervalMs` en `lib/domain/captcha.ts`) y el tick gana timer propio de 60s en `scripts/sync-worker.ts` (el loop general corre cada 5 min y no podía sostener 2 min). Override por env sigue disponible. Tests `tests/captcha-sync-cadence.test.ts`.
- 2026-10-21 (pedido usuario): backoff exponencial ante 429 de 2 a 10 min y vuelta a 2 (2→4→8→10→2…), tope configurable `CAPTCHA_BACKOFF_MAX_MINUTES` (default 10). El service devuelve `reason: "rate_limited"` para distinguirlo de un error de red; el primer tick OK resetea la racha.

## Verification evidence
- T1-dominio (2026-10-07, `feature/captcha-seguimiento`): `lib/domain/captcha.ts` + `tests/captcha-domain.test.ts` — `node --import tsx --test tests/captcha-domain.test.ts`: 5/5 pass. Pendiente T1-migración+repo (098 `captcha_tasks` + upsert por `id`).
- Revisión sync (2026-10-07, pedido usuario): todo el fetch externo vive en `lib/services/captcha-sync.ts` llamado solo desde `scripts/sync-worker.ts` (`runCaptchaSyncIfDue`); `vercel.json` sin crons, sin `app/api/cron/*`; Vercel (page/actions/profile) solo lee/escribe Turso. Fechas: `art_date` de `completed_at` (fallback `claimed_at`) vía `toArgDate` ART; duplicados imposibles por PK `id` + upsert. Suites captcha 9/9 + vecinas 41/41, `tsc`/`eslint` limpios.
- T1-cierre (2026-10-07): `098_captcha_tasks.sql` + `lib/db/repos/captcha-tasks.ts` + `scripts/import-captcha-json.ts` — import local `completed.json`: recibidas=1813 upserts=1813, día 2026-10-07 en_bd=1813, motivos solved=1682/timed_out=85/phone_banned=46. Commit work-unit.
- T3 (2026-10-07): icono `Bot` junto a guardias en `app-nav.tsx` (vista única PM+supervisores) + ruta `/captchas?fecha=&celula=` con KPIs, ranking Completed con primera vez ART y avatar, Banned/Timed out, no ingresaron hasta el tick y Sin célula. `tsc`/`eslint` limpios. Commit work-unit.
- T3-extra (2026-10-07): vínculo manual de Sin célula (`099_captcha_email_links` + `captcha-links.ts` + `actions` supervisor-only + `CaptchaLinkForm` con buscador) prevalece sobre el automático; charts pro con librería existente (área Completed por hora ART, funnel donut, top barras horizontal, espera/resolución medias, top host). Tests 7/7 + `tsc`/`eslint` limpios. Commit work-unit.
- T2+T3-refino (2026-10-07): supervisores al fondo (`splitCaptchaSupervisors` por personId/email canónico, ej. sofia.lobello) fuera de los rankings de célula; solo queda el gráfico Completed por hora ART y va abajo del todo; token diario en `/profile` supervisores (`saveCaptchaSessionAction` + estado del día) habilita el tick; worker `runCaptchaTick` + `GET /api/cron/captcha` + cron `*/10 * * * *` en `vercel.json` con upsert solo-nuevo. Tests 8/8 + `tsc`/`eslint` limpios. Commit work-unit.
- Corrección (2026-10-07, pedido usuario): Vercel no lleva nada — se revierte `app/api/cron/captcha` + `vercel.json` y el tick vive en `scripts/sync-worker.ts` (`runCaptchaSyncIfDue` cada `CAPTCHA_SYNC_MINUTES`, default 10, best-effort como planillas). Modal por usuario (`CaptchaUserDialog`): click en cualquier fila abre actividad del día con KPIs, ritmo por hora, barras espera-vs-resolución por tarea y tabla hora toma/completa. Commit work-unit.
- Refino modal (2026-10-07): ancho `max-w-4xl`, fuera el bloque por-tarea, ritmo en bloques de 30 min recortados a la ventana activa (`halfHourCaptchaCompleted`). Tests 9/9 + `tsc`/`eslint` limpios. Commit work-unit.
- Refino modal 2 (2026-10-07): ancho `max-w-6xl`, `cursor-pointer` en cada fila clickeable, fuera la lista tarea-por-tarea y adentro resumen compacto (jornada primera→última + mejor bloque, por host con barras, motivos con %). `tsc`/`eslint` limpios. Commit work-unit.
- Pendiente.

## Key decisions log
- Vault + cron (A) con fallback manual (B); C descartado por ahora.
- Día = `completed_at` ART; tick = momento de consulta para "no ingresaron".
