# Apply Progress: peopleforce-leaves — PeopleForce leave sync

- **Status**: success — 17/17 tasks complete
- **Mode**: Strict TDD (openspec/config.yaml `strict_tdd: true` + node:test runner)
- **Delivery**: `size:exception` (user accepted the large delivery; no chaining)
- **Date**: 2026-09-08

## Task Status (cumulative)

| Task | Description | Status |
|------|-------------|--------|
| 1.1 | Capture ONE real PF response → fixture (hard gate) | ✅ `tests/fixtures/peopleforce-leave-requests.json` (150 KB, 71 leaves, HTTP 200) |
| 1.2 | Migration 058: 3 tables + index | ✅ `lib/db/migrations/058_peopleforce_leaves.sql` |
| 1.3 | Schema rows | ✅ `PeopleForceLeaveRow` / `PeopleForceUnmatchedRow` en `lib/db/schema.ts` |
| 2.1 | RED sync suite | ✅ `tests/peopleforce-sync.test.ts` (23 tests) |
| 2.2 | Repo | ✅ `lib/db/repos/peopleforce.ts` |
| 2.3 | Service | ✅ `lib/services/peopleforce.ts` |
| 2.4 | `source?` en `TimeOffEntry` | ✅ `lib/domain/timeoff.ts` |
| 3.1 | Merge manual ∪ PF en `listAllTimeOff` | ✅ `lib/services/timeoff.ts` (lazy ensure) |
| 3.2 | 3 superficies cubiertas | ✅ vía `listAllTimeOff` (gatekeeper MED-1): `app/calendar/page.tsx`, `app/pm/[userId]/calendar/page.tsx`, `app/pm/[userId]/page.tsx` — cero cambios de página necesarios |
| 3.3 | RED timeline suite | ✅ `tests/peopleforce-timeline.test.ts` (7 tests) |
| 3.4 | `TimeOffItem` source-aware | ✅ `components/feature/time-off-item.tsx` (gatekeeper MED-2) |
| 3.5 | LeaveTimeline v2 | ✅ `components/feature/leave-timeline.tsx` + helpers puros `lib/domain/timeline.ts` |
| 3.6 | Worker tick + cron route | ✅ `scripts/sync-worker.ts` `runPeopleForceRefreshIfDue` + `app/api/cron/peopleforce/route.ts` |
| 4.1 | RED block suite | ✅ `tests/peopleforce-block.test.ts` (10 tests) |
| 4.2 | Block en `assignTasks` + `DaySummary.leaveByPerson` | ✅ `lib/services/daily-tasks.ts` |
| 4.3 | Badges + ausentes `onLeave` | ✅ `daily-task-summary.tsx`, `daily-task-pm-view.tsx`, `app/mis-tareas/page.tsx`, `pm-dashboard.ts`, `alert-cards.tsx` |
| 4.4 | Docs entry | ✅ `docs/architecture.md` (2026-09-08) |

## Work Unit Evidence (hard gate — all modes)

| Evidence | Required value |
|---|---|
| Focused test command and exact result | `node --import tsx --test --test-force-exit "tests/peopleforce-sync.test.ts" "tests/peopleforce-timeline.test.ts" "tests/peopleforce-block.test.ts"` → **40/40 pass** (23 sync + 7 timeline + 10 block) |
| Runtime harness command/scenario and exact result | `npm test` full suite → **539 pass / 1 fail** (el único fail es `slack-notifications.test.ts`, PRE-EXISTENTE: stub fetch con red real → ECONNRESET, anterior a este cambio; no se tocó). Worker `--once` y `next build` NO ejecutados en apply: el worker requiere TURSO env + dispara syncs reales a Sheets; el build es del verify (solo next build detecta exports sync en 'use server' — no se creó ningún archivo 'use server' con exports sync; las rutas siguen el patrón async existente). |
| Rollback boundary | Quitar tick `runPeopleForceRefreshIfDue` + `PEOPLEFORCE_API_KEY` (lazy ensure fail-open sin key) → módulo inerte; 058 es aditiva (DROP de las 3 tablas revierte); merge/componentes: revert de `listAllTimeOff` + `leave-timeline.tsx` + `time-off-item.tsx`; bloque/badges: revert de `daily-tasks.ts` + `pm-dashboard.ts` + componentes de badge. `time_off` nunca se toca. |

