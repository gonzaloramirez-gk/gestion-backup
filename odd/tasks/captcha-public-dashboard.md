# Captcha público — endpoint en el tracker + dashboard Vite

Objetivo: exponer un `GET /api/public/captcha` de solo lectura (rankin top 10 por completed + banned y los cuatro totales del rango visible, default hoy) y un dashboard liviano e independiente que lo consuma desde Cloudflare, sin compartir el tracker ni la base.
Rama `feat/captcha-public-api` · Runner `node --import tsx --test` · Entrega: commits en la rama; push/merge/deploy = decisión del usuario.

## Specs

- **S1 (textual del usuario)**: "es algo aparte, un proyecto de 0. De ultima del tracker exponemos un endpoint de consulta de captcha, asi de esta nueva app consultamos 1 vez cada 10 minutos de 9-18 de lunes a viernes y 9-13 sabado y domingo."
- **S2 (textual del usuario)**: "Solo ranking top 10 de todo el proyecto compeltted + banned. El total de tareas tomadas, total de compelted, total de banned total de time out." **Reformulado por L5**: el ranking y los cuatro totales se calculan sobre el rango visible, que por defecto es **hoy**.
- **S6 (textual del usuario, L5)**: "que por default tenga la vista del filtrado de hoy, solo si el usuario selecciona pone desde hasta". Default = hoy (un solo día, ART); `?desde=&hasta=` sólo cuando el usuario elige. Fecha mal formada, rango invertido o más largo que el tope → **400 con el motivo**, nunca un recorte ni un fallback silencioso a hoy.
- **S7 (textual del usuario, L5)**: "Que diga captcha Kelsoft" → el título de la página y el `<title>` dicen "Captcha Kelsoft".
- **S8 (textual del usuario, L5)**: "audita que las peticiones al worker sean livianas, traiga solo esa data y no tenga bugs" → el Worker reenvía **sólo** `desde`/`hasta` validados, descarta cualquier otro parámetro, no reenvía cookies ni headers del navegador, manda el secreto en header y nunca en la URL, y devuelve el body del tracker tal cual. Cache en memoria **por rango** (hoy y un rango no se mezclan), nunca cachea errores.
- **S9 (textual del usuario, L6)**: "a ver entonces solo worker vps. con secreto" → el endpoint de producción vive en el **worker del VPS**, no en Vercel: `GET /captcha/stats` en el `node:http` de `ingest-intake.ts` (público `<host>/captcha/stats`: Dokploy mapea `/` → 3001 sin recortar prefijo), mismo `CAPTCHA_PUBLIC_SECRET` y el **mismo núcleo** que la ruta de Next (`respondCaptchaPublic`). Dos copias del mismo contrato es cómo terminan divergiendo. La ruta de Vercel se conserva como fallback: ya está testeada y no cuesta nada.
- **S10 (textual del usuario, L6)**: "dame el paso a paso para desplegar en cloduflare" → el dashboard se publica en Cloudflare Workers free y el Worker es el único que conoce el secreto; apunta al endpoint del VPS.
- **S3 (textual del usuario)**: "Si, algo seguro facil" → el endpoint exige secreto compartido (`CAPTCHA_PUBLIC_SECRET`), nunca queda abierto. Sin header: 401. Secreto inválido: 403. Variable ausente: 500 (fail-closed, nunca "pasa igual"). Comparación timing-safe de longitud constante, con rate limit por IP antes de comparar.
- **S4 (textual del usuario)**: "hace el proyeecto en el escritorio con vite super liviano que consulte al endpoint del tracker, capaz el endopoint del worker no?" → app Vite vanilla-TS en `C:\Users\Gonza\Desktop\captcha-dashboard`; el navegador NUNCA ve el secreto: solo llama a `/api/stats` del Worker, y el Worker es el único que habla con el tracker.
- **S5 (plataforma)**: hosting Cloudflare Workers free (100.000 requests/día, sin restricción comercial, sin tarjeta). Vercel Hobby queda descartado: su doc restringe el plan a uso "non-commercial, personal" y esto es un dashboard interno de la empresa.

### Contrato de la respuesta

```json
{
  "generatedAt": "2026-10-22T15:04:05.000Z",
  "range": { "desde": "2026-10-22", "hasta": "2026-10-22" },
  "totals": { "taken": 0, "completed": 0, "banned": 0, "timedOut": 0 },
  "ranking": [{ "name": "Sofia Mercuri", "completed": 0, "banned": 0, "total": 0 }]
}
```

