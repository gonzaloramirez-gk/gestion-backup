# Design: Daily-task bank ordering (orden-tareas-diarias)

Minimal, desktop-only reorder of `task_bank` via per-row ↑/↓ buttons, auto-saved
through a Server Action that swaps `position` with the adjacent neighbor. The
user's `/mis-tareas` view reads the same `position`, so order flows through with
zero per-person writes.

## Technical Approach

Add one column `task_bank.position INTEGER DEFAULT 0` (bank-global, scoped per
supervisor via `scope`). A supervisor clicks ↑/↓ on a bank card; an async Server
Action swaps the two `position` values and `revalidatePath`s both pages. Reads
order by `position` with a deterministic tiebreak. Legacy `0` rows stay valid
(REQ-6) — the first move densifies them once, thereafter pure swaps.

## Architecture Decisions

### Decision: position semantics — swap, don't renumber
**Choice:** Move = swap the target's `position` with its immediate neighbor's
(precomputed by the same ORDER BY the reads use). No full renumber of the list.
**Alternatives:** (a) dnd-kit drag (rejected — spec supersedes proposal: buttons
only, no dnd-kit); (b) per-assignment `position` (rejected — heavier, N-row
writes, no cell grouping in model).
**Rationale:** Swapping two integers is O(1), trivially correct for adjacent
moves, and needs no reorder of the rest. **Caveat (REQ-6, no backfill):** rows
default to `0`, so when target and neighbor share `0` the swap is a no-op visually.
Mitigation: on a move where `target.position === neighbor.position`, we write
dense `1..N` for the *acting supervisor's visible bank once*; every later move is
the pure two-value swap the constraint recommends.

### Decision: scope & role guard
**Choice:** Move is scoped to `VISIBLE_WHERE` (`scope='shared' OR created_by=?`),
identical to `listVisibleBankTasks`. Guard = `getCurrentUserId()` → `getUserById`
→ reject unless `role==='supervisor'` (mirrors `lib/actions/profile.ts`; no
`requireRole` helper exists, so we inline it). PM is rejected **server-side**,
not just by `canEdit`.
**Rationale:** `shared` tasks are global, so two supervisors share one order
(last-writer-wins, documented v1 limit, REQ-2). Private tasks isolate per
supervisor.

## Data Flow

    DailyTaskBank (client) ──↑/↓ click──▶ reorderBankTasksAction
                                                    │  role guard (supervisor + VISIBLE_WHERE)
                                                    ▼
                                    reorderTaskBankForUser → moveBankTask (repo, swap)
                                                    │
                                    revalidatePath("/daily-tasks", "/mis-tareas")
        /mis-tareas ──listForPersonOnDate──▶ JOIN task_bank b ORDER BY b.position, b.title

## File Changes

| File | Action | Change |
|------|--------|--------|
| `lib/db/migrations/034_task_bank_position.sql` | Create | `ALTER TABLE task_bank ADD COLUMN position INTEGER NOT NULL DEFAULT 0;` + `CREATE INDEX idx_task_bank_position ON task_bank(position);` |
| `lib/db/schema.ts` | Modify | `TaskBankRow` gains `position: number`. |
| `lib/db/repos/task-bank.ts` | Modify | `listVisibleBankTasks` ORDER BY `position ASC, created_at DESC, id ASC`; add `moveBankTask(userId, taskId, direction)`. |
| `lib/services/daily-tasks.ts` | Modify | add `reorderTaskBankForUser(userId, taskId, direction)` → repo. |
| `lib/actions/daily-tasks.ts` | Modify | add `reorderBankTasksAction(taskId, direction)` with supervisor guard + `revalidatePath`. |
| `components/feature/daily-task-bank.tsx` | Modify | per-card ↑/↓ `Button`s (disable ↑ on first, ↓ on last; both disabled when length 1), inline "Guardando…/Listo" via `useTransition`; PM (`canEdit=false`) shows no buttons. |
| `lib/db/repos/task-assignments.ts` | Modify | `listForPersonOnDate` ORDER BY `b.position ASC, b.title COLLATE NOCASE`; `listByDate` add `b.position ASC` before `b.title` (summary mirrors user view). |
| `app/mis-tareas/page.tsx` | No change | Ordering lives in the repo; the page just maps the returned array. |

## Testing Strategy (STRICT TDD)

Test command: `node --import tsx --test --test-force-exit "tests/**/*.test.ts"`.

| Layer | What to Test |
|-------|-------------|
| Unit (repo) | `tests/task-bank-reorder.test.ts`: move-up-from-middle `[A1,B2,C3]`→`[B1,A2,C3]`; move-first-up = no-op; move-last-down = no-op; single-task both disabled; legacy all-zeros densify `[A0,B0,C0]` move A down → `B1,A2,C3`; two supervisors' *private* banks isolated (A's reorder leaves B's ordered private list untouched). |
| Unit (read) | `tests/task-assignments-order.test.ts`: seed bank positions 3,1,2 + assignments → `listForPersonOnDate` returns `[pos1,pos2,pos3]`; tie on `0` → alphabetical by title. |
| Integration (action) | PM calling `reorderBankTasksAction` returns error and changes no `position` (REQ-4). |

## Migration / Rollout

Additive `ADD COLUMN` with `DEFAULT 0`; auto-applied at boot by `migrate.ts`
(`executeMultiple`). No backfill — `0` rows keep a deterministic order via the
tiebreak (REQ-6).

## Risks

- **Custom Next Server Action signature:** verified against
  `node_modules/next/dist/docs` — standard `"use server"` + `revalidatePath` +
  `startTransition`; existing `lib/actions/daily-tasks.ts` already follows it. No
  drift for our use.
- **Race on concurrent moves:** last-writer-wins; acceptable for v1 (small bank).
- **Legacy `0` tiebreak:** handled by `(position, title/created_at)` ordering.
- **PM guard must be server-side:** enforced in the action, not only `canEdit`.
- **Bank-grid vs user-view tiebreak:** bank uses `created_at DESC`, user uses
  `title`; they diverge only among not-yet-ordered (`0`) tasks — acceptable.

## Open Questions

- [ ] Confirm supervisor summary (`listByDate`) reorder is in scope (included
      above as a one-line mirror; can drop if undesired).
