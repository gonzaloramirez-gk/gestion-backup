# Explore: peopleforce-leaves

**Change:** Sync PeopleForce leaves 1x/day → (a) supervisor calendar shows cell leaves,
(b) PM calendar shows absences, (c) block NEW task assignments to people on leave that day,
(d) "Licencia" badge in daily-tasks and mis-tareas, (e) PM "ausentes" list shows leave badge
(never hides them). Official = PeopleForce approval by BOTH approvers 333408 (Lobello Sofía)
AND 333401 (Lopez Sofía); 331174 (Pamela) does NOT count. Stored SEPARATELY from `time_off`;
window today−7d → today+60d; email → people.google_email → personId → member matching with
name fallback; unmatched → report. Calendars must look BETTER than today's LeaveTimeline.

**Mode:** hybrid (OpenSpec file + Engram). Investigation READ-ONLY; no code modified.

---

## 1. CURRENT STATE

### 1.1 Absence storage today — two domains, both member-scoped per tenant

- **`time_off`** (migration `001_init.sql:67`, `011_multi_tenant.sql:21`) — per-tenant manual
  entries: `user_id, member_id, start_date, end_date, type ('vacation'|'license'|'sickness'|
  'holiday'), status ('pending'|'approved'|'rejected'), note`. Loaded by supervisor, no
  approval workflow (`lib/db/repos/timeoff.ts`, `lib/services/timeoff.ts`).
  `listAllTimeOff(userId)` = all entries of the tenant's members (`members.id`).
  **Member-scoped**: an entry belongs to a member of ONE tenant (user_id).
- **`vacation_requests`** (039) — members' self-service vacations with DOUBLE approval
  (`status_supervisor`, `status_pm`); `vacation_supervisor_requests` (047) — supervisors'
  vacations, PM-only approval. Rendered with their own components
  (`vacation-cell-calendar.tsx` — note: currently NO caller imports it; latent),
  NOT via time_off.
- `Member` rows have `status 'active'|'recess'` (manual "En receso", `member-form.tsx`) —
  unrelated to PeopleForce today; keep it that way (possible future alignment only).

### 1.2 Calendars (surfaces (a) + (b) + the "must look better" requirement)

Both calendar pages are **LeaveTimeline** (`components/feature/leave-timeline.tsx`) feeds:
rows = tenant members, columns = days of the month, bars = absence ranges (color by type,
dashed if pending), plus one-day blue Google-meeting bars, month navigation, today marker,
legend, meeting detail dialog. `barMeta` prop re-labels/re-colors bars (used by the latent
vacation-cell-calendar). Sticky member column (avatar initials, name, role).

- `app/calendar/page.tsx` (supervisor): LeaveTimeline(entries = listAllTimeOff(userId),
  meetingsByMember via global roster) + "Cargar ausencia" (TimeOffForm) + "Ausencias
  próximas" list of editable/deletable TimeOffItem.
