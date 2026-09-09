# Proposal: peopleforce-leaves — PeopleForce leave sync

## Intent
Sync approved PeopleForce leaves daily so leaves surface where they matter: supervisor cell calendar, PM absences, blocking NEW task assignments, and "Licencia" badges in daily-tasks/mis-tareas. Calendars must look better than today's LeaveTimeline (explicit requirement).

## Scope
### In
- Sync module + migration 058: separate person-scoped tables `peopleforce_leaves`, `peopleforce_sync_meta`, `peopleforce_unmatched`.
- Official = approvals `state:"approved"` for BOTH 333408 AND 333401 (331174 never counts); ANY approved leave_type; window today−7d → today+60d.
- Matching email → `google_email` → personId → member; fallback normalized name; unmatched → report (PM-only view, confirmed decision).
- Sync 1x–2x/day (holidays clone): injectable fetch, VPS worker day-marker, CRON_SECRET force route, lazy ensure on read paths.
- Block NEW assignments in `assignTasks` (all-or-nothing, lists names); pre-existing rows untouched.
- "Licencia" badges: DailyTaskSummary, DailyTaskPmView, mis-tareas; PM ausentes flagged onLeave, never hidden.
- LeaveTimeline v2 (better UI) for both calendars.
- First apply step: capture ONE real payload, freeze as `tests/fixtures/peopleforce-*.json`.
- Offline tests + dated `docs/architecture.md` entry.

### Out
- Editing/deleting PF leaves (read-only mirror); manual `time_off` untouched; dedupe manual-vs-PF overlap; non-official leaves hidden from product queries; Vercel crons (worker stays on VPS); commit/push (user decides delivery — none today).

## Capabilities
### New Capabilities
- `peopleforce-leaves`: PF fetch/sync/storage/matching, calendar merge, assignment block, leave badges.
### Modified Capabilities
- None (`openspec/specs/` is empty; no existing capability specs).

## Approach
Clone holidays pattern: `lib/services/peopleforce.ts` + `lib/db/repos/peopleforce.ts`; `refreshPeopleForceIfStale({fetch})` meta-gated 1x/day; worker `runPeopleForceRefreshIfDue` in `isWorkTime`; `app/api/cron/peopleforce` force route (CRON_SECRET); lazy ensure on calendar/daily-tasks reads closes the morning race. Ingest = windowed upsert by PF id, official gate, person-scoped; matching once at ingest. Read: `buildPeopleForceEntries` → member-scoped `TimeOffEntry` with `source:'peopleforce'`, concat into both calendars + PM drilldown; PF rows read-only. Block: `assignTasks` checks official leaves for assignDate → error listing names. Badges decorate DaySummary/mis-tareas/ausentes. LeaveTimeline v2 in place so both pages inherit.

## Affected Areas
| Area | Impact | Description |
|------|--------|-------------|
| `lib/db/migrations/058_peopleforce_leaves.sql` | New | PF tables + sync meta + unmatched |
| `lib/services/peopleforce.ts`, `lib/db/repos/peopleforce.ts` | New | Sync/merge/matching/block queries |
| `scripts/sync-worker.ts` | Modified | `runPeopleForceRefreshIfDue` tick |
| `app/api/cron/peopleforce/route.ts` | New | CRON_SECRET force fallback |
| `lib/services/daily-tasks.ts` | Modified | Leave block + DaySummary decoration |
| `components/feature/leave-timeline.tsx` + 2 calendar pages | Modified | PF merge + v2 UI |
| daily-task-summary / pm-view / mis-tareas | Modified | Licencia badges |
| `lib/services/pm-dashboard.ts` + alert-cards | Modified | Ausentes onLeave decoration |
| `docs/architecture.md` | Modified | Dated entry |

## Risks
| Risk | Likelihood | Mitigation |
|------|------------|------------|
| Real payload shape (entries/half-day/pagination) differs | High | Fixture-first; capture payload at apply start; isolate normalization |
| Morning race (approval overnight, assign 09:01) | Med | Lazy ensure; residual minutes accepted, flag in spec |
| Key exposure | Low | Key only in server env; CRON_SECRET on route |
| LeaveTimeline v2 regressions (PM + latent caller) | Med | Keep `barMeta` contract; type-check + page renders |

## Rollback Plan
Migration 058 is additive/reversible; disable sync by removing worker tick and `PEOPLEFORCE_API_KEY` (lazy ensure skips without it); manual `time_off` domain unaffected; delete PF tables if needed.

## Dependencies
- Validated PeopleForce payload (captured at apply start); `PEOPLEFORCE_API_KEY` (.env.local → VPS/Vercel); `CRON_SECRET` for force route.

## Success Criteria
- [ ] Official leaves of matched persons render in supervisor + PM calendars and PM drilldown.
- [ ] `assignTasks` rejects NEW assignment to anyone on approved leave (names listed); existing rows unchanged.
- [ ] Licencia badge shows in daily-tasks, mis-tareas, and PM ausentes (never filtered out).
- [ ] Unmatched employees visible in PM report.
- [ ] Both calendars look visibly better than the previous LeaveTimeline.
- [ ] Offline tests green; `docs/architecture.md` updated (dated).
