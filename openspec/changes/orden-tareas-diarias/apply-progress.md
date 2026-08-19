# Apply Progress — orden-tareas-diarias

**Change:** orden-tareas-diarias (supervisor-defined daily-task order, bank-global `position`)
**Mode:** Strict TDD (config.yaml `strict_tdd: true`)
**Delivery:** single PR, `size:exception` (maintainer-approved)
**Date:** 2026-08-19

## Completed Tasks (all 14)
- [x] 1.1 Migration `034_task_bank_position.sql` (ADD COLUMN + index)
- [x] 1.2 `position: number` on `TaskBankRow`
- [x] 2.1 `moveBankTask` (swap + densify on tie, scoped, end no-ops)
- [x] 2.2 `listVisibleBankTasks` ORDER BY position
- [x] 2.3 `listForPersonOnDate` ORDER BY b.position, title
- [x] 2.4 `listByDate` ORDER BY display_name, b.position, title
- [x] 3.1 `reorderTaskBankForUser` service
- [x] 4.1 `reorderBankTasksAction` (server-side supervisor guard + revalidate)
- [x] 5.1 Per-card ↑/↓ buttons (desktop-only, disabled states)
- [x] 5.2 Auto-save via useTransition + "Guardando…/Listo"
- [x] 6.1 `tests/task-bank-reorder.test.ts`
- [x] 6.2 `tests/task-assignments-order.test.ts`
- [x] 6.3 `tests/daily-tasks-reorder-action.test.ts`
- [x] 7.1 Dated note in `docs/architecture.md`

## TDD Evidence Table

Each behavior task: RED (failing test written first) → GREEN (implementation passes).

| Task | Test file | RED (before impl) | GREEN (after impl) |
|------|-----------|-------------------|--------------------|
| 2.1 / 1.1 / 1.2 | `tests/task-bank-reorder.test.ts` (7 cases) | ✖ `moveBankTask` not exported; `position` column/type missing | ✔ 7/7 |
| 2.3 / 2.4 | `tests/task-assignments-order.test.ts` (2 cases) | ✖ ordering still alphabetical by title | ✔ 2/2 |
| 3.1 / 4.1 | `tests/daily-tasks-reorder-action.test.ts` (3 cases) | ✖ `@/lib/actions/reorder-core` not found | ✔ 3/3 |

RED runs: `node --import tsx --test tests/task-bank-reorder.test.ts tests/task-assignments-order.test.ts tests/daily-tasks-reorder-action.test.ts`
GREEN runs (same command): all 12 new tests pass.

Full suite (`node --import tsx --test --test-force-exit "tests/**/*.test.ts"`): **138/138 pass**, 0 fail.

## Files Changed
| File | Action | What |
|------|--------|------|
| `D:\tracker\lib\db\migrations\034_task_bank_position.sql` | Created | `ALTER TABLE task_bank ADD COLUMN position INTEGER NOT NULL DEFAULT 0;` + index |
| `D:\tracker\lib\db\schema.ts` | Modified | `TaskBankRow.position: number` |
| `D:\tracker\lib\db\repos\task-bank.ts` | Modified | `BankTask.position`, `toBankTask`, `listVisibleBankTasks` ORDER BY, new `moveBankTask` |
| `D:\tracker\lib\db\repos\task-assignments.ts` | Modified | `listForPersonOnDate` & `listByDate` ORDER BY position |
| `D:\tracker\lib\services\daily-tasks.ts` | Modified | `reorderTaskBankForUser` (delegates to `moveBankTask`) |
| `D:\tracker\lib\actions\reorder-core.ts` | Created | `reorderBankTasksCore` — supervisor-only guard (testable, no Next import) |
| `D:\tracker\lib\actions\daily-tasks.ts` | Modified | `reorderBankTasksAction` (role guard + `revalidatePath`) |
| `D:\tracker\components\feature\daily-task-bank.tsx` | Modified | per-card ↑/↓ buttons, auto-save, "Guardando…/Listo" |
| `D:\tracker\tests\task-bank-reorder.test.ts` | Created | move/swap/densify/isolation (REQ-1,2,6) |
| `D:\tracker\tests\task-assignments-order.test.ts` | Created | user-view ordering + tie fallback (REQ-3) |
| `D:\tracker\tests\daily-tasks-reorder-action.test.ts` | Created | PM rejected server-side, no position change (REQ-4) |
| `D:\tracker\docs\architecture.md` | Modified | dated feature note (project convention) |

## Test Status
- `tests_passed`: **true**
- New tests: 12/12 pass. Full suite: 138/138 pass. `tsc --noEmit`: clean (exit 0).

## Deviations from Design
- **Action guard extracted to `lib/actions/reorder-core.ts`** (not inline-only in `daily-tasks.ts`): required so the supervisor guard is unit-testable under `node:test` without a Next request context (`cookies()`/`revalidatePath` cannot run outside a request). The `"use server"` `reorderBankTasksAction` still calls this core, so the guard is enforced server-side (REQ-4 satisfied). This is a structural extraction, not a behavioral change.
- **No dnd-kit**: per spec delta, the user confirmed ↑/↓ buttons (no drag), desktop-only. The proposal's dnd-kit approach was superseded.
- `app/mis-tareas/page.tsx`: no change (ordering flows from the repo, as designed).

## Notes
- This PR carries `size:exception` (maintainer-approved; ~380 changed lines; single PR, not chained).
- Legacy `position=0` rows need no backfill; deterministic tiebreak keeps current order until first move.
- `shared` tasks: last-writer-wins across supervisors (documented v1 limitation, REQ-2).
