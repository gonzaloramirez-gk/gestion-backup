# Feature: Planilla timeline ↔ reuniones de Calendar

## Objective

En `/seguimiento` con una iniciativa de **planilla** (ej. M6), el timeline marca como bache un hueco
que en realidad está cubierto por una reunión de Google Calendar; el modal de justificación NO lista
ese bache (ya lo excluye), así que no se puede justificar y el footer no cierra con el header.
Además, la reunión no tiene representación visual.

Resultado buscado:
1. El timeline agregado de planilla **resta las reuniones** igual que el modal, las stats de planilla,
   `/members/baches` y la plataforma (paridad total).
2. La reunión se pinta **gris como el break** en la barra, con leyenda/tooltip **"En reunión (Calendar)"**.

## Problem

`buildUnifiedDayTimeline` (timeline del reporte de rango de planilla) no recibe `busy`; solo lo hace
`buildDayTimeline` (plataforma). El modal (`getBacheWindowsCore`) y las stats (`detail.bacheWindows`)
sí usan `buildGapDetails(..., busy, ...)`. Resultado: 3 superficies de planilla coinciden en excluir
la reunión y el timeline es la única que la cuenta como bache.

Caso real medido (DB `data/tracker.db`): Emanuel Sánchez, M6 `db3d3abc-…`, 2026-10-05.
Hueco `10:43:27 → 11:05:15` (993 s tras el break 11:00–11:15); reunión "Novedades" `10:30–11:00 ART`
lo cubre entero. Con `busy` → 0 baches y 218 s de exceso; sin `busy` → bache de 993 s. El header/modal
footer (que leen el timeline) mostraban ~20 min.

## Why

Paridad entre superficies (contrato cross-surface ya testeado para plataforma en
`tests/bache-cross-surface-parity.test.ts`). La decisión de producto "el bache con reunión no cuenta
en timeline ni cards" (2026-09-16) ya rige en plataforma; la planilla quedó a mitad de camino.

## Scope

- `lib/domain/seguimiento.ts`: `buildUnifiedDayTimeline` acepta `busy` (tipo nuevo `UnifiedTimelineOptions`),
  lo pasa a `buildNetGaps`, resta reuniones del remanente intra de filas de planilla y devuelve
  `meetingWindows`.
- `lib/domain/sheet-range-report.ts`: `SheetReportSource.busyByMemberDate`; `buildSheetRangeReport`
  pasa `busy` a `buildUnifiedDayTimeline`.
- `lib/services/sheet-range-report.ts`: `getSheetRangeReport` carga `buildBusyIndex(rows)` y convierte
  `MeetingBusyInterval` (segundos ART) → `MeetingWindowMs` (ms UTC) con `artDateMidnightMs`.
- `components/feature/seguimiento/member-timeline.tsx`: pinta `timeline.meetingWindows` con el mismo
  gris del break + tooltip "En reunión (Calendar)" + entrada de leyenda.
- `docs/architecture.md`: nota del gap pendiente que este cambio cierra.

Fuera de scope: cambiar la semántica de reuniones en plataforma/Supabase; UI de configuración; reabrir
justificaciones.

## Constraints

- Sin queries nuevas netas más allá del `buildBusyIndex` existente (resuelve member→person y trae
  reuniones en una query, igual que la plataforma).
- Sin `busy` el resultado debe ser **byte-idéntico** al actual (tests existentes intactos).
- Artefactos técnicos en inglés por default; comentarios nuevos en español (idioma del dominio existente).
- No romper `tests/bache-cross-surface-parity.test.ts` ni los tests de timeline de planilla.

## Tasks

- [x] T1 — Domain: `buildUnifiedDayTimeline` con `busy` (inter vía `buildNetGaps`, intra restado,
      `meetingWindows` en el retorno). Test puro RED→GREEN.
- [x] T2 — Source fold: `SheetReportSource.busyByMemberDate` + wiring en `buildSheetRangeReport`. Test puro.
- [x] T3 — Service: `getSheetRangeReport` carga `buildBusyIndex` y lo convierte a ms UTC.
- [x] T4 — Render: bloque gris de reunión + leyenda en `MemberTimeline`. Test de markup.
- [x] T5 — Docs: `docs/architecture.md`.
- [x] T6 — Verificación: `npm test` (suite completa) + `npx tsc --noEmit` + `npm run lint`.

## Acceptance criteria

- Con `busy`, un hueco de planilla cubierto por una reunión deja de ser bache y aporta `meetingWindows`.
- Sin `busy`, la timeline de planilla no cambia respecto de hoy.
- `MemberTimeline` muestra "En reunión (Calendar)" para `meetingWindows`.
- `getSheetRangeReport` cablea las reuniones desde `buildBusyIndex`.
- Sin regresiones en la suite.

## Checks

- `npm test` — runner: `node --import tsx --test tests/**/*.test.ts`.
- `npx tsc --noEmit`.
- `npm run lint`.

## Route

- Inline (routing boundary) — el agente writer dedicado (`gentle-ai-worker`) no está disponible en este
  runtime: el subagente `gentle-ai-explore` fue denegado y `explore` (nativo) funcionó. Trigger de
  mapping cubierto por el explore; implementación inline al no haber worker.
- RDD: on (default). Candidato = commits de work unit.

## Progress

- T0 — Rama `fix/planilla-timeline-reuniones` creada desde `main`.
- Causa raíz confirmada contra DB real y guardada en Engram (`baches/sheet-timeline-meetings-parity`).
- T1–T5 implementadas. Verificación: `tests/sheet-timeline-meetings.test.ts` 7/7 verde; `npx tsc --noEmit`
  limpio; `npx eslint` de los archivos tocados 0 errores; suite completa sin regresiones nuevas
  (los 4 fallos de `peopleforce-timeline.test.ts` y `slack-notifications.test.ts` ya fallan en `main` sin
  estos cambios — se confirmó con `git stash`).
- E2E contra DB real (Emanuel Sánchez, M6, 2026-10-05): sin `busy` 1 bache de 993 s; con `busy` 0 baches
  y `meetingWindows` presente.
- Verificación cruzada pedida por el usuario (que la reunión no sume en iniciativa, `/members/baches`,
  vista PM ni dispare notificaciones): confirmada con wiring source-assertions + test DB-backed de
  notificaciones (control: sin reunión alerta; con reunión: 0 notificaciones in-app/Slack).
- Residuales detectados FUERA del pedido: (a) live strip `/` (`getLiveCellStatusUnified`,
  `lib/services/seguimiento.ts:1609`) llama `buildUnifiedDayTimeline` sin `busy`; (b) los agregados
  persistidos de PLATAFORMA (`foldDeliveryGapStats`, `foldDeliveryExcessBuckets`) no reciben `busy`
  (planilla sí).

## Evidence

- Commit: `1caabfe` — fix(baches): la timeline de planilla resta reuniones de Calendar.

## Next step

Abrir PR (decisión del usuario). Sin tocar `witchq` (untracked pre-existente).
