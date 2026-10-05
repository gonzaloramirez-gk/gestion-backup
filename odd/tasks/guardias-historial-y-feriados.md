# Feature: guardias-historial-y-feriados

## Objective
Dos features en `/guardias`:
1. **Ver anteriores** (solo lectura): ver quién trabajó cada día en findes pasados.
2. **Ventana por feriado** (automática): si hay feriado pegado al finde, el armado pasa a 3 días y el mensaje del poll cambia.

## Decisions (usuario, 2026-10-05)
- Historial = **quién trabajó cada día** (usa `weekend_assignments` + reacciones del poll). Sin tabla de snapshots, sin migración de historial. El layout visual pasado no se reconstruye.
- Ventana de feriado = **automática**: un solo armado que se estira al feriado pegado al finde.
  - Lunes feriado → día extra = Lunes (Sáb+Dom+Lun).
  - Viernes feriado → día extra = Viernes (Vie+Sáb+Dom).
- Leyenda del poll: el/los días reales. Sin feriado → Sábado/Domingo. Lunes feriado → Sábado/Domingo/Lunes. Viernes feriado → Viernes/Sábado/Domingo.

## Scope (authorized)
- Botón "Ver anteriores" read-only en `/guardias` (page header), consulta el finde anterior + opción de elegir fecha pasada.
- `getHolidaysSet(from,to)` (lib/services/holidays.ts) para decidir el feriado pegado.
- `buildWeekendPollText` parametrizado con día extra; `parseWeekendDates` parsea el tercero.
- Migración aditiva para el tercer día (`weekend_key` 3 partes, `weekend_polls` tercera fecha, `day_choice` CHECK ampliado).

## Constraints
- No romper invariantes existentes: `tests/weekend-poll.test.ts` (leyenda exacta, parseo), `tests/guardias-board-core.test.ts` (weekendKeyOf), `tests/weekend-board.test.ts` (lifecycle), `tests/weekend-sync-queue.test.ts`.
- `weekend_assignments` es per-date: no necesita migración para el día extra.
- `isWeekendOver` y `isValidWeekendKey` son los choke points de la ventana.
- Poll detection depende de ≥3 de los 4 emojis del legend: conservar eso.
- Un writer, single-thread. Commits work-unit en Conventional Commits.

## Tasks
- [x] T1 — Botón "Ver anteriores" (delegated direct, writer 2+ files)
  - Nuevo componente cliente read-only + route/action que lee `getWeekendAssignmentsInRange` para un finde pasado (selector de fecha o navegación ‹ finde anterior).
  - Aceptación: muestra por día (sáb/dom/lun/vie según corresponda) quién trabajó, sin acciones de escritura, sin tocar el tablero actual.
  - Checks: test del loader/action + render smoke.
- [x] T2 — Ventana automática por feriado (delegated direct, mismo writer)
  - Función pura nueva (p. ej. `resolveGuardiasWindow`) en `lib/domain` o `guardias-board-core.ts`: dado sábado/domingo + set de feriados → `{extraDay: 'friday'|'monday'|null, startDate, endDate, weekendKey, days[]}`.
  - Conectar en `app/guardias/page.tsx:119-125` con `getHolidaysSet`.
  - Aceptación: lunes feriado → ventana incluye lunes; viernes feriado → incluye viernes; sin feriado → igual que hoy.
  - Checks: unit tests de la función pura (4 casos: normal, lun, vie, ambos).
- [x] T3 — Mensaje del poll con 3er día (delegated direct, mismo writer)
  - `buildWeekendPollText` acepta el día extra; `dateLine` y leyenda reflejan los días reales; `parseWeekendDates` reconoce viernes/lunes.
  - Aceptación: mensaje con leyenda Sáb/Dom (normal) y Sáb/Dom/Lun o Vie/Sáb/Dom (feriado); sigue detectándose como poll (≥3 emojis).
  - Checks: `tests/weekend-poll.test.ts` actualizado + casos nuevos.
- [x] T4 — Migración tercer día + tipos (delegated direct, mismo writer)
  - Migración aditiva: `weekend_key` 3 partes en `isValidWeekendKey`; `weekend_polls` tercera fecha nullable; `day_choice` CHECK con 'friday'/'monday'.
  - Aceptación: inserts viejos siguen válidos; nuevos aceptan el día extra.
  - Checks: test de migración/roundtrip con libsql temporal.
  - Nota: el plan nombraba `069_weekend_extra_day.sql`; 069 ya existe (`069_capa1_read_indexes.sql`, migraciones hasta 092), se usó `093_weekend_extra_day.sql` para preservar el orden cronológico.
