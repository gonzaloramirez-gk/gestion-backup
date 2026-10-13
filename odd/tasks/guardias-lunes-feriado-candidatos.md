# Feature: guardias-lunes-feriado-candidatos

## Objective
Que en ventana con lunes feriado (Sáb+Dom+Lun) la lista de candidatos incluya el lunes, se permita repetir persona en Sáb/Dom/Lun según lo votado, y no salga la alerta `Revisar` por votar varios días.

## Problem
Encuesta real 10/11/12 Oct 2026 (lunes feriado):
- Texto: `Este sábado 10, domingo 11 y Lunes 12 de Octubre.` + leyenda custom por día (`:large_green_circle: Sábado`, `:large_orange_circle: Domingo`, `:large_yellow_circle: Lunes`, `:red_circle: Ningún día`).
- Armado sí agregó columna Lunes (ventana por `getHolidaysSet`), pero el pool no trae candidatos del lunes y a quien vota varios días le sale `Revisar`.

## Why
Descalce entre leyenda custom por día y contrato oficial por paquetes:
- `lib/services/slack-weekend-poll.ts:87-94` (`CHOICE_BY_EMOJI` estático): green→`both`, orange→`sunday`, yellow→`saturday`. Nunca produce `monday`/`friday` aunque migración `093` los permite en CHECK.
- `lib/services/slack-weekend-poll.ts:343-358` (`buildLegend` oficial lunes): green=`Sáb+Dom+Lun`, orange=`Dom+Lun`, yellow=`Sáb solamente`. La encuesta real usa green=Sáb, orange=Dom, yellow=Lun → el amarillo de Lunes se guarda como `saturday`.
- `lib/services/slack-weekend-poll.ts:96-97` (`CHOICE_PRIORITY` sin `friday`/`monday`) + `658-683` (multi-emoji → `conflict=1`): votar Sáb+Dom+Lun con 3 emojis marca conflicto inevitable.
- `components/feature/guardias/guardias-board.tsx:519-528` (`poolPresence` solo sab/dom): `monday`/`friday` caen a `others` (invisibles). El pool `2609-2700` solo arma columnas Sáb|Dom.
- `app/guardias/page.tsx:116-136`: ventana se deriva de `saturdayDate/sundayDate + getHolidaysSet`, ignora `poll.extraDate` (`lib/db/repos/weekend.ts:41,131`). Si el cache de feriados falla, la ventana no se estira aunque el texto diga Lunes.
- `parseWeekendDates` (`slack-weekend-poll.ts:281-291` + `findDateAfterKeyword 256-271` + `resolveParsedDate 183-206`): para este texto Sáb 10 / Dom 11 / Lun 12-Oct-2026 sí resuelve (12/10/2026 es lunes), entonces `extraDate` se guarda bien. El quiebre no es parseo, es mapeo de reacciones + pool.

## Scope (authorized)
- Scan: mapear emojis por día en ventana con extra (verde=Sáb, naranja=Dom, amarillo=Lun en este caso) a `day_choice` con `monday`/`friday` reales, sin perder compat con leyenda oficial vieja.
- Persistencia: `CHOICE_PRIORITY` + `replaceWeekendPollReactions` deben guardar `monday`/`friday` y unión de días sin `conflict=1` cuando es disponibilidad multi-día en ventana feriada.
- Pool: `poolPresence` + grilla del pool con columna Lunes/Viernes extra, conteos, `validDaysForCandidate` ya soporta extra (`guardias-board.tsx:536-551`) — cablear presencia.
- Ventana: usar `poll.extraDate` como fallback cuando `getHolidaysSet` no trae el feriado.
- `conflict`/`Revisar` (`guardias-board.tsx:833,902,1061,1149,1664`, `page.tsx:220`): solo `Revisar` por rojo+día o duplicado real, no por votar Sáb+Dom+Lun en ventana feriada.

## Constraints
- No romper `tests/weekend-poll.test.ts` (leyenda exacta, parseo), `tests/guardias-board-core.test.ts` (`weekendKeyOf`), `tests/weekend-board.test.ts` (lifecycle), `tests/weekend-sync-queue.test.ts`.
- `weekend_assignments` per-date: sin migración nueva (093 ya deja `friday`/`monday` en `day_choice`).
- `isValidWeekendKey` hoy solo 2-3 partes (`guardias-board-core.ts:341-344`); este finde es 3 partes OK. El caso 4 partes Vie+Lun juntos sigue aparte (WARNING conocido).
- Un writer, single-thread. Commits work-unit en Conventional Commits solo si el usuario lo pide explícito.

## Tasks
- [x] T1 — Scan por día en ventana extra (delegated direct, writer)
  - `CHOICE_BY_EMOJI` contextual por `extraDay`: en `monday`, amarillo→`monday`; en `friday`, verde/amarillo según leyenda oficial + soporte leyenda custom por día (Sáb/Dom/Lun separados).
  - `CHOICE_PRIORITY` incluye `friday`/`monday`; unión multi-emoji en ventana feriada = multi-día sin `conflict`, rojo puro sigue excluido.
  - Aceptación: reacciones del mensaje 10/11/12 (verde=Sáb, naranja=Dom, amarillo=Lun) guardan `saturday`/`sunday`/`monday` y 3 emojis no marca `conflict`.
  - Checks: `tests/weekend-poll.test.ts` + scan con fixture del mensaje real.