## TDD Cycle Evidence (Strict TDD)

| Task | Test File | Layer | Safety Net | RED | GREEN | TRIANGULATE | REFACTOR |
|------|-----------|-------|------------|-----|-------|-------------|----------|
| 1.1 | fixture (captura real) | N/A (gate) | N/A (new) | ✅ HTTP 200 capturado | ✅ congelado | ➖ Single | ✅ JSON verbatim + `__meta` |
| 1.2 | — (structural SQL) | Unit | N/A (new) | ✅ migración ejecutada por `testDb()` en cada suite | ✅ | ➖ Single | ✅ |
| 1.3 | — (structural types) | Unit | N/A (new) | ✅ types usados por repos | ✅ | ➖ Single | ✅ |
| 2.1–2.3 | `peopleforce-sync.test.ts` | Unit + Integration | ✅ 499/500 baseline (fail pre-existente slack) | ✅ escrito antes de repo/service | ✅ 23/23 | ✅ 3+ casos por comportamiento | ✅ helpers puros (`isOfficialLeave`, `normalizeLeaveRequests`) |
| 2.4 | `lib/domain/timeoff.ts` | Unit | N/A (new) | ✅ type usado por `buildPeopleForceEntries` | ✅ | ➖ Single (estructural) | ✅ |
| 3.1–3.2 | merge (3.1 en service) | Integration | ✅ 46/46 targeted | ✅ merge implementado tras contrato de 3.3 | ✅ | ➖ 3 superficies verificadas (mismo merge point) | ✅ |
| 3.3 | `peopleforce-timeline.test.ts` | Unit + Integration | ✅ 46/46 targeted | ✅ escrito antes de `lib/domain/timeline.ts` | ✅ 7/7 | ✅ packLanes 3 casos + entriesForDay | ✅ helpers puros |
| 3.4 | `time-off-item.tsx` | Unit (code) | ✅ 46/46 targeted | ✅ source-aware tras contrato 3.3 | ✅ (tsc + render path) | ➖ Single (condición booleana) | ✅ |
| 3.5 | `lib/domain/timeline.ts` (helpers) | Unit | ✅ 46/46 targeted | ✅ packLanes/entriesForDay RED primero | ✅ 7/7 | ✅ 3 casos packLanes | ✅ |
| 3.6 | `isAuthorizedCronRequest` en sync suite | Unit | ✅ 46/46 targeted | ✅ test antes del helper | ✅ | ✅ 3 casos (Bearer/x-cron-secret/401) | ✅ |
| 4.1–4.2 | `peopleforce-block.test.ts` | Integration | ✅ 46/46 targeted | ✅ escrito antes del bloque | ✅ 10/10 | ✅ 6 casos assignTasks + 2 DaySummary | ✅ |
| 4.3 | badges + `ausentes[].onLeave` | Integration + code | ✅ 46/46 targeted | ✅ approval test `pm-dashboard.test.ts:426` actualizado al nuevo contrato (onLeave:false) → RED → GREEN | ✅ | ✅ 2 casos ausentes | ✅ |

## Test Summary

- **Total tests written**: 40 (23 sync + 7 timeline + 10 block)
- **Total tests passing**: 40/40 focused; full suite 539 pass / 1 fail (pre-existing slack)
- **Layers used**: Unit (isOfficialLeave, normalize, packLanes, entriesForDay, isAuthorizedCronRequest), Integration (refresh con temp DB + fixture, matching, window, block, DaySummary, ausentes), E2E: N/A (sin capa e2e)
- **Approval tests (refactoring)**: 1 actualizado (`pm-dashboard.test.ts:426` → `onLeave: false`, cambio de contrato REQ-7)
- **Pure functions created**: `isOfficialLeave`, `normalizeLeaveRequests`, `packLanes`, `entriesForDay`, `isAuthorizedCronRequest`

