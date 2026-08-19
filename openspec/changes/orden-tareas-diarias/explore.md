# Explore: orden-tareas-diarias

**Change:** Supervisors assign daily tasks to their cell in `/daily-tasks`. They want an
explicit ORDER/priority on those tasks so the END USER sees them in `/mis-tareas` in
exactly the order the supervisor chose. Plan + UI/UX for BOTH sides.

**Mode:** openspec (filesystem artifact). Investigation is READ-ONLY; no code was modified.

---

## 1. DATA MODEL — how daily tasks are stored

Two core tables (migration `028_user_daily_tasks.sql`):

- **`task_bank`** (`lib/db/migrations/028_user_daily_tasks.sql:29-38`) — the catalog of
  daily tasks. Columns: `id, title, link, description, scope ('shared'|'private'),
  created_by, created_at, updated_at`. **No order/position column.**
- **`task_assignments`** (`028...:45-54`) — per-person, per-day link. Columns:
  `id, task_id, person_id, assign_date, assigned_by, link_snapshot, created_at`.
  `UNIQUE (task_id, person_id, assign_date)`. **No order/position column.**
- **`task_open_events`** (`028...:57-63`) — passive "opened" tracking (no status).

Types: `lib/db/schema.ts:135-157` (`TaskBankRow`, `TaskAssignmentRow`). No `position` /
`sort_order` there. (The only `sort_order` in the codebase is on `task_sheet_rows` in the
spreadsheet module — `lib/db/schema.ts:78` — unrelated.)

Repos:
- `lib/db/repos/task-bank.ts` — `listVisibleBankTasks(userId)` (line 48) currently
  `ORDER BY created_at DESC, id ASC` (line 52). Scope guard `scope='shared' OR created_by=?`.
- `lib/db/repos/task-assignments.ts` — `assignMany`, `listByDate`, `unassign`,
  `listForPersonOnDate`.

**Is there an existing order field?** NO. Ordering today is implicit:
- Supervisor summary (`listByDate`, `task-assignments.ts:82`): `ORDER BY p.display_name COLLATE NOCASE, b.title COLLATE NOCASE`
- User view (`listForPersonOnDate`, `task-assignments.ts:121`): `ORDER BY b.title COLLATE NOCASE`
- Bank list (`listVisibleBankTasks`): `ORDER BY created_at DESC, id ASC`

So the END USER currently sees tasks **alphabetical by task title**. That is the seam to
replace with supervisor-defined order.

---

## 2. SUPERVISOR SIDE — `/daily-tasks`

- `app/daily-tasks/page.tsx` — server page. Loads `bankTasks = listBankTasks(userId)`
  (`lib/services/daily-tasks.ts:34`), celulas, today's `buildSummary`, person→celula index.
  Renders `DailyTasksClient` (supervisor) or `DailyTaskPmView` (PM read-only).
- `components/feature/daily-tasks-client.tsx` — wires `DailyTaskAssign` → summary refresh.
- `components/feature/daily-task-assign.tsx` — assignment form: pick bank task, date,
  célula (may be ANY célula, spec 3.2), people (one / several / all), then `assignTasksAction`.
  **This is per-person assignment, not per-cell.**
- `components/feature/daily-task-bank.tsx` — **the bank catalog grid** (`tasks.map(...)` →
  `BankTaskCard`, lines 261-272). This is the natural home for a **reorder control**: the
  supervisor drags cards to set the bank order. `canEdit` is already threaded (PM = read-only).
- `components/feature/daily-task-summary.tsx` — day summary, per-person columns, unassign (X).

**Where a "reorder" control lives:** inside `DailyTaskBank` (the catalog grid), because the
order a supervisor defines is most cleanly a property of the *bank*, which propagates to
every person assigned that task. Alternative (heavier): per-assignment order — see §5.

---

## 3. USER SIDE — `/mis-tareas`