- [x] T2 — Pool con columna extra (delegated direct, mismo writer)
  - `poolPresence` devuelve presencia en `vie`/`lun` extra; pool arma Sáb|Dom|Lun (o Vie|Sáb|Dom), conteos, `others` solo lo no mapeable.
  - Aceptación: quien votó Lunes aparece en columna Lunes; quien votó los 3 aparece en las 3; drag a Lunes permitido.
  - Checks: render smoke + `tsc --noEmit`, `eslint` archivos tocados.
- [x] T3 — Ventana fallback por `extraDate` (delegated direct, mismo writer)
  - `app/guardias/page.tsx:129-136`: si `holidayDates` no trae el feriado pero `latest.poll.extraDate` sí, estirar ventana con ese `extraDate`.
  - Aceptación: con cache de feriados vacío y poll con `extraDate=2026-10-12`, `guardiasWindow.days` incluye `monday`.
  - Checks: unit test ventana fallback.
- [x] T4 — Revisar solo cuando toca (delegated direct, mismo writer)
  - `conflict` solo por rojo+día ambiguo o duplicado real; votar Sáb+Dom+Lun en ventana feriada no muestra `Revisar`.
  - Aceptación:/message 10/11/12 con 3 votos no pinta `Revisar`; rojo+amarillo sí.
  - Checks: suite área verde.

## Route declaration
- Route por tarea: delegated direct (2+ archivos no-triviales tocan scan+repos+UI). Trigger evidence: T1 toca `slack-weekend-poll.ts` + `weekend.ts` + tests; T2 toca `guardias-board.tsx` + `page.tsx`.
- Este runtime bloqueó `subagent` (`permission.rejected`, free tier solo desde OpenCode) — auditoría hecha inline acotada (codegraph + grep + reads puntuales). Implementación pendiente de writer en OpenCode o aprobación explícita para inline con riesgo.

## Progress
- 2026-10-06: auditoría inline + creado este doc. Next: writer T1.

## Verification evidence
- Ver Implementation — 2026-10-07 para resultados y restricciones operativas.

## Acceptance criteria
- Lunes 12/10 aparece con sus votantes; misma persona puede estar en Sáb/Dom/Lun si así votó; sin badge `Revisar` por multi-día en ventana feriada; suite área verde + `tsc` + `eslint`.


## Implementation — 2026-10-07
- T1–T4 implemented in local workspace; no production sync, commit, push or build.
- Correction to original plan: a single `day_choice` cannot encode Sáb+Lun or Dom+Lun. Migration `095_weekend_available_days.sql` adds nullable JSON `available_days`; old/manual rows retain existing behavior. No enum rewrite or unique-key change.
- Scan reads the actual legend in holiday polls, including custom one-emoji-per-day and historical official grouped legends; unions selected days without `Revisar`. Red+day retains the conflict; normal weekend poll priority/conflicts remain compatible.
- Pool headers/cells follow all real window days. New votes only drop on selected days; one person may cover several days, never duplicate in one day (core invariant).
- Window falls back to adjacent `poll.extraDate` even if holiday cache fails; unrelated dates ignored.
- Verification: initial focused suite 114/114 + availability 2/2, `tsc --noEmit --incremental false` and ESLint touched files clean. Final expanded suite: 117/117 passed (36.6 s), final `tsc --noEmit --incremental false` and ESLint clean.
- Deployment prerequisite: deploy web and worker with migration 095 (normal DB startup migration runner). Afterward request manual Re-escanear (worker force scan) to replace misclassified existing reactions. No production operation executed.
- UI browser smoke was not performed; pure availability/core and persistence integration were tested with mocked Slack + isolated file DB, including complete user message and repeat forced scan.


## Delivery work unit — 2026-10-07
- User authorized direct conventional commit and push to `origin/main`; no PR or force push.
- Focused command: `node --import tsx --test --test-force-exit tests/weekend-poll.test.ts tests/guardias-window.test.ts tests/weekend-availability.test.ts tests/guardias-board-core.test.ts tests/weekend-board.test.ts tests/weekend-sync-queue.test.ts` — 117/117 passed in the final implementation verification.
- Runtime harness: isolated temp-file libsql DB with real migrations/repos and mocked Slack history/reactions/users; complete user message scanned twice with force, exact day unions/real conflict/one persisted row per user asserted. No live Slack or production DB calls.
- Rollback boundary: revert this work unit's scanner, availability helper, repo/schema, page/window/pool, regression tests and this document; keep unrelated edits. Migration 095 is additive and its nullable column may remain during application rollback.
- Production follow-up unchanged: deploy web and worker, apply migration 095 through normal startup, then manually re-sync existing survey. Push does not prove deployment or corrected production candidates.