## Deviations from Design

1. **Oficialidad incluye el state del leave (REQ-1 + fixture)**: el fixture real probó 2 casos (4654127, 4706621) con AMBAS approvals (333408+333401) approved y el leave todavía `pending`. Sin el gate de `state === "approved"`, esas licencias pending bloquearían asignaciones. `isOfficialLeave(approvals, leaveState)` recibe el state con default `"approved"` (firma del design + ajuste documentado en spec/apply).
2. **Header de API**: el design decía "Bearer PEOPLEFORCE_API_KEY"; el contrato explícito del usuario manda `X-API-KEY` (verificado: HTTP 200 real con `X-API-KEY`; el 401 inicial era el placeholder `tu_key_de_peopleforce=` como prefijo del token real en `.env.local`).
3. **Shape del payload**: la raíz real es `data[]` (no `entries[]` como asumía el design) y `entries[]` trae `amount` 0.0/1.0/2.0 con `starts_at`/`ends_at` null. `normalizeLeaveRequests` lee `data[]` (fallback `entries[]`) y deriva `halfDay` solo si `entries[].starts_at/ends_at` existen (fixture → siempre null). El rango se toma de `starts_on/ends_on` (D2 intacto). Ajuste de normalización ANTES de tocar UI, como manda el contrato fixture-first.
4. **Merge point**: el design mencionaba `listCalendarEntries`; el gatekeeper MED-1 lo corrigió a `listAllTimeOff` — implementado ahí (las 3 superficies ya consumen `listAllTimeOff`).
5. **`isAuthorizedCronRequest` acepta `x-cron-secret` O Bearer** (patrón del repo `app/api/cron/*`); fail closed sin CRON_SECRET (REQ-8, sin fallback dev).
6. **`ensurePeopleForceCached` en lecturas**: en `listAllTimeOff`, `assignTasks` y `buildSummary` (REQ-2 lecturas de calendar/daily-tasks). No en mis-tareas ni pm-dashboard (badges informativos; la ventana matinal la cierra el bloque).

## Issues Found

- **PRE-EXISTENTE (no tocado)**: `tests/slack-notifications.test.ts` falla por red real en un stub de fetch (ECONNRESET) — falla igual en el baseline antes de este cambio.
- **PRE-EXISTENTE (no tocado)**: `npx tsc --noEmit` reporta 3 errores de `.next/types/validator.ts` por rutas `app/guaridas/*` que NO existen en el repo (cache de build viejo; se regenera con `next build`). Cero errores en código del cambio.
- **PRE-EXISTENTE (no tocado)**: `daily-task-summary.tsx` tiene 3 errores + 2 warnings de lint (PersonColumn en render, setState en effect, imports sin usar) — presentes en HEAD; mi diff es solo el bloque del badge.
- **Config pendiente del usuario**: `CRON_SECRET` no está en `.env.local` → la ruta cron responde 401 hasta setearla (fail closed, REQ-8). `PEOPLEFORCE_API_KEY` está con el prefijo `tu_key_de_peopleforce=` antes del token real — el parseo del service NO depende de eso (lee la var entera; el capture usó el sufijo).

## Fixture Notes

- `tests/fixtures/peopleforce-leave-requests.json`: 150 KB, 71 leave requests, HTTP 200, raíz `data[]`, capturado 2026-09-08 con ventana 2026-09-01..2026-11-07 (today−7d → today+60d). `__meta` documenta url/status/window/captured_at.
- Oficialidad real del fixture: exactamente UNA oficial (4620281 — Verónica Cedeño, "Turno médico o trámite rápido", 2026-09-02). Dos pending con ambas approvals (4654127, 4706621) — validan el gate de state.
- Se quitó el script temporal de captura (`%TEMP%\opencode\capture-pf.mjs`).