- `app/mis-tareas/page.tsx` — server page, `force-dynamic`. `getPersonSession()` → if no
  `personId`, redirect to `/mis-tareas/login`. Marks attendance, then
  `assignments = todaysForPerson(session.personId)` (`lib/services/daily-tasks.ts:107` →
  `listForPersonOnDate`). Renders `TaskCard` per assignment (`page.tsx:153`).
- `TaskCard` (`page.tsx:46-86`) — plain POST form to `/api/mis-tareas/open` (new tab),
  criteria popover. **Order is purely the array order returned by the query.**
- `app/api/mis-tareas/open/route.ts` — records passive open event, 303s to frozen
  `link_snapshot`.

**Current ordering the user sees:** `listForPersonOnDate` → `ORDER BY b.title COLLATE NOCASE`
(`task-assignments.ts:121`). i.e. **alphabetical by title**.

**Critical seam:** change this query to `ORDER BY b.position ASC` (tiebreak
`created_at DESC`/`title`). Because the user view joins `task_bank b`, the supervisor's
bank order flows straight through with zero per-person writes.

---

## 4. TENANT / ROLE BOUNDARY

- `task_bank.scope`: `shared` (visible/editable by every supervisor) vs `private` (only
  `created_by`). Enforced in SQL (`VISIBLE_WHERE`, `task-bank.ts:45`) and mirrored in the
  service layer. This is the de-facto per-supervisor boundary today.
- Assignment is **per `person_id`** (`task_assignments.person_id`), not per cell.
  `people.id` is the global person identity (`027_global_people.sql`); members link a person
  to a célula (`celulaByPersonIndex`, `daily-tasks.ts:240`). A person can belong to multiple
  células but is one identity.
- `/mis-tareas` is keyed solely by `session.personId` — no cell filter on read. So bank-order
  applied at the join propagates correctly to each person regardless of cell.
- PM: read-only. `DailyTaskPmView` consumes `buildSummary` (all assignments) filtered by
  célula; PM has NO edit controls and must NOT be able to reorder. Server actions must
  reject PM (`requireRole("supervisor")` — currently only UI-enforced, see
  `docs/architecture.md` "Pendientes conocidos" of central-tasks feature).
- `unassignTaskForUser` checks `assigned_by === userId` (`daily-tasks.ts:116-126`). A
  reorder action should similarly be scoped to the supervisor's visible bank.

**Implication for ordering:** a single `task_bank.position` is *global to the bank*. Two
supervisors sharing the same `shared` task and disagreeing on order → last-writer-wins.
`private` tasks give each supervisor their own order. This is the main design tradeoff to
confirm with the user (see Open Questions).

---

## 5. SEAMS & MINIMAL CHANGE

### Recommended approach — bank-level `position`
Add one column to `task_bank` and sort by it everywhere the bank is read.

**(a) Persist order** — migration `034_task_bank_order.sql`:
```sql
ALTER TABLE task_bank ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_bank_position ON task_bank (position);
```
Auto-applied at boot (`lib/db/migrate.ts`). Existing rows get `0` → tiebreak keeps current
visible order.

**(b) Reorder UX (supervisor)** — `@dnd-kit/core` + `@dnd-kit/sortable` are **already
installed** (`package.json:21-22`). Convert the `<ul>` grid in `DailyTaskBank`
(`daily-task-bank.tsx:261`) to a `SortableContext` of `BankTaskCard`s with a drag handle.
On drag end, call a new server action `reorderBankTasksAction(orderedIds: string[])`
(`lib/actions/daily-tasks.ts`): assign `position = index` (or `index*10`), scoped to the
acting supervisor's visible bank, then `revalidatePath("/daily-tasks")`.

**(c) Sort on user side** — change `listForPersonOnDate` (`task-assignments.ts:121`) to
`ORDER BY b.position ASC, b.title COLLATE NOCASE`, and `listByDate` (`task-assignments.ts:82`)
to `ORDER BY p.display_name COLLATE NOCASE, b.position ASC, b.title COLLATE NOCASE` so the
supervisor summary mirrors the user view. `listVisibleBankTasks` (`task-bank.ts:52`) also
`ORDER BY position ASC, created_at DESC` so the editable grid shows current order.

