# Captcha público — endpoint en el tracker + dashboard Vite

Objetivo: exponer un `GET /api/public/captcha` de solo lectura (rankin top 10 global por completed + banned y los cuatro totales) y un dashboard liviano e independiente que lo consuma desde Cloudflare, sin compartir el tracker ni la base.
Rama `feat/captcha-public-api` · Runner `node --import tsx --test` · Entrega: commits en la rama; push/merge/deploy = decisión del usuario.

## Specs

- **S1 (textual del usuario)**: "es algo aparte, un proyecto de 0. De ultima del tracker exponemos un endpoint de consulta de captcha, asi de esta nueva app consultamos 1 vez cada 10 minutos de 9-18 de lunes a viernes y 9-13 sabado y domingo."
- **S2 (textual del usuario)**: "Solo ranking top 10 de todo el proyecto compeltted + banned. El total de tareas tomadas, total de compelted, total de banned total de time out."
- **S3 (textual del usuario)**: "Si, algo seguro facil" → el endpoint exige secreto compartido (`CAPTCHA_PUBLIC_SECRET`), nunca queda abierto. Sin header: 401. Secreto inválido: 403. Variable ausente: 500 (fail-closed, nunca "pasa igual"). Comparación timing-safe de longitud constante, con rate limit por IP antes de comparar.
- **S4 (textual del usuario)**: "hace el proyeecto en el escritorio con vite super liviano que consulte al endpoint del tracker, capaz el endopoint del worker no?" → app Vite vanilla-TS en `C:\Users\Gonza\Desktop\captcha-dashboard`; el navegador NUNCA ve el secreto: solo llama a `/api/stats` del Worker, y el Worker es el único que habla con el tracker.
- **S5 (plataforma)**: hosting Cloudflare Workers free (100.000 requests/día, sin restricción comercial, sin tarjeta). Vercel Hobby queda descartado: su doc restringe el plan a uso "non-commercial, personal" y esto es un dashboard interno de la empresa.

### Contrato de la respuesta

```json
{
  "generatedAt": "2026-10-22T15:04:05.000Z",
  "totals": { "taken": 0, "completed": 0, "banned": 0, "timedOut": 0 },
  "ranking": [{ "name": "Sofia Mercuri", "completed": 0, "banned": 0, "total": 0 }]
}
```

- `taken` = filas con `completed_by` no vacío (misma definición que `aggregateCaptchaUserDay`).
- `completed` = `solved`; `banned` = contiene `bann`; `timedOut` = `timed_out`/`timed-out`/`timeout` (misma clasificación que `classifyCaptchaReason`).
- `ranking`: top 10 por `completed + banned` desc, desempate por nombre (`localeCompare es`). Se excluyen las filas con `completed + banned === 0`: alguien que solo tuvo timeouts no entra a un ranking de productividad.
- `name` = parte local del email sin dominio (`sofia.mercuri` → `Sofia Mercuri`), para no publicar direcciones corporativas en una pantalla compartida.

### Fuera de alcance (explícito)

- No hay tabla de rollup ni triggers: el endpoint agrega on-the-fly. Con 34.895 filas hoy (~3.6k/día) son ~48M filas leídas/mes a 10 min de cadencia, 10% del free de Turso. El techo llega cerca de las ~365k filas (~3 meses); el rollup se agrega después sin cambiar el contrato.
- No se toca el dashboard interno `/captchas` ni sus lecturas.

## Tasks

| ID | Tarea | Specs | Ruta | Estado |
|----|-------|-------|------|--------|
| T1 | Rama + este doc | — | inline | ✅ |
| T2 | `lib/domain/captcha-public.ts` (transform puro) + tests RED→GREEN | S2, S3 | inline | ✅ |
| T3 | `lib/services/captcha-public.ts` + `app/api/public/captcha/route.ts` + `proxy.ts` + `CAPTCHA_PUBLIC_SECRET` | S1, S3 | inline | ✅ |
| T4 | Proyecto Vite en el escritorio + Worker de Cloudflare + config | S1, S4, S5 | inline | ✅ |
| T5 | Verificación: tests, typecheck, build de Vite, verifier independiente | S1–S5 | verifier | ✅ |
## Log

- **L1 (pedido original, textual)**: "Es posible desplegar un proyecto super sencillo, que lea la bd cada 5 tiempo y arme solo la vista de /captcha? Crearia en turso un usuario only read, asi puedo pasar ese dashboard. Solo ranking top 10 de todo el proyecto compeltted + banned. El total de tareas tomadas, total de compelted, total de banned total de time out"
- **L2 (textual)**: "es algo aparte, un proyecto de 0. De ultima del tracker exponemos un endpoint de consulta de captcha, asi de esta nueva app consultamos 1 vez cada 10 minutos de 9-18 de lunes a viernes y 9-13 sabado y domingo. lo veo mas facil"
- **L3 (textual)**: "en que plataforma lo monto para que sea 100% gratuito, netlifly capaz no? vercel free? ALGO GRATIS LIVIANO Y FACIL DE VEER"
- **L4 (textual)**: "Si, algo seguro facil y luego hace el proyeecto en el escritorio con vite super liviano que consulte al endpoint del tracker, capaz el endopoint del worker no?"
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