- [x] T5 — Tests + cierre (delegated direct)
  - Suite completa del área en verde + spot-check del parent.
- [x] T6 — Columna del feriado en el tablero (delegated direct, mismo writer) — **agregado 2026-10-05 tras revisión del gap**
  - Hoy el armado son 2 columnas hardcodeadas: `LineupRow {sab, dom}` (components/feature/guardias/guardias-shared.ts), `BoardOp.day: "sab" | "dom"` + `applyPlace/indexOfPersonInDay/clearPersonFromDay` (lib/actions/guardias-board-core.ts:31-34,129-146), `emptyPayload` `{sab:null,dom:null}` (lib/db/repos/weekend-board.ts:45), grilla/drag (guardias-board.tsx: poolDragId 421, cellOf 2630, dayOf 2163, headings "Sábado ·" 3953-4059) y drafts.
  - Aceptación: con feriado, el tablero muestra la 3ra columna (Viernes o Lunes) y se puede ubicar/mover/remover gente ahí con la misma mecánica que sáb/dom; sin feriado, 2 columnas igual que hoy; payloads viejos `{sab,dom}` siguen cargando.
  - Checks: tests de core (place/remove/normalize con 3er día), suite del área verde, tsc/eslint.
  - Implementado: columnas genéricas `vie|sab|dom|lun` (payload con las 4 materializadas; legacy `{sab,dom}` cargable); `BoardOp.day`/parser/core genéricos; grilla N columnas derivadas de `resolveGuardiasWindow().days`; `dayOf`/`cellOf`/`handleSave`/roster/PNG genéricos; `weekendKey` real en drafts. Sin migración (el payload es JSON; no hubo cambio de esquema). Los borradores NO llevan el día extra (`saveWeekendDraftAction` vive en `lib/actions/guardias.ts`, fuera del alcance autorizado, y normaliza filas a `{sab,dom}`): el round-trip lo garantiza `weekend_board_state`.
- [x] T7 — Historial estilo armado read-only (delegated direct, mismo writer) — **agregado 2026-10-05 (pedido usuario)**
  - El modal `guardias-historial.tsx` hoy apila chips por día. Hay que llevarlo al estilo del armado: columnas lado a lado (sáb/dom + día extra si la ventana lo tiene), cada columna encabezada por la fecha, con los usuarios, luego los supervisores, y el **super de guardia** marcado (mismo lenguaje visual que el tablero: highlight de "de guardia").
  - Gap de datos: `getWeekendAssignmentsWithNamesInRange` (lib/db/repos/weekend.ts:432) descarta `isOnDuty`; `buildGuardiasHistorialDays` (guardias-board-core.ts:458) solo devuelve personas. Extender para llevar `isOnDuty` y clasificar supervisores (reusar `listGuardiasPreloadedUsers`, users.ts:131, y el flag `isSupervisor`).
  - Aceptación: modal read-only, ancho suficiente para las columnas, día arriba, usuarios / supers / super de guardia distinguidos, navegación ‹/› intacta, sin drag ni botones de escritura.
  - Checks: tests de `buildGuardiasHistorialDays` (usuarios/supers/onDuty), invariante read-only del action, tsc/eslint.
  - Implementado: `WeekendAssignmentWithName` lleva `isOnDuty`; `buildGuardiasHistorialDays(rows, sab, dom, isSupervisor?)` devuelve `{date, users[], supervisors[]}` con `onDuty` por persona (usuarios por nombre; supers con el de guardia primero). La acción clasifica con `listGuardiasPreloadedUsers` + `normalizePersonName` (misma fuente que `packRows`). El modal reusa el lenguaje del armado (grilla N columnas, hairlines, encabezado centrado, min-h-[44px] en mobile) y marca al super de guardia en celeste con escudo + "De guardia", todo read-only.

## Delivery
- Estrategia: `single-pr`. Ramas: NO crear rama; trabajar directo en `main` (preferencia explícita del usuario). Commits work-unit en `main`, push a `main` al cerrar. Sin PR salvo pedido.
- Forecast: ~450–600 líneas authored (UI historial + dominio ventana + poll + migración + tests). Sobre el heurístico de 400: se explica y se sigue por coherencia; no rework por tamaño.

