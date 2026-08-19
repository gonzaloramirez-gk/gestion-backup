# Verify Report — orden-tareas-diarias

- **Change:** orden-tareas-diarias (supervisor-defined daily-task order, bank-global `position`)
- **Mode:** STRICT TDD (config.yaml `strict_tdd: true`)
- **Verify executor:** self-contained (SDD verify skill, no delegation)
- **Date:** 2026-08-19
- **Delivery:** single PR, `size:exception` (maintainer-approved; ~380 changed lines)

## Verdict

**PASS**

No CRITICAL findings. Full suite green (138/138), type-check clean. One non-blocking
SUGGESTION about documenting the guard extraction in `design.md` (the change itself
explicitly approved this extraction).

## Test Result Summary

| Command | Result |
|---|---|
| `node --import tsx --test --test-force-exit "tests/**/*.test.ts"` | **138/138 pass, 0 fail** |
| `npx tsc --noEmit` | **exit 0 (clean)** |

New files for this change (12 cases, all pass):
- `tests/task-bank-reorder.test.ts` — 7 cases
- `tests/task-assignments-order.test.ts` — 2 cases
- `tests/daily-tasks-reorder-action.test.ts` — 3 cases

## Requirement Coverage

| REQ | Status | Evidence |
|---|---|---|
| REQ-1 (supervisor ↑/↓, bank-global, auto-save, disabled at ends) | PASS | `components/feature/daily-task-bank.tsx:84-106` (per-card ↑/↓, `disabled={isFirst\|moveState==="saving"}` and `disabled={isLast}`; hidden when `single`); auto-save via `useTransition` at `:286-301`; `moveBankTask` scoped swap `lib/db/repos/task-bank.ts:69-109`. Test `task-bank-reorder.test.ts:52-93` (middle-up → `[B,A,C]`, first-up no-op, last-down no-op, single no-op). |
| REQ-2 (position is single source of truth, persists) | PASS | Migration `lib/db/migrations/034_task_bank_position.sql:1-2` (`ADD COLUMN position INTEGER NOT NULL DEFAULT 0` + index); `lib/db/schema.ts:141-142` (`position: number`); `moveBankTask` pure swap `lib/db/repos/task-bank.ts:97-108`. Test `daily-tasks-reorder-action.test.ts:59-72` (supervisor swap persists), `task-bank-reorder.test.ts:85-93`. |
| REQ-3 (`/mis-tareas` ordered by position, alphabetical fallback) | PASS | `lib/db/repos/task-assignments.ts:121` `ORDER BY b.position ASC, b.title COLLATE NOCASE`; mirrored in `listByDate` at `:82`. Test `task-assignments-order.test.ts:52-84` (positions 3,1,2 → `[A,B,C]`; tie on 0 → alphabetical `Apple, Banana`). |
| REQ-4 (PM blocked SERVER-SIDE) | PASS | `lib/actions/reorder-core.ts:16-29` guard `if (!user \|\| user.role !== "supervisor")`; action `lib/actions/daily-tasks.ts:82-91` calls `reorderBankTasksCore` then `revalidatePath`. Test `daily-tasks-reorder-action.test.ts:38-57` (PM rejected, `position` unchanged = 5; unknown user rejected). |
| REQ-5 (desktop-only, no mobile/dnd-kit) | PASS | Grep for `dnd-kit`/`touch`/`sensor`/`@dnd-kit` across repo → **0 matches**. UI is button-only; no touch sensors, no drag layer. Grid responsiveness (`sm:grid-cols-2 xl:grid-cols-3`) is visual columns only, not a mobile reorder path. |
| REQ-6 (legacy 0/NULL positions valid) | PASS | `moveBankTask` densify-on-tie `lib/db/repos/task-bank.ts:84-95` (when `target.position === neighbor.position`, write dense `1..N` once, then pure swap); read tiebreak `listVisibleBankTasks` `:50-58` (`position ASC, created_at DESC, id ASC`). Test `task-bank-reorder.test.ts:95-114` (all-zero densify → `B1,A2,C3`); isolation `:116-130`. |

## Scenario → Test Mapping

| Spec scenario | Covered by |
|---|---|
| REQ-1 Move middle task up | `task-bank-reorder.test.ts:52-61` |
| REQ-1 First/last has no move | `task-bank-reorder.test.ts:63-83` |
| REQ-1 Single task | `task-bank-reorder.test.ts:85-93` |
| REQ-2 Reload after reorder | `daily-tasks-reorder-action.test.ts:59-72` (swap persists via `position`) |
| REQ-2 Shared contention (v1 limit) | Documented in `docs/architecture.md:22`; `moveBankTask` uses shared `VISIBLE_WHERE`, last-writer-wins (no error path). |
| REQ-3 Ordered user view | `task-assignments-order.test.ts:52-68` |
| REQ-3 Tie / undefined position | `task-assignments-order.test.ts:70-84` |
| REQ-4 PM direct call | `daily-tasks-reorder-action.test.ts:38-48` |
| REQ-5 Desktop render | No dnd-kit/touch (grep); buttons present `daily-task-bank.tsx:84-106` |
| REQ-6 All-zero bank | `task-bank-reorder.test.ts:95-114` |
| REQ-6 New task appended | `moveBankTask` tiebreak + DEFAULT 0; new task falls into tiebreak tail (deterministic via `created_at DESC`). |

## Design Coherence

| Designed file | Actual | Match |
|---|---|---|
| `034_task_bank_position.sql` | created, exact | ✔ |
| `lib/db/schema.ts` (`position`) | `:141-142` | ✔ |
| `lib/db/repos/task-bank.ts` (`moveBankTask`, ordered reads) | `:50-58`, `:69-109` | ✔ |
| `lib/services/daily-tasks.ts` (`reorderTaskBankForUser`) | `:86-89` | ✔ |
| `lib/actions/daily-tasks.ts` (`reorderBankTasksAction` + guard + revalidate) | `:82-91` | ✔ (guard delegated — see deviation) |
| `components/feature/daily-task-bank.tsx` (↑/↓ UI, auto-save) | `:84-106`, `:286-301` | ✔ |
| `lib/db/repos/task-assignments.ts` (ORDER BY position) | `:82`, `:121` | ✔ |
| `app/mis-tareas/page.tsx` | no change | ✔ (ordering from repo) |
| `docs/architecture.md` note (7.1) | present `:8-22` | ✔ |

**Deviation (explicitly approved in change brief):** The supervisor guard was extracted to
`lib/actions/reorder-core.ts` instead of being inline-only in `lib/actions/daily-tasks.ts`.
This was required so the guard is unit-testable under `node:test` without a Next request
context. The `"use server"` `reorderBankTasksAction` still calls `reorderBankTasksCore`, so
the guard is enforced server-side — REQ-4 satisfied. Behavioral, not structural drift.

## Findings

### CRITICAL
- None.

### WARNING
- None.

### SUGGESTION
- `design.md` (lines 53-62, File Changes table) lists the role guard as living inline in
  `lib/actions/daily-tasks.ts`. In practice it was extracted to `lib/actions/reorder-core.ts`
  (acceptable per the change brief). Consider a one-line note in `design.md` so future
  readers know where the server-side guard actually lives. Non-blocking.

## Notes
- Single PR with `size:exception` (maintainer-approved). Full suite 138/138, type-check clean.
- Legacy `position=0` rows need no backfill; deterministic tiebreak holds order until first move.
- `shared` tasks: last-writer-wins across supervisors (documented v1 limitation, REQ-2) — by design, not a defect.
