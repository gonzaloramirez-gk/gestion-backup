# Spec: peopleforce-leaves — PeopleForce leave sync

**Delta (new capability `peopleforce-leaves`).** No prior capability specs — all ADDED. Locked invariants override the proposal on conflict.

## ADDED Requirements

### REQ-1: Official leave requires both approvers
A leave SHALL be official only when `approvals[]` holds `state:"approved"` for BOTH 333408 (Lobello Sofía) and 333401 (Lopez Sofía). 331174 MUST NOT count; pending/rejected/missing MUST NOT be official. Any `leave_type` counts.

- Scenario: GIVEN both approvals approved, WHEN ingesting, THEN stored as official.
- Scenario: GIVEN only 331174 approved, THEN not official, ignored.

### REQ-2: Refresh 1–2x/day with lazy ensure
Sync SHALL run 1–2x/day cloning holidays: day-marker meta, injectable fetch, VPS worker tick, CRON_SECRET force route. Read paths SHALL lazy-ensure so overnight approvals cannot escape the morning assignment window.

- Scenario: GIVEN a leave approved overnight, WHEN a morning read runs, THEN lazy ensure syncs first and the block applies.
- Scenario: GIVEN the worker missed its day, WHEN a calendar opens, THEN lazy ensure refreshes the data.

### REQ-3: Person-scoped storage; window −7d → +60d
Only official leaves SHALL be stored in person-scoped tables `peopleforce_leaves`, `peopleforce_sync_meta`, `peopleforce_unmatched` (058); PeopleForce data MUST NOT be written to `time_off`. Sync SHALL upsert by PF id within today−7d → today+60d and drop rows leaving the window.

- Scenario: GIVEN a stored leave ending before today−7d, WHEN the next sync runs, THEN deleted; starts beyond +60d not inserted.
- Scenario: GIVEN a completed sync, THEN only PeopleForce tables changed; `time_off` untouched.

### REQ-4: Matching chain; unmatched → PM-only report
Ingest SHALL match employee.email → `people.google_email` (COLLATE NOCASE) → person_id → member (`getMemberByPersonGlobal`); email miss falls back to `normalizePersonName`. No match MUST land in `peopleforce_unmatched`, leave not stored, and the sync MUST continue.

- Scenario: GIVEN employee.email equals google_email (case-insensitive), THEN stored for that person.
- Scenario: GIVEN an email miss, THEN a canonical-name hit stores the leave via the fallback; otherwise an unmatched row is written.

### REQ-5: Calendar merge + LeaveTimeline v2 (barMeta kept)
Supervisor calendar, PM calendar, and PM drilldown SHALL merge official leaves overlapping the visible month as read-only member-scoped `TimeOffEntry` rows (`source:'peopleforce'`). Both SHALL render a timeline visibly better than today (shading, lane packing, day-click who/why, distinct PF bars), keeping the `barMeta` contract.

- Scenario: GIVEN a member on official leave, WHEN the calendar loads, THEN a read-only bar appears on the member's row.
- Scenario: GIVEN both calendars render v2, THEN merged PF rows appear; `barMeta` callers work unchanged.

### REQ-6: assignTasks blocks only NEW assignments
`assignTasks` SHALL reject the whole call when any resolved person has an official leave covering `assignDate`, listing names and date. Pre-existing rows MUST stay untouched.

- Scenario: GIVEN a resolved person on official leave for assignDate, WHEN submitting new assignments, THEN the whole call errors with names and date; nothing is inserted.
- Scenario: GIVEN an existing row for that person/date, WHEN re-attempted, THEN the legacy ON CONFLICT skip applies; the row is unchanged.

### REQ-7: Licencia badges; PM ausentes never hidden
SHALL render a Licencia badge where a person has an official leave covering the relevant date: DaySummary rows (DailyTaskSummary, DailyTaskPmView) and /mis-tareas (session person). Ausentes on official leave MUST stay listed, flagged onLeave; counts unchanged; test exclusions untouched.

- Scenario: GIVEN a person on official leave that day, WHEN DaySummary renders, THEN the badge shows; tasks stay listed.
- Scenario: GIVEN an ausente on official leave on `hasta`, THEN they stay listed with the badge.

### REQ-8: Fixture-first payload; server-only key; docs entry
Apply SHALL capture ONE real PeopleForce response frozen as `tests/fixtures/peopleforce-*.json`; tests MUST run offline (node:test on a temp DB, injected fetch). `PEOPLEFORCE_API_KEY` MUST live only in server envs; the force route SHALL require `CRON_SECRET`; a dated `docs/architecture.md` entry SHALL be added.

- Scenario: GIVEN fixture and seeded temp DB, THEN tests use no network or real key.
- Scenario: GIVEN a client build, THEN no PEOPLEFORCE_API_KEY appears in its output.