**Reusable primitives already present:** `components/ui/button.tsx`, `badge.tsx`,
`card.tsx`, `sonner.tsx` (toast) — no drag-handle component exists, but dnd-kit supplies
`useSortable` + a `GripVertical` icon from `lucide-react` (already a dependency) covers the
handle. No new DnD library needed.

### Alternative approach — per-assignment `position`
Add `position` to `task_assignments` instead, and persist an ordered set per (supervisor,
cell, date). Pros: true per-cell/per-day ordering, no shared-bank conflict. Cons: reorder
must update N rows (one per assigned person); more complex query + action; the existing
assignment model is per-person with no cell grouping, so "per cell" would need derivation
from `members`. Heavier — only if the user insists order must differ per cell/day.

---

## Key Files
- `D:\tracker\lib\db\migrations\028_user_daily_tasks.sql` — table definitions (no order field)
- `D:\tracker\lib\db\schema.ts` — `TaskBankRow` (135), `TaskAssignmentRow` (147)
- `D:\tracker\lib\db\repos\task-bank.ts` — `listVisibleBankTasks` ORDER BY (52)
- `D:\tracker\lib\db\repos\task-assignments.ts` — `listByDate` (82), `listForPersonOnDate` (121)
- `D:\tracker\lib\services\daily-tasks.ts` — `assignTasks` (88), `todaysForPerson` (107), `buildSummary` (202)
- `D:\tracker\lib\actions\daily-tasks.ts` — server actions (reorder would be added here)
- `D:\tracker\app\daily-tasks\page.tsx` — supervisor/PM entry
- `D:\tracker\components\feature\daily-task-bank.tsx` — **reorder UX target (catalog grid)**
- `D:\tracker\components\feature\daily-task-assign.tsx` — assignment form
- `D:\tracker\components\feature\daily-task-summary.tsx` — summary (order propagation)
- `D:\tracker\app\mis-tareas\page.tsx` — **user view (order seam)**
- `D:\tracker\app\api\mis-tareas\open\route.ts` — passive tracking (untouched)
- `D:\tracker\package.json` — `@dnd-kit/core`, `@dnd-kit/sortable` already present (21-22)
- `D:\tracker\lib\db\migrate.ts` — auto-applies SQL migrations at boot
- `D:\tracker\docs\architecture.md` — business rules / pending (role guard for actions)

---

## Open Questions / Risks
1. **Per-bank vs per-cell order (decision needed).** Recommended `task_bank.position` is
   global to the bank. For `shared` tasks, two supervisors share one order. If the user
   needs *different* order per cell/day, use the per-assignment alternative (heavier).
2. **Custom Next.js 16.3.0.** AGENTS.md warns APIs differ from training data. When proposing
   code, read `node_modules/next/dist/docs/` for Server Action / client-component patterns
   (the dnd-kit client component + `"use server"` action boundary).
3. **Real-time.** `/mis-tareas` is `force-dynamic` (per-request). Supervisor reorder is
   visible after the user refreshes. No websocket/polling needed for correctness; flag if
   live push is expected.
4. **Migration of existing rows.** `position DEFAULT 0` + tiebreak (`created_at`/`title`)
   keeps today's visible order; no backfill script required.
5. **Mobile UX (user side).** Already a responsive grid; order is just array order — no
   mobile-specific work for viewing. For the *supervisor* reorder, dnd-kit on touch needs a
   `PointerSensor` with an activation constraint (e.g. delay) so taps on "Edit/Delete" still
   work; verify on a real device.
6. **PM cross-tenant.** PM must not reorder. Gate `reorderBankTasksAction` to
   `role='supervisor'` and scope to the caller's visible bank (mirror `VISIBLE_WHERE`).
   Note: existing action role-guards are currently UI-only (`docs/architecture.md`).
7. **`shared` reorder contention.** Last-writer-wins across supervisors on shared tasks.
   Acceptable for v1; document it.
