# Proposal: orden-tareas-diarias (Supervisor-defined daily-task order)

## Intent
Supervisors assign daily tasks to their cell in `/daily-tasks`. Today the END USER sees those
tasks **alphabetical by title** in `/mis-tareas`. We want supervisors to set an explicit
ORDER/priority, so the user sees tasks in the exact order the supervisor chose. No per-person
or per-day overrides — one supervisor-controlled order that flows straight through to every
assigned person.

## Scope
### In
- Add `position INTEGER` to `task_bank` (migration, additive — auto-applied at boot).
- Supervisor reorder UX on the existing catalog grid (`daily-task-bank.tsx`) via dnd-kit `SortableContext` + accessible up/down buttons.
- Persist order through a new Server Action (`reorderBankTasksAction`), role-guarded.
- User view (`/mis-tareas`) and supervisor summary sort by `task_bank.position`.
- Empty/disabled states + mobile (PointerSensor activation constraint) + PM read-only guard.

### Out
- Per-person overrides (each user reordering their own list).
- Per-cell / per-day order variants (heavier model — see open decision).
- Recurring schedules, due-times, priority labels beyond sequence.
- Live push / websockets (user refreshes to see reorder).

## Approach / Recommendation
Add one column `task_bank.position INTEGER NOT NULL DEFAULT 0` + index (`idx_bank_position`).
Render the catalog grid as a `SortableContext` of `BankTaskCard`s; on drag end, call
`reorderBankTasksAction(orderedIds: string[])` → assign `position = index` (scoped to the
caller's visible bank), then `revalidatePath("/daily-tasks")`. Change three queries:
`listVisibleBankTasks` → `ORDER BY position ASC, created_at DESC`; `listForPersonOnDate` →
`ORDER BY b.position ASC, b.title COLLATE NOCASE`; `listByDate` → mirror with `b.position`.
dnd-kit (`@dnd-kit/core`, `@dnd-kit/sortable`) is **already installed**; handle = `GripVertical`
from `lucide-react` (already a dep). No new DnD library.

**Assumption:** `task_bank` order is a *catalog-level* (per-supervisor via `scope`) property.
Because `/mis-tareas` joins `task_bank b` and is keyed only by `personId`, the bank order
propagates to every assigned person with **zero per-person writes**.

> **OPEN DECISION (please confirm):** `position` is **bank-global** (recommended, minimal).
> For `shared` tasks, two supervisors share one order → last-writer-wins. If order must differ
> per cell/day, we'd add `position` to `task_assignments` instead and rewrite the action to
> update N rows per (supervisor, cell, date) — heavier. **Recommend the minimal bank-global one.**

## UI/UX sketch — Supervisor (/daily-tasks)
- **Control:** each `BankTaskCard` gains a `GripVertical` drag handle (left edge). Whole card is
  NOT draggable, only the handle, so Edit/Delete taps stay reliable.
- **Behavior:** drag reorders live in the DOM; order persists **on drop** (auto-save) via
  `reorderBankTasksAction` (no explicit "Save order" button needed). A `sonner` toast confirms
  "Orden guardado". Use `useTransition` for the pending state.
- **Keyboard / mobile fallback:** Up/Down icon buttons on each card (visible on focus / always
  on `sm`); full ARIA `aria-roledescription="sortable"`, `aria-label="Mover arriba/abajo"`.
- **Mobile:** `PointerSensor` with `activationConstraint: { distance: 8 }` so a scroll or Edit/
  Delete tap doesn't trigger a drag.
- **Disabled states:** empty bank → no handles, hint "Aún no hay tareas en el banco". PM role →
  grid renders read-only (no handle, no buttons) — identical to current `DailyTaskPmView`.
- **Role guard:** `reorderBankTasksAction` MUST `requireRole("supervisor")` AND scope writes to
  the caller's visible bank (mirror `VISIBLE_WHERE`); PM calls rejected server-side, not just UI.

## UI/UX sketch — User (/mis-tareas)
- Tasks render in `task_bank.position` order (same array the query returns → `TaskCard` order).
- **First load / no order set:** existing rows have `position = 0` → tiebreak `b.title COLLATE
  NOCASE` keeps today's alphabetical view. No empty/blank state needed; the list just looks like
  it does now until a supervisor reorders.
- **No live push (known limitation, stated honestly):** `/mis-tareas` is `force-dynamic`, so the
  user sees the new order after a **refresh**. No websocket/polling in v1. Future option:
  `revalidatePath("/mis-tareas")` from the action + optional client polling if live push is later
  requested.

## Risks & open questions
| Risk | Likelihood | Mitigation |
|------|------------|------------|
| Custom Next 16.3.0 API drift (`"use server"`/client boundary) | Med | Read `node_modules/next/dist/docs` before writing action/component |
| Existing rows `NULL`/`0` position | High | `DEFAULT 0` + title tiebreak → no backfill script |
| `shared` reorder contention (last-writer-wins) | Med | Accept for v1; document; revisit only if needed |
| dnd-kit touch hijacks Edit/Delete | Med | `activationConstraint` delay/distance; verify on device |
| PM cross-tenant reorder | Med | Server-side role + visible-bank scope guard |

**Open:** bank-global vs per-cell/per-day (above). Also: confirm toast vs inline save indicator.

## Next phases
1. **specs** — delta specs: new capability `daily-task-order` (requirements: position column,
   reorder action, sorted reads, PM guard) with Given/When/Then scenarios.
2. **design** — detailed component breakdown (SortableContext wiring, handle/button states,
   loading/disabled, mobile sensor config) + sequence diagram for reorder→persist→revalidate.
3. **tasks** — migration → action → repo query edits → `DailyTaskBank` refactor → `/mis-tareas`
   sort → PM guard tests.
4. **apply** — implement; record change in `docs/architecture.md` (living doc, dated) per project convention. **Not done in this phase.**