- `app/pm/[userId]/calendar/page.tsx` (PM read-only over one supervisor's cell): same
  LeaveTimeline + upcoming list (`TimeOffItem readOnly`).
- `app/pm/[userId]/page.tsx` also calls `listAllTimeOff` (drilldown "Licencias y ausencias
  planificadas" area).

### 1.3 Daily-task assignment flow (block seam for (c))

`assignTasksAction` (`lib/actions/daily-tasks.ts:102`) → `assignTasks(userId, input)`
(`lib/services/daily-tasks.ts:111`):
1. validates `assignDate` ISO + non-empty people/tasks;
2. validates every task is visible to the caller (all-or-nothing error);
3. resolves groups → personIds (`resolveGroupPersonIds`, active members);
4. `assignMany` (`lib/db/repos/task-assignments.ts:57`) — per (task,person,date) insert with
   `ON CONFLICT (task_id, person_id, assign_date) DO NOTHING` → duplicates count as
   `skipped` (never re-notified). People are **personId-based** (`people.id`), date is a
   plain ISO day. **Block seam**: between step 3 and 4 — check each resolved personId for an
   official PeopleForce leave covering `assignDate`; error out listing names (mirrors the
   all-or-nothing task validation; nothing is inserted). Pre-existing rows are untouched
   (ON CONFLICT already skip — "solo asignaciones NUEVAS" holds automatically).

### 1.4 Badge seams (d)

- `buildSummary(assignDate)` → `DaySummary.assignments[]` rows carry `personId`,
  `personName`, per-assignment open state (`lib/services/daily-tasks.ts:254-311`), rendered
  by `DailyTaskSummary` (supervisor, `components/feature/daily-task-summary.tsx`) and
  `DailyTaskPmView` (PM read-only). A "Licencia" badge fits next to the person name/row
  when an official leave covers the summary date.
- `DailyTaskAssign` (`components/feature/daily-task-assign.tsx`) person picker — could show
  the same badge so the supervisor sees who is not assignable BEFORE submitting (nice-to-have;
  the server-side block is the guarantee).
- `/mis-tareas` (`app/mis-tareas/page.tsx`): TaskCard grid for the session person's
  assignments (`todaysForPerson`). Badge surface = page banner/card chip when the person has
  an official leave covering today (assignments may exist from before the leave).

### 1.5 PM "ausentes" (e)

`getPmDashboard` (`lib/services/pm-dashboard.ts:479-538`): `ausentes` = matched roster
persons with NO login session on `hasta` AND no attendance mark on `hasta` (day cutoff
08:00 ART), minus two hardcoded test exclusions → `AusentesCard`
(`components/feature/pm-dashboard/alert-cards.tsx:210`) renders amber rows with celula
badge. A person on official PeopleForce leave today has no session/mark → lands in
`ausentes`. Requirement: they STAY in the list (never hidden) but are flagged with a
"Licencia" badge. Seam: decorate each ausente row with `onLeave` (official leave covering
`hasta`); AusentesCard renders the badge row.

### 1.6 The sync pattern to clone — holidays (VR-6)

`lib/services/holidays.ts` + `lib/db/repos/holidays.ts` + migrations 041/046:
- Cache tables `holidays` + `holidays_cache_meta(key,value)`; `last_fetch` meta.
- `refreshHolidaysIfStale(deps, force)` — lazy 1x/day ART gate via meta; `force` for
  worker/cron; **`deps.fetchJson` injectable** for 100% offline tests (same pattern as
  google-meetings); API failure degrades to fallback, never errors the UI caller.
- Worker (`scripts/sync-worker.ts`): `runHolidayRefreshIfDue` — tick every 5 min
  (`SYNC_INTERVAL_MS`, `--once` support), runs inside `isWorkTime` only (Mon–Sat 09–18 ART,
  Sat 09–13; `lib/domain/date.ts`), day-marker `lastHolidayRefreshDay` set only when it
  actually runs (weekend skip self-heals next workday). Every subtask is try/caught
  best-effort with `tickInFlight` anti-overlap guard. Worker requires only
  `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` (VPS, no HTTP exposed).
- Fallback route `app/api/cron/holidays/route.ts` — manual curl, CRON_SECRET-protected,
  `force=true`. `vercel.json` has `"crons": []` (Vercel schedules retired; routes are
  manual/fallback only).
- Holidays carry human overrides (`holiday_removals`, source 'manual') that the sync
  respects. (PeopleForce is a one-way mirror; no such override surface needed v1.)

### 1.7 Matching chain (PeopleForce → member)

- `people` (027_global_people.sql): `canonical_name UNIQUE` (normalizePersonName),
  `google_email` (Google claims; manual link action `updateMemberEmailAction` writes it,
  `lib/actions/daily-tasks.ts:185`). `getPersonByEmail` (COLLATE NOCASE exact),
  `getPersonByCanonical` — `lib/db/repos/people.ts:43-52`.
- `members.person_id` → person; partial UNIQUE (person_id, user_id). Lookups:
  `getMemberByPersonInCelula(personId, userId)` (exactly ≤1), `getMemberByPersonGlobal`
  (exactly 1 or undefined). Corporate domain: `grupokelsoft.com` (hd) — PeopleForce
  `employee.email` is expected to match `people.google_email` for Google-linked people;
  non-linked people fall to canonical-name match of `first_name + last_name`.
- Person → members mapping for Google meetings uses the global roster
  (`listMembersGlobalWithPerson`, member.personId) — same conversion the PeopleForce merge
  needs, inverted: person → member rows (per tenant for calendar rows; per celula for
  filters; global for PM views).

### 1.8 Facts that shape the design

- Latest migration: `057_task_sheet_rows_product_id.sql` → next is **058**.
- Tests: `node --import tsx --test --test-force-exit "tests/**/*.test.ts"`, temp-file DB
  per test (`tests/helpers/db.ts`, TURSO_DATABASE_URL=file:// temp; `--test-force-exit`
  avoids the libsql Windows finalizer crash). No e2e.
- No `.env.example`; `.env.local` exists (dev keys). New key: `PEOPLEFORCE_API_KEY` (brief:
  local first). VPS worker env is where the prod key lives.
- `docs/architecture.md` is the living business-rules doc — every feature logs an entry
  with date (project convention, openspec/config.yaml rules).
- Cron/worker env: `CRON_SECRET` optional (dev allows unauthenticated when NODE_ENV!=prod).

---

## 2. AFFECTED AREAS

- `lib/db/migrations/058_peopleforce_leaves.sql` (new) — `peopleforce_leaves` + sync meta
  (see Approaches) — additive, auto-applied at boot (`lib/db/migrate.ts`).
- `lib/db/repos/peopleforce.ts` (new) — CRUD over the leaves + meta + unmatched rows.
- `lib/services/peopleforce.ts` (new) — fetch+normalize (injectable fetch, lock rule,
  matching chain), `refreshPeopleForceIfStale(force)` mirroring holidays, merge helper
  leaves→member-scoped `TimeOffEntry[]`, "on leave today" lookup for the block/badges.
- `scripts/sync-worker.ts` — new `runPeopleForceRefreshIfDue` (day marker, best-effort,
  isWorkTime-gated like holidays; runs BEFORE the workday's assignments window when
  possible).
- `app/api/cron/peopleforce/route.ts` (new) — CRON_SECRET manual/fallback force sync
  (mirror `app/api/cron/holidays`). `vercel.json` unchanged (`crons: []`).
- `lib/domain/timeoff.ts` — `TimeOffEntry` gains optional `source: 'manual'|'peopleforce'`
  (additive) + mapping PeopleForce leave_type → display label.
- `components/feature/leave-timeline.tsx` — upgraded visuals + PeopleForce bar treatment +
  (optional) day-click summary; both calendar pages inherit the improvement.
- `app/calendar/page.tsx`, `app/pm/[userId]/calendar/page.tsx` — merge PeopleForce entries
  into the timeline feed; upcoming lists separate manual (editable) from PeopleForce
  (read-only chip/row).
- `lib/services/daily-tasks.ts` (+ `lib/db/repos/task-assignments.ts` untouched) — leave
  block inside `assignTasks` before `assignMany`; `DaySummary` rows decorated with
  `onLeaveToday`/leave info.
- `components/feature/daily-task-summary.tsx`, `daily-task-pm-view.tsx`,
  `daily-task-assign.tsx` (optional) — "Licencia" badge.
- `app/mis-tareas/page.tsx` — license banner/badge for the session person.
- `lib/services/pm-dashboard.ts` + `components/feature/pm-dashboard/alert-cards.tsx` —
  ausentes rows flagged `onLeave` + badge (never filtered out).
- `app/pm/[userId]/page.tsx` (drilldown) — decide whether its time-off list merges PF rows.
- `tests/peopleforce-*.test.ts` (new) — fixtures-driven, offline (fetchJson injected).

---

## 3. APPROACHES

### 3.1 Where the sync lives

**A. Holidays-pattern clone (worker + cron fallback + meta-gated lazy on read).**
`refreshPeopleForceIfStale({fetch})`: meta `last_sync` in its own key/value table; worker
day-marker refresh inside work hours; cron route with `force`; calendar page optionally
calls `ensurePeopleForceCached()` (meta check only) so a morning approval that lands before
the 09:00 worker tick is still caught on first read.
- Pros: proven in-repo pattern; resilience if the worker misses a day; lazy path closes the
  09:00 race; offline-testable with injected fetch.
- Cons: API key needed wherever lazy runs (Vercel env for the route/lazy, VPS for the
  worker); an extra outbound call surface (mitigated: meta guard makes it 1x/day max).
- Effort: Medium.

**B. Worker-only.** No lazy ensure; rely on the 5-min tick (first tick right after 09:00 ART
opening, day marker).
- Pros: single place with the key; zero UI-path network.
- Cons: a supervisor assigning between 09:00 and the first tick can bypass the block for a
  leave that starts today; worker down = silent staleness until fixed (no lazy fallback).
- Effort: Low.

**C. Vercel cron route** (`vercel.json` crons entry) calling an HTTP sync route.
- Pros: managed schedule.
- Cons: repo deliberately RETIRED Vercel crons for the VPS worker (`vercel.json` `[]`);
  route would need the key in Vercel + HTTP exposure; against established direction.
- Effort: Low (but against architecture).

**Recommendation: A.** Exact structural mirror of holidays; the lazy ensure keeps the
"block new assignments" guarantee honest on the morning boundary. Worker writes; cron route
is the manual/fallback lever; tests inject `fetch`.

### 3.2 Data model for leaves (locked: separate from time_off)

**A. Person-scoped ranges table + tiny meta table.**
```
peopleforce_leaves (
  id TEXT PRIMARY KEY,            -- PeopleForce leave_requests id (stable upsert key)
  person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  leave_type TEXT NOT NULL,       -- raw PF type; display label mapped in domain
  starts_on TEXT NOT NULL, ends_on TEXT NOT NULL,   -- ISO dates, inclusive
  official INTEGER NOT NULL DEFAULT 1,              -- lock rule result (both approvers)
  raw_json TEXT,                  -- last raw payload (debug/reconciliation)
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) + INDEX (person_id, starts_on, ends_on)
peopleforce_sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)  -- last_sync, counts, last unmatched snapshot
peopleforce_unmatched (id TEXT PRIMARY KEY /*pf id*/, employee_name TEXT, email TEXT,
  starts_on TEXT, first_seen TEXT NOT NULL)                        -- report for (unmatched → reporte)
```
Sync = windowed upsert (today−7 → today+60): upsert by PF id, delete rows whose `ends_on`
falls out of window / no longer returned, keep only `official` rows visible to product code
(non-official could be kept with official=0 for later PM review, or dropped — decide in
spec; default: store only official to keep queries trivial).
- Pros: person-level (matches identity model: same person in several cells sees the leave
  in each cell calendar); matching happens ONCE at ingest, not per read; block/badge reads
  are single indexed queries; independent of time_off and its edit/approve flows.
- Cons: new tables + repo (small); a person with NO people row can't be stored → unmatched
  report (requirement).
- Effort: Medium.

**B. Reuse `time_off` with a `source` column + person_id.**
- Pros: no new calendar-merge code (existing reads just work).
- Cons: violates the locked requirement (SEPARATE table); time_off is member/tenant-scoped
  (`user_id`,`member_id` NOT NULL) so person-level rows would need schema surgery and would
  bleed into supervisor edit/delete flows (TimeOffItem) — must not be editable. Wrong shape.
- Effort: Medium-High (and against the locked rule).

**Recommendation: A.** Unmatched → `peopleforce_unmatched` + worker console.warn; UI
surface decision deferred to propose (small PM-only read is enough).

### 3.3 Matching at ingest

email (employee.email, lowercased) → `getPersonByEmail` → hit: personId. Miss: canonical of
`first_name + last_name` via `normalizePersonName` (same source the backfill uses) →
`getPersonByCanonical`. No person → unmatched row (report), leave not stored. Multiple
people rows (homonyms, no email): canonical is UNIQUE so a second hit is impossible; miss =
unmatched. No membership check at ingest: a person can be rostered in 0..N cells; per-cell
visibility is resolved at READ time (person → members) so one stored leave serves every cell
calendar and the PM views.
- Matching is deterministic and pure over repo lookups → unit-testable with seeded people.
- Effort: Low-Medium.

### 3.4 Merge into the calendars (read path)

`TimeOffEntry` gains optional `source`; a domain helper builds member-scoped entries:
`buildPeopleForceEntries(leaves, members)` → for each member with person_id, each official
leave overlapping the visible month → `TimeOffEntry { id: 'pf:'+pfId, memberId: member.id,
startDate: starts_on, endDate: ends_on, type: mapped (see below), status:'approved',
source:'peopleforce' }`. Pages merge: `entries = [...manual, ...pf]` before feeding
LeaveTimeline. Bars keep the leave color set but get a PF affordance (accent/dot/tooltip
"PeopleForce · <label>"); upcoming lists show PF rows as read-only chips
(no approve/reject/delete — TimeOffItem readOnly variant or a slim PF row). Type mapping
`pf_leave_type → TimeOffType` lives in `lib/domain/peopleforce.ts` (label = raw PF type
when unknown). `app/pm/[userId]/page.tsx` drilldown list: same merge if it shows dates
(decide in propose; default yes for consistency, PM-only).
- Effort: Low-Medium (read path is one helper + page-level concat).

### 3.5 Blocking (c) — point and semantics

Seam: `assignTasks` after group resolution, before `assignMany` (all-or-nothing like task
visibility). Query official leaves `WHERE person_id IN (...) AND starts_on <= :date AND
ends_on >= :date`; if any → throw listing people + dates ("…está de licencia (PeopleForce)
el … — no se asignaron tareas"). Group assignment inherits the guard for free (resolved
personIds). Duplicate/legacy rows keep the existing ON CONFLICT skip (no new behavior).
- **Open question (spec): block the WHOLE call or assign only the non-blocked people?**
  Existing semantics are all-or-nothing for invalid tasks and skip-silently only for
  duplicates. A NEW leave-block is a domain rejection, not a duplicate → recommend
  whole-call error listing names (deterministic, the client toast shows exactly why), and
  the UI badge (3.6) prevents the attempt in the first place. Half-day PeopleForce leaves
  (if entries carry half-day info — payload unknown, see Risks) block or not: v1 treats any
  official leave covering the date as blocking (conservative) unless a sample shows
  per-day granularity — decide in spec with a real fixture.
- Effort: Low.

### 3.6 Badges (d) and ausentes (e)

Badge data rides existing payloads: `buildSummary(assignDate)` runs one bulk leave query
for the distinct personIds of the day and decorates rows (`onLeave: true` + leave label);
`DailyTaskSummary`/`DailyTaskPmView` render a small "Licencia" pill next to the person.
`/mis-tareas`: server page checks the session person against official leaves covering today
→ header notice/badge (tasks stay listed). PM ausentes: `getPmDashboard` decorates each
ausente row with `onLeave` (official leave covering `hasta`); `AusentesCard` renders the
badge and slightly muted styling instead of the plain amber row — the person is NOT removed
from the list (KPI counts untouched).
- Effort: Low-Medium (one bulk query + tiny UI states in three components).

### 3.7 The calendar UI itself ("must look better than LeaveTimeline")

**A. In-place LeaveTimeline v2** (single component upgraded; both pages + latent
vacation-cell-calendar callers inherit): 
- fixed day-column grid with weekend AND holiday shading (holidays already cached via
  `getHolidaysSet`/`getAllHolidaysCached`), stronger today column;
- leave bars: lane-packing with overlap resolution, max 2-3 visible lanes + "+n" overflow
  chip; single-day leaves as pills; dashed only for pending manual entries; PF rows get a
  distinct marker;
- member column: recess/leave-afflicted state pill; row hover highlight; keyboard
  accessible;
- click a day (or bar) → popover "quién falta y por qué" (manual / vacaciones / PF con
  leave_type); meetings stay as secondary lanes but visually lighter;
- legend grouped: manual (tipos) vs PeopleForce; month label + week rows ("Semana 1…"),
  print/scroll keeps sticky name column.
- Pros: one change reaches supervisor + PM calendars equally; no duplicated layouts.
- Cons: single-file complexity grows; must keep `barMeta` API (latent caller) or extract.
- Effort: Medium-High.

**B. New component (e.g. `AbsenceMonthGrid`) used by the two pages; LeaveTimeline frozen**
for the latent vacation caller.
- Pros: freedom to redesign without compat pressure.
- Cons: two timeline implementations to maintain; the visual delta between supervisor/PM
  views and the (currently unrendered) vacation calendar grows; more code.
- Effort: High.

**C. Minimal change** — merge PF entries only; LeaveTimeline barely touched.
- Pros: cheapest.
- Cons: FAILS the explicit requirement ("el calendario debe verse MEJOR que el actual").
- Effort: Low.

**Recommendation: A** — the requirement explicitly names LeaveTimeline as the thing to beat
and both target pages render it. If the v2 needs props that the latent vacation-cell-calendar
cannot honor, design keeps `barMeta` and adds optional features behind flags.

---

## 4. RECOMMENDATION (consolidated)

1. **Sync**: new `peopleforce` module cloning the holidays architecture (injectable fetch,
   meta last_sync, worker day-marker refresh inside work hours, CRON_SECRET force route,
   lazy `ensurePeopleForceCached` in the daily-tasks/calendar read path to close the morning
   race). Runs 1x/day by meta; key `PEOPLEFORCE_API_KEY`; dev first runs against `.env.local`.
2. **Storage**: migration 058 — person-scoped `peopleforce_leaves` (official flag, raw json
   kept for reconciliation), `peopleforce_sync_meta`, `peopleforce_unmatched`. Official rule
   enforced at ingest: `approvals[]` has `state:'approved'` for BOTH 333408 and 333401
   (331174 never counts). Windowed upsert today−7 → today+60.
3. **Matching**: email → people.google_email; fallback normalizePersonName(first+last) →
   canonical_name; unmatched → report row + console.warn. Person-level store; per-cell
   visibility resolved at read.
4. **Reads**: `buildPeopleForceEntries` merge helper → member-scoped `TimeOffEntry` with
   optional `source:'peopleforce'`; concat in `app/calendar` + `app/pm/[userId]/calendar`
   (and PM drilldown list, default yes); PF rows read-only everywhere.
5. **Block**: in `assignTasks` (services/daily-tasks.ts) between group resolution and
   `assignMany`, all-or-nothing error listing people on leave for `assignDate`. Legacy
   assignments untouched (ON CONFLICT DO NOTHING already guarantees "only new").
6. **Badges**: decorate `DaySummary` rows + mis-tareas session + PM ausentes with official
   leave covering the relevant date; tiny badge component (reuse `Badge`) in
   DailyTaskSummary / DailyTaskPmView / TaskCard header / AusentesCard rows.
7. **UI**: LeaveTimeline v2 in place (option A of 3.7) with holiday/weekend shading,
   lane-packing, day-click details, PF distinction; both calendar pages inherit.
8. **Docs**: entry in `docs/architecture.md` (project rule, dated) + tests offline with
   fixtures (lock rule, matching, merge, block, ausentes decoration) on temp DBs.

## 5. OPEN QUESTIONS (for propose — do NOT block the change)

1. **Real PeopleForce payload**: exact shape of `entries[]` (per-day? half-day?), date
   format, `state` values, pagination, `leave_type` vocabulary, and whether `approvals[]`
   lives per request. Must capture ONE real response with the API key early in apply and
   freeze it as `tests/fixtures/peopleforce-*.json` for offline tests.
2. Half-day/partial leaves: block assignments that day? (v1 default: any official leave
   covering the date blocks; refine if fixtures show per-day detail.)
3. Unmatched report UI: minimal PM-only list vs calendar-page banner (recommend PM-only
   read; supervisors get noise otherwise).
4. PM drilldown (`app/pm/[userId]/page.tsx`) absence list: merge PF rows (recommend yes) or
   leave as manual-only.
5. Should the lazy `ensurePeopleForceCached` also run on `/daily-tasks` reads, or only the
   block check? (Recommend: block check uses cached data + ensures freshness — same call.)
6. Non-official (single-approver) leaves: drop at ingest vs store with official=0 for a
   future PM review surface (recommend store official=0 rows but exclude from every
   product query — cheap and reversible).

## 6. RISKS

1. **Payload assumptions** (entries/half-days/pagination) could force a data-model tweak
   after the first real fetch — mitigate: fixture-first tests and one early manual fetch in
   apply; keep normalization isolated behind the service boundary.
2. **Key exposure**: prod key only on the VPS worker env + Vercel only if lazy/cron route
   enabled there; never in client code; guard the route with CRON_SECRET.
3. **Morning race** (leave approved overnight, assignment at 09:01 before worker tick):
   mitigated by lazy ensure; residual window of a few minutes acceptable, flag in spec.
4. **Double representation**: manual time_off license + PF leave for the same person/date
   renders two bars — visual distinction + read-only PF rows; dedupe is out of scope v1.
5. **TimeOffEntry shared type**: `source` addition must stay optional to avoid breaking
   time-off/vacation call sites (8 consumers).
6. **LeaveTimeline v2** risks regressions in the PM calendar and the latent
   vacation-cell-calendar caller — keep `barMeta` contract and test by type-check + the two
   page renders; no component tests exist today for it (flag).
7. **Unmatched employees** (no people row / no Google email / name mismatch) silently miss
   calendars unless the report surface ships — keep the report table in the same change.
8. **Ausentes exclusions** in pm-dashboard are hardcoded test pairs — leave logic untouched;
   only decorate.

## Key Files
- `lib/db/migrations/041_holidays.sql`, `046_holiday_removals.sql` — cache/meta pattern to mirror
- `lib/services/holidays.ts`, `lib/db/repos/holidays.ts` — refresh-if-stale + injectable fetch pattern
- `scripts/sync-worker.ts` — worker tick; `runHolidayRefreshIfDue` (196) is the template
- `app/api/cron/holidays/route.ts` — CRON_SECRET force route template
- `lib/services/timeoff.ts`, `lib/db/repos/timeoff.ts`, `lib/db/migrations/001_init.sql:67` — manual domain (untouched)
- `lib/domain/timeoff.ts` — `TimeOffEntry` (source field here)
- `components/feature/leave-timeline.tsx`, `app/calendar/page.tsx`, `app/pm/[userId]/calendar/page.tsx` — calendar merge + UI v2
- `lib/services/daily-tasks.ts` (assignTasks 111, buildSummary 284), `lib/actions/daily-tasks.ts:102` — block + summary decoration
- `lib/db/repos/task-assignments.ts:57` (assignMany, untouched), `tests/task-assignments*.test.ts`
- `components/feature/daily-task-summary.tsx`, `daily-task-pm-view.tsx`, `daily-task-assign.tsx`, `app/mis-tareas/page.tsx` — badges
- `lib/services/pm-dashboard.ts:479-538`, `components/feature/pm-dashboard/alert-cards.tsx:210` — ausentes decoration
- `lib/db/repos/people.ts:43-52`, `lib/db/repos/members.ts:132-147`, `lib/domain/person.ts` (normalizePersonName) — matching
- `tests/helpers/db.ts`, `openspec/config.yaml` (test command), `docs/architecture.md` — test/doc conventions
