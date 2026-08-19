# Spec: orden-tareas-diarias — Daily-task bank ordering

**Delta (new capability `daily-task-order`).** Minimal change per the user's confirmed
constraints, which **supersede the dnd-kit drag approach in the proposal**: per-row ↑/↓ (move
up / move down) buttons with **auto-save** via a Server Action, **bank-global `position`** on
`task_bank` (per supervisor via `scope`), **desktop-only** UI. Drag-and-drop is explicitly
out of scope (future optional polish).

All requirement strengths use RFC 2119 keywords. Scenarios use Given/When/Then and are testable.

---

## ADDED Requirements

### REQ-1: Supervisor reorders bank via ↑/↓ buttons
The system SHALL let a supervisor reorder `task_bank` entries using per-row **↑ (move up)** /
**↓ (move down)** buttons. Each click MUST swap the target row's `position` with its adjacent
neighbor. Order is **bank-global** (scoped to the acting supervisor via `task_bank.scope`).

- **Scenario: Move middle task up**
  - GIVEN bank [A(1), B(2), C(3)] for the acting supervisor
  - WHEN supervisor clicks ↑ on B
  - THEN positions become [B(1), A(2), C(3)]
  - AND the new order auto-saves via `reorderBankTasksAction` (no explicit Save button)

- **Scenario: First/last task has no move**
  - GIVEN the first task is selected
  - WHEN supervisor clicks ↑
  - THEN ↑ is disabled and order is unchanged
  - AND symmetrically, ↓ is disabled on the last task

- **Scenario: Single task in bank**
  - GIVEN the bank contains exactly one task
  - THEN both ↑ and ↓ are disabled

### REQ-2: Order persists as single source of truth
The system SHALL persist order exclusively in `task_bank.position` (INTEGER). After a successful
reorder, reloads MUST reflect the last saved order. `task_bank.position` is the only source of
ordering truth.

- **Scenario: Reload after reorder**
  - GIVEN supervisor reordered and the action succeeded
  - WHEN supervisor reloads `/daily-tasks`
  - THEN tasks render in the saved position order

- **Scenario: Shared-task contention (v1 limitation)**
  - GIVEN a `shared` task visible to two supervisors
  - WHEN both reorder independently
  - THEN last-writer-wins with no error (documented v1 tradeoff)

### REQ-3: User view ordered by position with alphabetical fallback
The system SHALL render `/mis-tareas` tasks ordered by `task_bank.position ASC`. On a tie or
undefined position, SHALL fall back to alphabetical by title.

- **Scenario: Ordered user view**
  - GIVEN assignments whose bank tasks have positions [3, 1, 2]
  - WHEN the user opens `/mis-tareas`
  - THEN tasks render in order [pos1, pos2, pos3]

- **Scenario: Tie / undefined position**
  - GIVEN two bank tasks with equal or undefined position
  - WHEN rendering `/mis-tareas`
  - THEN they are ordered alphabetically by title

### REQ-4: PM blocked server-side
The system SHALL reject reorder attempts from `role='pm'` at the **server action layer**
(`requireRole("supervisor")` + visible-bank scope), NOT only in the UI.

- **Scenario: PM direct call to action**
  - GIVEN a PM user
  - WHEN PM invokes `reorderBankTasksAction` (including a crafted request)
  - THEN the action returns an error and changes no `position`

### REQ-5: Desktop-only UI
The reorder UI SHALL target desktop only. The system SHALL NOT require mobile layouts, touch
sensors, or responsive fallbacks.

- **Scenario: Desktop render**
  - GIVEN a desktop viewport
  - WHEN the bank grid renders
  - THEN ↑/↓ buttons are present and operable; no touch/mobile handling is needed

### REQ-6: Legacy NULL/0 positions keep working
Rows with `position = 0` (or NULL) SHALL remain valid. On read the system SHALL assign a
deterministic sequential order (tiebreak `created_at DESC`, then `title`) so the grid and user
view render consistently — **no backfill script required**.

- **Scenario: All-zero bank**
  - GIVEN bank tasks all have position 0
  - WHEN read for display/reorder
  - THEN they receive implicit order by (created_at DESC, title) and render deterministically

- **Scenario: New task appended**
  - GIVEN an existing ordered bank
  - WHEN a new task is added (defaults to 0)
  - THEN it falls into the tiebreak tail without breaking existing explicit order
