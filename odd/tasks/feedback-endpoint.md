# Feature: feedback-endpoint — endpoint externo para crear feedback

## Objective
Endpoint HTTP para que supervisores externos creen feedback (tracking records) de sus usuarios, con el mismo contenido que ya se carga en `/tracking`.

## Decisions (usuario, 2026-10-06)
- **Varios supervisores**: token por supervisor; el endpoint resuelve el tenant (`user_id`) por el token.
- **Identificación del usuario**: por **email** corporativo → persona → member de ese tenant.
- **Payload**: todo como /tracking — comentario, fecha, evaluaciones por área y tareas vinculadas.
- **Generación de tokens**: **script de terminal** (sin UI).
- Idempotencia: propuesta por el orquestador, incluida (`Idempotency-Key`).

## Contexto técnico (verificado)
- Feedback = `tracking_records` (tenant = `user_id` del supervisor). `createTrackingRecord(userId, {memberId, contentHtml, recordDate?, evaluations?, tasks?})` en `lib/services/tracking.ts:169` ya valida/sanitiza (`normalizeContentHtml`, `normalizeEvaluations`, `computeRating`).
- `EVALUATION_AREAS` (lib/domain/tracking.ts) con scores 1–5.
- Email → persona: `getPersonByEmail(email)` (lib/db/repos/people.ts:43, case-insensitive sobre `people.google_email`).
- Miembro por (tenant, persona): `members` tiene UNIQUE parcial `(person_id, user_id)` (migración 027) → a lo sumo un member por persona por tenant.
- `getUserByUsername(username)` (lib/db/repos/users.ts:49) para el script.
- Patrón de endpoint server-to-server: `app/api/cron/peopleforce/route.ts` + `isAuthorizedCronRequest` (fail-closed).
- Última migración: `093_weekend_extra_day.sql` → nueva: `094_api_tokens.sql`.

## Scope (authorized)
- Migración `094_api_tokens.sql` (tabla `api_tokens` + idempotencia).
- Repo/servicio de tokens (hash sha256; nunca se guarda el token en claro).
- `POST /api/feedback`.
- Script CLI `scripts/create-api-token.ts`.
- Tests.

## Non-goals
- Sin UI de generación/revocación de tokens (se hace por script).
- No se toca el flujo existente de `/tracking` (solo se reusa su service).

## Tasks
- [x] T1 — Migración + repo de tokens (delegated direct, writer 2+ files)
  - `lib/db/migrations/094_api_tokens.sql`: `api_tokens (id, user_id, token_hash TEXT UNIQUE NOT NULL, label TEXT, created_at, revoked_at NULL)` + índice por `token_hash`. Aditiva.
  - Idempotencia: `api_feedback_requests (user_id, idempotency_key, record_id, created_at, UNIQUE(user_id, idempotency_key))`.
  - `lib/db/repos/api-tokens.ts`: `insertApiToken`, `findActiveApiTokenByHash`, `revokeApiToken`, `listApiTokensByUser`.
  - Checks: round-trip libsql + segunda `migrate()` no-op.
- [x] T2 — Servicio de tokens + script (delegated direct, mismo writer)
  - `lib/services/api-tokens.ts`: `generateApiToken()` (32 bytes base64url), `hashApiToken(raw)` (sha256 hex), `createApiTokenForUsername(username, label)` (devuelve el token en claro UNA vez), `authenticateApiToken(request): Promise<{ userId } | null>` (Bearer o `x-api-token`; fail-closed).
  - `scripts/create-api-token.ts`: `node --import tsx scripts/create-api-token.ts <username> [label]` → imprime el token una vez; error claro si el username no existe.
  - Checks: tests de hash/round-trip/revocación.
- [x] T3 — `POST /api/feedback` (delegated direct, mismo writer)
  - Auth por token → `userId`. Sin token válido → 401.
  - Body `{ email, contentHtml?, content?, recordDate?, evaluations?, tasks? }`. `contentHtml` se sanitiza como siempre; `content` (texto plano) se escapa y se envuelve en `<p>`.
  - Resolver `email → getPersonByEmail → member (user_id=tenant, person_id)`. Sin persona o sin member en ese tenant → 404.
  - `Idempotency-Key` (header): si ya existe para ese tenant, devolver el `recordId` previo sin duplicar.
  - Llamar `createTrackingRecord(userId, {...})`. Errores de validación → 422 con mensaje.
  - Respuesta `{ ok: true, recordId }`. Aceptar solo POST.
  - Checks: tests de 401/404/422/200 + idempotencia + evaluaciones/tareas.
- [x] T4 — Tests + cierre (delegated direct)
  - Suite nueva verde + área de tracking en verde + tsc/eslint.
