# Tasks: orden-tareas-diarias (supervisor-defined daily-task order)

**STRICT TDD (ON):** for every behavior task, write its Phase 6 test as RED first, then implement (GREEN). Each task independently reviewable; ordered by dependency.

## Review Workload Forecast

| Field | Value |
|-------|-------|
| Estimated changed lines | ~430 (range 380–480) |
| 400-line budget risk | Medium |
| Chained PRs recommended | Yes |
| Suggested PR split | PR1 data layer → PR2 service+action → PR3 UI |
| Delivery strategy | ask-on-risk |
| Chain strategy | pending |

Decision needed before apply: Yes
Chained PRs recommended: Yes
Chain strategy: pending
400-line budget risk: Medium

### Suggested Work Units
| Unit | Goal | Likely PR | Notes |
|------|------|-----------|-------|
| 1 | Migration + schema + ordered reads + read-order tests | PR 1 | base = main; data layer, no UI |
| 2 | move/swap repo + service + action + PM-guard + action test | PR 2 | depends on PR 1 |
| 3 | Supervisor ↑/↓ UI + auto-save + UI reorder tests | PR 3 | depends on PR 2 |

## Phase 1: Migration + Schema (Foundation)

- [x] 1.1 Create `lib/db/migrations/034_task_bank_position.sql`: `ALTER TABLE task_bank ADD COLUMN position INTEGER NOT NULL DEFAULT 0;` + `CREATE INDEX idx_task_bank_position ON task_bank(position);` (auto-applied by `migrate.ts`).
- [x] 1.2 Add `position: number` to `TaskBankRow` in `lib/db/schema.ts` (after `scope`). Acceptance: REQ-2, REQ-6.

## Phase 2: Repo — move/swap + ordered reads

- [x] 2.1 Add `moveBankTask(userId, taskId, direction)` (up|down) to `lib/db/repos/task-bank.ts`: read visible bank by `ORDER BY position ASC, created_at DESC, id ASC`; find target+neighbor; if `target.position===neighbor.position`, densify visible bank to 1..N once, then swap the two positions. No-op when at end. Acceptance: REQ-1, REQ-6.
- [x] 2.2 Change `listVisibleBankTasks` ORDER BY to `position ASC, created_at DESC, id ASC` in `lib/db/repos/task-bank.ts`. Acceptance: REQ-6.
- [x] 2.3 Change `listForPersonOnDate` ORDER BY to `b.position ASC, b.title COLLATE NOCASE` in `lib/db/repos/task-assignments.ts`. Acceptance: REQ-3.
- [x] 2.4 Change `listByDate` ORDER BY to `p.display_name COLLATE NOCASE, b.position ASC, b.title COLLATE NOCASE` in `lib/db/repos/task-assignments.ts`. Acceptance: REQ-3.

## Phase 3: Service

- [x] 3.1 Add `reorderTaskBankForUser(userId, taskId, direction)` to `lib/services/daily-tasks.ts`, delegating to `moveBankTask` (scoped via userId). Acceptance: REQ-1, REQ-2.

## Phase 4: Server Action + role guard

- [x] 4.1 Add `reorderBankTasksAction(taskId, direction)` to `lib/actions/daily-tasks.ts`: `getCurrentUserId()` → `getUserById` → reject unless `role==='supervisor'` (inline guard, mirror `profile.ts`); scope writes through `reorderTaskBankForUser`; on success `revalidatePath("/daily-tasks")` and `revalidatePath("/mis-tareas")`. Acceptance: REQ-4, REQ-2.

## Phase 5: Supervisor UI (desktop-only)

- [x] 5.1 In `components/feature/daily-task-bank.tsx`, add per-card ↑/↓ `Button`s to `BankTaskCard`: ↑ disabled on first, ↓ on last, both disabled when `tasks.length===1`; hidden entirely when `canEdit===false` (PM read-only). Acceptance: REQ-1, REQ-4, REQ-5.
- [x] 5.2 Wire auto-save on click via existing `useTransition`: call `reorderBankTasksAction`; show inline "Guardando…/Listo" pending state; `toast` on error. No Save button. Acceptance: REQ-1, REQ-2.

## Phase 6: Tests (write RED before each production task)

- [x] 6.1 `tests/task-bank-reorder.test.ts`: move-up-from-middle `[A1,B2,C3]`→`[B1,A2,C3]`; first-up no-op; last-down no-op; single-task both disabled (logic); legacy all-zeros densify `[A0,B0,C0]` move A down → `B1,A2,C3`; two supervisors' *private* banks isolated. Acceptance: REQ-1, REQ-2, REQ-6.
- [x] 6.2 `tests/task-assignments-order.test.ts`: seed positions 3,1,2 + assignments → `listForPersonOnDate` returns `[pos1,pos2,pos3]`; tie on `0` → alphabetical by title. Acceptance: REQ-3.
- [x] 6.3 `tests/daily-tasks-reorder-action.test.ts`: PM invoking `reorderBankTasksAction` returns error and changes no `position` (server-side guard). Acceptance: REQ-4.

## Phase 7: Docs (optional, low priority)

- [x] 7.1 If trivial, add a dated note in `docs/architecture.md` ("Orden del banco", REQ-2 shared last-writer-wins limitation). Skip if non-trivial.
