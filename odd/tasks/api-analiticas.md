# API de analíticas (solo lectura) — tiempos por usuario/célula/iniciativa

Objetivo: exponer la data de `/analytics` como API HTTP de solo lectura (GET), con token, rate limit, validación estricta y documentación. Branch `feat/api-analiticas` · Runner `node --import tsx --test` · Entrega: commits locales en la rama; push/merge = decisión del usuario.

## Specs

- **S1 (pedido, textual)**: "exponer una api de solo lectura / toda la data de /analytics / sobre los tiempos de actividad sobre los usuarios, celulas, iniciativas / que traiga Inicio Fin Días Bruto Bache Exceso Justificado Neto / es posible? necesito la documentacion de este endpoint y generle un token, rate limit y demas cosas de seguridad / debe de ser solo get y de facil lectura".
- **S2 — `GET /api/analytics/times`**: params espejo de la página (`desde`, `hasta`, `celula`, `foco`, `usuario`, `schema`, `task`). `foco=iniciativa` (default): filas por usuario con `inicio`/`fin` ("HH:MM" ART), `dias`, `brutoSegundos`, `bacheSegundos`, `excesoSegundos` (+ `excesoPorPeriodo`), `justificadoSegundos`, `pendienteSegundos`, `netoSegundos`; + `totales` y `serie` diaria. `foco=usuario`: filas por iniciativa (mismas columnas + `solapadoSegundos`) y totales con `brutoSumaSegundos`/`solapadoSegundos`. Misma matemática que /analytics (uniones efectivas 106, sin doble conteo). Default hoy; rango máx **92 días** (400 si excede). JSON en español, segundos enteros.
- **S3 — `GET /api/analytics/scope`**: actividad REAL del rango (espejo del selector inteligente): `iniciativas` (plataforma por `schema_id`, planilla por `taskId`, con nombre) y `usuarios` (memberId, nombre, célula). Permite descubrir qué consultar sin conocer catálogos internos.
- **S4 — Seguridad de token**: reusa los tokens de API de la casa (mismo sistema que `/api/feedback`): `scripts/create-api-token.ts` → sha256 persistido (el claro se muestra UNA vez), revocable sin redeploy (`revokeApiToken`). Acepta `Authorization: Bearer` o `x-api-token`; 401 fail-closed sin token / inválido / revocado; el token jamás se loguea ni aparece en respuestas.
- **S5 — Rate limit**: sliding window de la casa (`checkRateLimit`) en dos fases (patrón de `/api/feedback`): por IP ANTES de auth (protege el lookup del token) + por token DESPUÉS; default 60 req/min por instancia; 429 + `Retry-After`. Límite PER instancia (documentado; igual que el intake y el feedback de la casa).
- **S6 — Solo GET + validación**: únicamente handler GET (405 para el resto); `Cache-Control: no-store` en todas las respuestas; `runtime=nodejs`, `dynamic=force-dynamic`; fechas ISO validadas (400 en español), `foco` inválido 400, `schema`+`task` juntos 400, ninguno 400, usuario inexistente 404; 500 genérico sin stack (detalle solo al server log).
- **S7 — Documentación + token**: `docs/api-analytics.md` con contrato completo (auth, params, ejemplos de respuesta, errores, curl/PowerShell, creación/revocación de tokens, rate limit); token generado con el CLI contra la base local y entregado al usuario + paso documentado para producción (mismo script apuntando a Turso).
- **S8 — Tests**: surface completo — 503/401/429 del wrapper; 400s de validación; 404 usuario; 200 con shape exacto (mapeo HH:MM, segundos, español) en ambos focos; scope 200; POST no existe.

## Tasks

| ID | Tarea | Specs | Ruta | Estado |
|----|-------|-------|------|--------|
| T1 | Rama + este doc + mirror Engram | — | inline | ✅ |
| T2 | `lib/services/analytics-api.ts` (auth tokens de la casa + rate limit 2 fases + validación de rango) | S4, S5 | inline | ✅ |
| T3 | `app/api/analytics/times/route.ts` | S2, S6 | inline | ✅ |
| T4 | `app/api/analytics/scope/route.ts` | S3, S6 | inline | ✅ |
| T5 | `tests/analytics-api.test.ts` (19 tests) | S8 | inline | ✅ |
| T6 | `docs/api-analytics.md` + token (CLI, base local) + checks finales | S7 | inline | ✅ |

## Log

- L1 (2026-10-14, textual del usuario): "necesito lo siguiente / exponer una api de solo lectura / toda la data de /analytics / sobre los tiempos de actividad sobre los usuarios, celulas, iniciativas / que traiga Inicio Fin Días Bruto Bache Exceso Justificado Neto / es posible? necesito la documentacion de este endpoint y generle un token, rate limit y demas cosas de seguridad / debe de ser solo get y de facil lectura".
- L2 (2026-10-14, exploración): el service ya expone los agregados exactos (`getInitiativeTimes` → filas por usuario con `startSeconds/endSeconds/days/bruto/bache/exceso/justificado/pendiente/neto`; `getUserTimes` → filas por iniciativa + solapado; `getAnalyticsActivityScope` → actividad del rango sobre el agregado 106). Se reutilizan `checkRateLimit` (house) y el idiom timing-safe de `ingestSecretsEqual`. Decisión de superficie: 2 endpoints GET (`times` + `scope`), token por env (patrón `SHEETS_INGEST_SECRET`/`CRON_SECRET`), cap de rango 92 días (respuestas bounded sobre hrana — lección del incidente del 2026-10-13).
- L3 (2026-10-14, ejecución T2–T6): CAMBIO DE DISEÑO en la marcha — la exploración encontró el sistema de tokens DB-backed de la casa (`api-tokens` + `scripts/create-api-token.ts`, mismo que `/api/feedback`) y se reusó EN VEZ de una env propia: una sola fuente de la verdad para credenciales, hash sha256 en base (nada en claro), revocación sin redeploy. Implementados `lib/services/analytics-api.ts` (auth IP+token en dos fases, validación de rango ≤ 92 días, errores `{ok:false,error}` con no-store), `GET /api/analytics/times` (foco iniciativa/usuario, inferencia de foco, mapeo HH:MM + segundos español, totales + serie) y `GET /api/analytics/scope` (actividad con nombres, ids crudos pasables a times). Evidencia: suite nueva **19/19**; tsc de los archivos nuevos limpio (⚠️ los 2 errores de tsc del repo son de la base de la rama `ce549a1` — `tests/peopleforce-leave-cancellation.test.ts`, código de otra sesión, NO tocado) + eslint limpio. Token local generado: `gonza` (label "API analiticas"). Smoke live pendiente: no había dev server en :3000 al momento (los tests ejercitan los handlers contra DB real).