- `range` = rango resuelto por el servidor (siempre presente, también en el default). Un solo parámetro suelto resuelve ese día; sin parámetros, hoy.
- `taken` = filas del rango con `completed_by` no vacío (misma definición que `aggregateCaptchaUserDay`).
- `completed` = `solved`; `banned` = contiene `bann`; `timedOut` = `timed_out`/`timed-out`/`timeout` (misma clasificación que `classifyCaptchaReason`).
- `ranking`: top 10 del rango por `completed + banned` desc, desempate por nombre (`localeCompare es`). Se excluyen las filas con `completed + banned === 0`: alguien que solo tuvo timeouts no entra a un ranking de productividad.
- `name` = parte local del email sin dominio (`sofia.mercuri` → `Sofia Mercuri`), para no publicar direcciones corporativas en una pantalla compartida.

### Tope de rango y por qué 31 días

Se reusa `SEGUIMIENTO_RANGE_MAX_DAYS` (31), el mismo tope que el resto del tracker. No es arbitrario: el endpoint agrega on-the-fly, y un rango de 31 días son ~111k filas leídas por consulta; a 10 minutos de cadencia (1.378 consultas/mes) da ~153M filas/mes, 31% del free de Turso. Con 92 días (el tope de `/api/analytics`) serían ~456M/mes, el 91% del free para un solo espectador.

### Fuera de alcance (explícito)

- No hay tabla de rollup ni triggers: el endpoint agrega on-the-fly. Con el default de **un día** (~3.6k filas) son ~5M filas leídas/mes a 10 min de cadencia, 1% del free de Turso. El peor caso es un rango de 31 días sostenido (ver arriba, ~153M/mes). El rollup se agrega después sin cambiar el contrato.
- No hay vista all-time: el rango es obligatorio por diseño (default hoy).
- No se toca el dashboard interno `/captchas` ni sus lecturas.

## Tasks

| ID | Tarea | Specs | Ruta | Estado |
|----|-------|-------|------|--------|
| T1 | Rama + este doc | — | inline | ✅ |
| T2 | `lib/domain/captcha-public.ts` (transform puro) + tests RED→GREEN | S2, S3 | inline | ✅ |
| T3 | `lib/services/captcha-public.ts` + `app/api/public/captcha/route.ts` + `proxy.ts` + `CAPTCHA_PUBLIC_SECRET` | S1, S3 | inline | ✅ |
| T4 | Proyecto Vite en el escritorio + Worker de Cloudflare + config | S1, S4, S5 | inline | ✅ |
| T5 | Verificación: tests, typecheck, build de Vite, verifier independiente | S1–S5 | verifier | ✅ |
| T6 | Rango `?desde=&hasta=` con default hoy y rechazo 400 de rangos inválidos (reabre T2/T3 por L5) | S2, S6 | inline | ✅ |
| T7 | Título "Captcha Kelsoft" + filtro de fechas en la UI + auditoría y tests del Worker | S7, S8 | inline | ✅ |
| T8 | Endpoint en el server del VPS con el núcleo compartido + tests HTTP del server | S9 | inline | ✅ |
## Log

- **L1 (pedido original, textual)**: "Es posible desplegar un proyecto super sencillo, que lea la bd cada 5 tiempo y arme solo la vista de /captcha? Crearia en turso un usuario only read, asi puedo pasar ese dashboard. Solo ranking top 10 de todo el proyecto compeltted + banned. El total de tareas tomadas, total de compelted, total de banned total de time out"
- **L2 (textual)**: "es algo aparte, un proyecto de 0. De ultima del tracker exponemos un endpoint de consulta de captcha, asi de esta nueva app consultamos 1 vez cada 10 minutos de 9-18 de lunes a viernes y 9-13 sabado y domingo. lo veo mas facil"
- **L3 (textual)**: "en que plataforma lo monto para que sea 100% gratuito, netlifly capaz no? vercel free? ALGO GRATIS LIVIANO Y FACIL DE VEER"
- **L4 (textual)**: "Si, algo seguro facil y luego hace el proyeecto en el escritorio con vite super liviano que consulte al endpoint del tracker, capaz el endopoint del worker no?"
- **L5 (textual, cambio de requisito)**: "que por default tenga la vista del filtrado de hoy, solo si el usuario selecciona pone desde hasta / Que diga captcha Kelsoft. audita que las peticiones al worker sean livianas, traiga solo esa data y no tenga bugs"
- **Decisión (L5)**: el ranking pasa a estar acotado al rango visible; el default es hoy. El "top 10 de todo el proyecto" de L1/L2 queda **superseded**: ya no hay vista all-time. Si se quiere de vuelta, hace falta un botón "Todo" explícito (no se inventó).
- **Decisión (tope)**: 31 días, reusando `SEGUIMIENTO_RANGE_MAX_DAYS`. Con 92 días el peor caso consumiría el 91% del free de Turso para un solo espectador.