## Progress
- 2026-10-05: creado tras explore (handoff ses_ef248f4a9ffelhks9oigOFarAN). 3 decisiones de producto registradas. Next: writer único T1–T4 + T5 verificación.
- 2026-10-05 (writer): T1–T5 implementados on `main` con commits work-unit (ver Verification evidence). La sesión paralela `fix/planilla-timeline-switches` cambió la rama del working dir compartido tras el 2º commit; el commit del poll se movió a `main` (cherry-pick) y se restauró el puntero de la rama ajena. Riesgo: working dir compartido entre sesiones.
- 2026-10-05 (writer, T6): columna del feriado implementada on `main` (ver Verification evidence). `LineupRow` genérico (`vie|sab|dom|lun`), core/parser genéricos, grilla N columnas desde la ventana. Sin migración.
- 2026-10-05 (writer, T7): historial estilo armado read-only on `main` (ver Verification evidence). `isOnDuty` propagado, builder usuarios/supervisores/on-duty, modal N columnas. Sin migración.

## Verification evidence
- `node --import tsx --test --test-force-exit tests/weekend-poll.test.ts tests/guardias-board-core.test.ts tests/weekend-board.test.ts tests/weekend-sync-queue.test.ts tests/sanctions-guardias.test.ts tests/guardias-window.test.ts tests/guardias-historial.test.ts`: tests 131 / pass 131 / fail 0.
- `npx tsc --noEmit`: sin errores (tras cada tarea).
- `npx eslint <touched files>`: sin errores.
- Commits (work-unit, `main`): T2 core `050d4d1`, T2 wiring `a95b849`, T3 poll `3310add`, T4 migración `c7549a7`, T1 historial `11cd7fb`.
- Migración: `lib/db/migrations/093_weekend_extra_day.sql` (aditiva; `weekend_polls.extra_date` + CHECK `day_choice` con 'friday'/'monday'; roundtrip libsql verde).
- Pendiente: spot-check del parent.

### T6 — Columna del feriado (2026-10-05)
- `node --import tsx --test --test-force-exit tests/weekend-poll.test.ts tests/guardias-board-core.test.ts tests/guardias-window.test.ts tests/guardias-historial.test.ts tests/weekend-board.test.ts tests/weekend-sync-queue.test.ts tests/sanctions-guardias.test.ts`: tests 137 / pass 137 / fail 0 (incluye 5 tests nuevos de día extra en `guardias-board-core.test.ts` y 1 de persistencia vie/lun en `weekend-board.test.ts`).
- `npx tsc --noEmit`: sin errores.
- `npx eslint <archivos tocados>`: sin errores.
- Commit (work-unit, `main`): `4de9d1d` feat(guardias): render the holiday extra day as a board column.
- Migración: ninguna (el payload del tablero y del borrador es JSON: no hubo cambio de esquema).

### T7 — Historial estilo armado read-only (2026-10-05)
- `node --import tsx --test --test-force-exit tests/guardias-historial.test.ts tests/guardias-board-core.test.ts tests/weekend-poll.test.ts tests/guardias-window.test.ts tests/weekend-board.test.ts tests/weekend-sync-queue.test.ts tests/sanctions-guardias.test.ts`: tests 140 / pass 140 / fail 0 (incluye 1 test nuevo del flag `isOnDuty` en el loader y 2 del agrupado usuarios/supervisores/on-duty).
- `npx tsc --noEmit`: sin errores.
- `npx eslint <archivos tocados>`: sin errores.
- Commit (work-unit, `main`): `96870d6` feat(guardias): render past-weekend history as a read-only board.
- Migración: ninguna (solo se lee `weekend_assignments.is_on_duty`, ya existente desde 060).

### Verificación independiente + cierre (2026-10-05)
- Verificador read-only (subagente): veredicto **PASA con 2 warnings**. Suite del área 137/137, `tsc --noEmit` exit 0. Las 7 claims (ventana, mensajes, migración 093, N columnas, historial read-only) verificadas contra código real.
- Push a `main`: `6d458ac..40c6c17` OK. `origin/main` al día.
- Follow-up conocido (usuario eligió subir así): WARNING-1 = `isValidWeekendKey` rechaza la key de 4 partes cuando hay feriado viernes **y** lunes, así que `ensureWeekendLifecycle` no corre ese finde (puntual, se auto-corrige). WARNING-2 = en ese mismo caso el poll sólo nombra el viernes y omite el lunes aunque el tablero tenga 4 columnas. Ambos son del mismo caso borde (feriado viernes+lunes juntos).
- SUGGESTION-1 (conocido): los drafts persistidos no incluyen el día extra; el estado autoritativo (`weekend_board_state`) sí lo ronda.

