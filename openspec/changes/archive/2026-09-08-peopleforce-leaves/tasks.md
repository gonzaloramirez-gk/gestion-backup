# Tasks: peopleforce-leaves — PeopleForce leave sync

## Review Workload Forecast

| Field | Value |
|-------|-------|
| Estimated changed lines | 1100–1400 |
| 400-line budget risk | High |
| Chained PRs recommended | Yes |
| Suggested split | PR 1 sync → PR 2 merge+timeline v2 → PR 3 guards+badges |
| Delivery strategy | ask-on-risk |
| Chain strategy | pending |

**RESOLVED at apply**: user accepted `size:exception` (single delivery, no chaining). Delivery strategy: `exception-ok` → `size:exception`.

### Suggested Work Units

| Unit | Goal | Likely PR | Focused test command | Runtime harness | Rollback boundary |
|------|------|-----------|----------------------|-----------------|-------------------|
| 1 | Sync module: fixture, 058, repo/service, worker, cron | PR 1 | `node --import tsx --test --test-force-exit "tests/peopleforce-sync.test.ts"` | `node --import tsx scripts/sync-worker.ts` + cron route with CRON_SECRET | Remove worker tick + PEOPLEFORCE_API_KEY; drop 058 tables |
| 2 | Merge in `listAllTimeOff` (3 surfaces) + TimeOffItem source-aware + LeaveTimeline v2 | PR 2 | `node --import tsx --test --test-force-exit "tests/peopleforce-timeline.test.ts"` | `npm run dev` → /calendario + PM drilldown (seeded fixture) | Revert merge + component changes |
| 3 | assignTasks block + badges + docs entry | PR 3 | `node --import tsx --test --test-force-exit "tests/peopleforce-block.test.ts"` | `npm run dev` → assign on leave date → error with names+date | Revert block call + badge render |

## Phase 1: Fixture & Foundation

- [x] 1.1 Capture ONE real PF response → `tests/fixtures/peopleforce-leave-requests.json` (hard gate; normalization blocked until frozen)
- [x] 1.2 Create `lib/db/migrations/058_peopleforce_leaves.sql`: 3 tables + index `(person_id, starts_on, ends_on)`
- [x] 1.3 Add `PeopleForceLeaveRow` / `PeopleForceUnmatchedRow` to `lib/db/schema.ts`

## Phase 2: Sync Core (TDD)

- [x] 2.1 RED `tests/peopleforce-sync.test.ts`: `isOfficialLeave` (both/one/331174/pending), half-day spread, email→person→member, canonical fallback, unmatched, window −7d/+60d cleanup (temp DB `tests/helpers/db.ts`, injected fetch, fixture)
- [x] 2.2 Create `lib/db/repos/peopleforce.ts`: upsert by PF id, get-by-range, meta, unmatched, delete-outside-window, `listOfficialOnDate(personIds, date)`
- [x] 2.3 Create `lib/services/peopleforce.ts`: `isOfficialLeave`, `normalizeLeaveRequests`, `refreshPeopleForceIfStale` (day-marker, fail-open), `ensurePeopleForceCached`, `buildPeopleForceEntries`, `assertNoneOnOfficialLeave`, `isAuthorizedCronRequest`
- [x] 2.4 Add `source?: "manual" \| "peopleforce"` to `TimeOffEntry` (`lib/domain/timeoff.ts`)

## Phase 3: Merge & Timeline (gatekeeper MED-1)

- [x] 3.1 Merge manual ∪ PF inside `listAllTimeOff` (`lib/services/timeoff.ts`), lazy `ensurePeopleForceCached`
- [x] 3.2 Cover the 3 real surfaces: `app/calendar/page.tsx`, `app/pm/[userId]/calendar/page.tsx`, `app/pm/[userId]/page.tsx` (PmDrilldown `timeOff`)
- [x] 3.3 RED `tests/peopleforce-timeline.test.ts`: PF rows read-only, id `pf-<id>`, type `license`, status `approved`, note = PF leave_type
- [x] 3.4 Make `TimeOffItem` source-aware (gatekeeper MED-2): hide Editar/Eliminar for `source:'peopleforce'` (`components/feature/time-off-item.tsx`)
- [x] 3.5 LeaveTimeline v2 (`components/feature/leave-timeline.tsx`): shading, `packLanes`, day popover, distinct PF bars, legend; `barMeta`/`hideLegend` unchanged
- [x] 3.6 `scripts/sync-worker.ts` `runPeopleForceRefreshIfDue` + `app/api/cron/peopleforce/route.ts` (CRON_SECRET auth)

## Phase 4: Guards & Badges

- [x] 4.1 RED `tests/peopleforce-block.test.ts`: assignTasks rejects with names+date, zero inserts; pre-existing rows untouched
- [x] 4.2 Block in `lib/services/daily-tasks.ts` `assignTasks`: `assertNoneOnOfficialLeave` after `uniquePersonIds`, before insert; `DaySummary.leaveByPerson`
- [x] 4.3 Badges: `daily-task-summary.tsx`, `daily-task-pm-view.tsx`, `app/mis-tareas/page.tsx`; `ausentes[].onLeave` in `lib/services/pm-dashboard.ts` + `alert-cards.tsx` (never hidden)
- [x] 4.4 Dated `docs/architecture.md` entry (2026-09-08)