### Evidencia de verificación (T6/T7)

- `node --import tsx --test --test-force-exit tests/captcha-public.test.ts tests/captcha-public-route.test.ts` → **36/36 pass**. `npx tsc --noEmit` limpio.
- `npm test` en el dashboard (worker.test.js) → **16/16 pass**. `npm run build` → 3.97 kB de JS (gzip 1.78 kB).
- En vivo, default sin parámetros: `range {desde: 2026-10-22, hasta: 2026-10-22}`, totales en 0 (la base local no tiene filas de hoy: el último tick fue el 20/10).
- En vivo, `?desde=2026-10-20&hasta=2026-10-20`: `taken 3682, completed 2463, banned 1077, timedOut 142` y top 10 real. El dashboard lo muestra idéntico en pantalla, título "Captcha Kelsoft", encabezado de rango "20/10", sin errores de consola.
- Rechazos 400 verificados: fecha mal formada (`Parámetro 'desde' inválido`), rango invertido (`desde es posterior a hasta`), rango de 61 días (`máximo 31 días (pedidos 61)`).

### Bugs encontrados y corregidos en esta ronda

1. **`hasta` solo, sin `desde`, resolvía invertido.** `desde` caía a hoy y `hasta` al día elegido → 400 espurio. Lo cazó un test propio antes de llegar a producción; corregido a `desde = desde || hasta || hoy`.
2. **El proxy de Vite borraba el query string.** `rewrite: () => "/api/public/captcha"` devolvía una ruta fija, así que en desarrollo el filtro de fechas quedaba muerto aunque el Worker de producción sí lo respeta: `?desde=2026-10-20` devolvía el rango de hoy. Corregido a `rewrite: (path) => path.replace(...)`, que conserva la query.
3. **La cache del Worker era de una sola entrada.** Con el filtro de fechas, un pedido de hoy podía devolver el rango cacheado antes. Ahora la clave del cache es la query saneada y hay un tope de 8 entradas. Pineado por test.

### Verificación independiente (ronda L5) — sin blockers

Verifier independiente sobre `git diff b89fd6b..HEAD` + el proyecto del escritorio. Veredicto: **S1–S8 met, ningún blocker**. Confirmó además, con sondas propias: el default es ART y no UTC (un instante `2026-10-23T01:30Z` formatea como `2026-10-22`), el 400 de rango va **después** del auth (sin header → 401, secreto inválido → 403, nunca 400), la inyección por `desde` se rechaza por `isISODate` y la SQL está parametrizada, y el Worker no reenvía cookies ni headers del navegador. Adoptó sus sondas como tests: `tests/captcha-public-range-boundary.test.ts` (bordes 31/32 con cambios de mes, año y bisiesto + orden de gates + inyección) y 3 casos más en `worker.test.js`.

- `node --import tsx --test --test-force-exit tests/captcha-public*.test.ts` → **50/50 pass**.
- `npm test` (dashboard) → **19/19 pass**.

Advisories aceptados sin cambio: el `DATE_RE` del Worker acepta fechas imposibles y las reenvía (el tracker las rechaza con 400 y no se cachean — la autoridad es del tracker); el arranque del cliente manda `?desde=hoy&hasta=hoy` explícito en vez de depender del default del servidor (mismo resultado).

### Ronda L6 — el endpoint se muda al VPS (S9/S10)

