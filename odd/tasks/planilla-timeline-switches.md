# Feature: Planilla timeline ↔ cambios de iniciativa (cobertura cross-task)

## Objective

En `/seguimiento` con una iniciativa de planilla, un hueco cubierto por trabajo de la persona en
**otra iniciativa** (cross-task) aparece como switch en el modal pero **no** en la timeline: la
timeline lo cuenta como bache.

Caso reportado: modal "Cambios de iniciativa · 1 · 2026-10-05 · 12:15 → 16:49 · 189′ · Search KMI MLC";
header del timeline: "3 h 26 min pendientes · 19 min justificados · 5 pausas (0 excesos · 5 baches)" —
el hueco de 189′ se cuenta como bache.

## Problem

`buildSheetRangeReport` arma la timeline con SOLO las ventanas de la tarea vista
(`sheetTasks: [{ taskId: src.taskId, windows }]`), así que `buildUnifiedDayTimeline` no ve el trabajo en
otra iniciativa y `detectInitiativeSwitches` no marca nada. El modal sí: `getBacheWindowsCore` carga la
cobertura cross-task (`loadSheetCoverageForMembers`) y la usa vía `unionCoverNames`.

La plataforma ya resuelve esto con `externalWork → unionCoverNames → coveredByInitiative` en
`buildDayTimeline`; `buildUnifiedDayTimeline` no acepta `externalWork` y su `coveredGapSeconds` solo
mira `coveredBySwitch`. `timelinePauseReconcile`/`MemberTimeline` YA tratan `coveredByInitiative` como
cubierto (gris + "en otra iniciativa"), así que el fix es poblar ese campo.

## Scope

- `lib/domain/seguimiento.ts`: `UnifiedTimelineOptions.externalWork`; en `buildUnifiedDayTimeline` marcar
  `coveredByInitiative` en los gaps (espejo de `buildDayTimeline`) y sumarlos a `coveredGapSeconds`.
- `lib/domain/sheet-range-report.ts`: `SheetReportSource.coverageByMemberDate` + wiring en
  `buildSheetRangeReport`.
- `lib/services/sheet-range-report.ts`: pasar `detail.reportCoverage` (ya lo devuelve
  `getTaskSheetView`; **0 queries nuevas**).
- `tests/sheet-timeline-switches.test.ts`: dominio + fold + render.
- `docs/architecture.md`: nota.

Fuera de scope: cambiar la semántica de switches en plataforma; pintar el trabajo de otras iniciativas
como verde (eso infla `workSeconds` y sale del scope de la vista por tarea).

## Constraints

- Sin `externalWork` el resultado debe ser idéntico al actual.
- Sin queries nuevas (`reportCoverage` ya viene en `TaskSheetView`).
- No romper `tests/cross-source-switches.test.ts`, `tests/bache-cross-surface-parity.test.ts`,
  `tests/sheet-range-report.test.ts`.

## Tasks

- [ ] T1 — Domain: `externalWork` en `buildUnifiedDayTimeline` + `coveredByInitiative` + `coveredGapSeconds`.
- [ ] T2 — Source fold + service: `coverageByMemberDate` desde `detail.reportCoverage`.
- [ ] T3 — Test RED→GREEN + docs.
- [ ] T4 — Verificación: `npm test` + `npx tsc --noEmit` + eslint.

## Checks

- `node --import tsx --test tests/sheet-timeline-switches.test.ts`
- `npm test` (suite completa), `npx tsc --noEmit`.

## Route

- Inline — el worker dedicado (`gentle-ai-worker`) no está disponible en este runtime; mapping cubierto
  por `explore`.

## Progress

- Rama `fix/planilla-timeline-switches` desde `main`.

## Next step

T1 dominio + test.