- [x] T5 — Rate limit (delegated direct, mismo writer) — **agregado 2026-10-06 (pedido usuario)**
  - Nuevo `lib/services/rate-limit.ts`: limiter reusable en memoria, sliding window (patrón de `ingest-intake.ts:70-72,271-286`). `checkRateLimit(key, {max, windowMs})` → `{ allowed, remaining, retryAfterMs }` + `resetRateLimits()` para tests.
  - Aplicar en `app/api/feedback/route.ts`: límite por IP ANTES de auth (protege el lookup) y por tenant (`userId`) DESPUÉS de auth. Excedido → 429 + `Retry-After`.
  - Aceptación: N+1 requests en la ventana → 429; tests de ventana/reset.
  - Checks: tests del limiter + del endpoint con 429.
- [x] T6 — Doc de uso (delegated direct, mismo writer) — **agregado 2026-10-06 (pedido usuario)**
  - `docs/feedback-endpoint.md`: cómo crear un token (script), contrato del endpoint, ejemplos `curl`, códigos de error, idempotencia y rate limits.
  - Aceptación: doc breve y correcta, consistente con el código real.

## Constraints
- El token en claro nunca se persiste ni se loguea.
- Fail-closed: sin token válido, 401.
- Reusar `createTrackingRecord` (no duplicar validación).
- Un writer, single-thread. Directo en `main` (preferencia del usuario). Sin PR salvo pedido.

## Delivery
- Estrategia: `single-pr`. Trabajar directo en `main`, commits work-unit, push a `main` al cerrar.

## Progress
- 2026-10-06: creado tras exploración (codegraph) + 4 decisiones de producto. Next: writer T1–T3 + T4.
- 2026-10-06: T1–T4 implementados y verificados. Migración `094_api_tokens.sql` (tablas `api_tokens` + `api_feedback_requests`); repo `lib/db/repos/api-tokens.ts`; servicio `lib/services/api-tokens.ts` (sha256, Bearer/x-api-token, fail-closed); CLI `scripts/create-api-token.ts`; endpoint `app/api/feedback/route.ts` (email→persona→member, 401/400/404/422, idempotencia por `Idempotency-Key`); tests `tests/api-tokens.test.ts` + `tests/api-feedback.test.ts`.
- 2026-10-06: T5–T6 implementados y verificados. `lib/services/rate-limit.ts` (sliding window reusable, `checkRateLimit`/`resetRateLimits`, defaults 60/60s, poda/evicción para acotar el Map); aplicado en el endpoint: límite por IP antes de auth y por tenant después, 429 + `Retry-After`; tests `tests/api-feedback-rate-limit.test.ts`; doc `docs/feedback-endpoint.md`.

## Verification evidence
- `node --import tsx --test --test-force-exit tests/api-feedback.test.ts tests/api-tokens.test.ts` → 26 pass / 0 fail.
- `node --import tsx --test --test-force-exit tests/tracking-summary.test.ts` → 10 pass / 0 fail (área de tracking en verde).
- `npx tsc --noEmit` → exit 0.
- `npx eslint lib/db/repos/api-tokens.ts lib/services/api-tokens.ts app/api/feedback/route.ts scripts/create-api-token.ts tests/api-feedback.test.ts tests/api-tokens.test.ts lib/db/schema.ts` → exit 0.
- Migración: `094_api_tokens.sql`; `migrate()` dos veces es no-op (test dedicado).
- Parent spot-check 2026-10-06: suite `api-feedback` + `api-tokens` → 26 pass / 0 fail. Lectura del endpoint y del servicio de auth: fail-closed, token solo como sha256, email→persona→member del tenant, reusa `createTrackingRecord`.
- Push a `main`: `b5dd745..cb09f05` OK. `origin/main` al día.
- T5/T6 (2026-10-06): `node --import tsx --test --test-force-exit tests/api-feedback.test.ts tests/api-tokens.test.ts tests/api-feedback-rate-limit.test.ts` → 35 pass / 0 fail. `npx tsc --noEmit` → exit 0. `npx eslint lib/services/rate-limit.ts app/api/feedback/route.ts tests/api-feedback-rate-limit.test.ts` → exit 0. Rate limit: por IP antes de auth (429 en vez de 401) y por tenant después; `Retry-After` presente; tests del limiter con clock inyectado (allow/block/ventana/reset/poda/evicción).
- Riesgos conocidos (aceptables): errores de DB también devuelven 422 (no hay frontera tipada en el service); la fila de idempotencia se escribe después del insert (sin transacción, regla del repo) → un crash en el medio puede duplicar en un reintento. Rate limit en memoria: es por instancia (cada serverless tiene su ventana), no global.