- **L6 (textual, decisión de arquitectura)**: "a ver entonces solo worker vps. con secreto y dame el paso a paso para desplegar en cloduflare"
- **Por qué**: el worker del VPS ya expone HTTP público (`Dockerfile.worker` hace `EXPOSE 3001`; `startIngestServer` tiene `/health`, `/ingest/sheets`, `/ingest/status`) y ya tiene la conexión a Turso, sin cold start. El endpoint no necesitaba Vercel.
- **Implementación**: `respondCaptchaPublic` en `lib/services/captcha-public.ts` es el núcleo HTTP-agnóstico (auth + rango + payload). Lo consumen dos transportes: `app/api/public/captcha/route.ts` (Next, fallback) y `handleCaptchaStats` en `lib/services/ingest-intake.ts` (VPS, producción). El rate limit queda en cada transporte.
- **Ruta pública**: `<host>/captcha/stats`, **sin** `/api`. Verificado contra el host real: `/health` responde 200 y `/api/health` 404, o sea que el proxy de Dokploy (Path `/` → puerto 3001) mapea el path tal cual. El supuesto inicial de que recortaba `/api` era falso; el test lo deja pineado (`/api/captcha/stats` → 404).
- **Tests**: `tests/captcha-public-vps.test.ts` arranca el `node:http` real en puerto efímero y le pega por HTTP — 13 casos: 401/403/500/405, `x-api-token` repetido (Node lo une con `", "` → 403), Bearer válido, default hoy, rango explícito, 400 por tope, `no-store`, `/health` intacto, `/api/captcha/stats` inexistente en el server (el recorte es del proxy).
- **Riesgo operativo a confirmar**: el proxy inverso del VPS tiene que enrutar `/api/captcha/stats` al puerto 3001. Si tiene una regla explícita sólo para `/api/ingest/*`, la ruta nueva da 404 hasta agregarla.
- **Decisión (plataforma)**: Cloudflare Workers free. Vercel Hobby descartado por contrato (non-commercial only, `vercel.com/docs/plans/hobby`). Netlify free pasó a créditos (300/mes, deploy de producción = 15).
- **Decisión (seguridad)**: token read-only de Turso descartado. Exponía toda la base, incluidas `users.password_hash` y las cookies del proveedor en claro en `captcha_sync_state`. El endpoint del tracker acota el problema a un solo SELECT.
- **Decisión (costo)**: sin rollup por ahora; se agrega cuando la tabla se acerque a las 365k filas, sin tocar el contrato.

### Evidencia de verificación (T5)

- `node --import tsx --test tests/captcha-public.test.ts tests/captcha-public-route.test.ts` → **20/20 pass**.
- `npx tsc --noEmit` (tracker) → sin errores. `npm run build` (dashboard) → `dist/` con **3.25 kB de JS** (gzip 1.47 kB), sin el secreto ni `x-api-token` en el bundle.
- Endpoint en vivo (`http://localhost:3000/api/public/captcha`): sin header → **401**; `x-api-token: malo` → **403**; header duplicado → **403**; `Authorization: Bearer` vacío → **401**; `POST` → **405**; secreto válido → **200** con `totals {taken: 34895, completed: 28472, banned: 4927, timedOut: 1496}` y exactamente 10 entradas de ranking. `34895 = 28472 + 4927 + 1496` (sin `other`).
- Dashboard en vivo (`http://localhost:5173`): renderiza los 4 KPI y el top 10, sin errores de consola, badge "En vivo", pie "Actualizado HH:MM ART". Proxy de Vite → 200 con el mismo JSON.
- Gates preexistentes sin cookie, sin regresión: `/api/analytics/daily` 401, `/captchas` 307→/login, `/api/session-status` 200, `/api/notifications` 307, `POST /api/feedback` 401, `/api/public/captchaX` 307.
- Suite completa: 2374 tests, 2367 pass, **5 fail**. Los 4 archivos que fallan (`employee-late-warning-safety`, `initiative-times-service` ×2 por el campo `pausasSeconds`, `slack-notifications`, `task-sheets-repair-convergence`) fallan **igual con los cambios stasheados** (baseline `main`: 34/39 en esos archivos) → preexistentes, ajenos a esta feature.

### Blocker encontrado por el verifier independiente y corregido

`app/api/public/captcha/route.ts` respondía `Cache-Control: public, s-maxage=600, stale-while-revalidate=60`. El CDN de Vercel cachea las respuestas de Function con `s-maxage` usando la URL (y `Vary`) como clave, y `x-api-token` no participa: el 200 autenticado quedaba servido a cualquiera que pegara sin header, sin correr nunca el chequeo del secreto. Contradecía S3 ("nunca queda abierto") y era una desviación solitaria del contrato de las rutas hermanas (`/api/analytics/*` usa `no-store`). **Corregido a `no-store`** y pineado por el test `la respuesta autenticada no puede quedar en un cache compartido (S3)`.

### Advisories aceptados (sin cambio)

- Precedencia `Authorization: Bearer` sobre `x-api-token`: falla cerrado (403) y replica el criterio de `authenticateApiToken`. Si un proxy corporativo inyecta `Authorization`, molesta pero no abre nada.
- El dummy de comparación de longitud distinta usa `max(a, b)`, así que el tiempo depende del largo del secreto cuando el token es más corto. No explotable sobre red; idéntico a `ingestSecretsEqual`.
- `TRIM()` de SQLite no recorta tabs y `trim()` de JS sí. Sin divergencia real: `toRow` ya normaliza `completed_by` con `trim()` de JS antes de insertar.

