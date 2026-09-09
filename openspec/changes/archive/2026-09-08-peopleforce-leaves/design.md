# Design: peopleforce-leaves — PeopleForce leave sync

## Technical Approach

Clone the holidays pattern (meta-gated 1x/day refresh, injectable fetch, VPS tick, CRON_SECRET route) but store person-scoped mirrors instead of a tenant cache. Ingest normalizes the PF payload (officiality gate, day-spread with half-day), matches once email→person→member, upserts by PF id within today−7d→+60d, and reads via `buildPeopleForceEntries` merged into both calendars. `assignTasks` blocks new assignments through an all-or-nothing pre-insert check. REQ-1..REQ-8 from `spec.md` are the source of truth.

## Architecture Decisions

| # | Decision | Options considered | Choice | Rationale |
|---|---|---|---|---|
| D1 | Storage | time_off rows vs mirror tables | Mirror tables (058) | REQ-3: PF data never in `time_off`; read-only mirror, manual domain untouched. Additive, reversible. |
| D2 | `peopleforce_leaves` shape | store full range only vs per-day rows | Range + `half_day` column | Per-day rows bloat; half-day is per-entry metadata from `entries[]` — store derived `half_day` ('morning'/'afternoon'/NULL) instead of parsing `raw_json` per read. PK = PF id (external, no AUTOINCREMENT). |
| D3 | Officiality gate | at read time vs at ingest | Pure `isOfficialLeave()` at ingest | REQ-1 locked: both 333408 AND 333401 `approved`; 331174 never counts. Only official rows are stored (`official`=1 defensive); non-official never reach product queries. |
| D4 | Matching | per-read vs once at ingest | Once at ingest | email→`getPersonByEmail` (COLLATE NOCASE) → personId → `getMemberByPersonGlobal` (1-row rule); fallback `normalizePersonName`→`getPersonByCanonical`; miss → `peopleforce_unmatched` (REQ-4), sync continues. |
| D5 | Refresh | always fetch vs meta day-marker | `refreshPeopleForceIfStale` day-marker (ART) | Clones holidays (`holidays_cache_meta` pattern); fail-open: no key/fetch error → warn + serve stale, never throws to UI. Lazy `ensurePeopleForceCached` on read paths closes the morning race (REQ-2). |
| D6 | Block point | inside repo vs service | `assignTasks` between group resolution and `assignMany` | Single choke point after `uniquePersonIds` is final; all-or-nothing since no insert happened yet; legacy `ON CONFLICT` skip keeps pre-existing rows untouched (REQ-6). |
| D7 | Merge contract | new component vs extend `TimeOffEntry` | Optional `source?: 'manual'\|'peopleforce'` | Back-compat: manual callers untouched; PF entries id `pf-<id>` (no collision with UUIDs), type `license`, note = PF leave_type, status `approved`. |
| D8 | LeaveTimeline v2 | fork vs in-place | In-place upgrade, optional props | Both calendars + latent `vacation-cell-calendar` inherit; `barMeta`/`hideLegend` contract unchanged (REQ-5). Pure helpers (`packLanes`, day-popover data) extracted for offline tests. |

## Data Flow

```
PF API ← fetchJson(deps, injectable) — GET /leave_requests?starts_on&ends_on
   │  (Bearer PEOPLEFORCE_API_KEY, server-only)
   ▼
normalize (isOfficialLeave, day-spread, half_day) → match (email→person→member, fallback name)
   ▼
upsert peopleforce_leaves (PK pf id) + window cleanup −7d/+60d + peopleforce_sync_meta.last_sync + unmatched
   ▼
buildPeopleForceEntries(globalMembers) → TimeOffEntry[] (source 'peopleforce')
   ▼
calendar pages (supervisor + PM) & PM drilldown: manual ∪ PF → LeaveTimeline v2
   ▼
assignTasks: assertNoneOnOfficialLeave(personIds, assignDate) → block w/ names; DaySummary/ausentes badges
```

## File Changes

| File | Action | Description |
|------|--------|-------------|
| `lib/db/migrations/058_peopleforce_leaves.sql` | Create | 3 tables + index `(person_id, starts_on, ends_on)` |
| `lib/db/schema.ts` | Modify | `PeopleForceLeaveRow`, `PeopleForceUnmatchedRow` |
| `lib/db/repos/peopleforce.ts` | Create | upsert/get-by-range/meta/unmatched/delete-outside-window; `listOfficialOnDate(personIds, date)` |
| `lib/services/peopleforce.ts` | Create | fetch+nomalize+matching, `refreshPeopleForceIfStale`, `ensurePeopleForceCached`, `buildPeopleForceEntries`, `assertNoneOnOfficialLeave` |
| `lib/domain/timeoff.ts` | Modify | `source?` field |
| `lib/services/timeoff.ts` | Modify | `listCalendarEntries(userId)` = manual ∪ PF (lazy-ensures) |
| `lib/services/daily-tasks.ts` | Modify | block check + `DaySummary.leaveByPerson` |
| `lib/services/pm-dashboard.ts` | Modify | `ausentes[].onLeave` flag |
| `scripts/sync-worker.ts` | Modify | `runPeopleForceRefreshIfDue` (day-marker, fail-open) |
| `app/api/cron/peopleforce/route.ts` | Create | force refresh, CRON_SECRET auth (extracted pure helper) |
| `components/feature/leave-timeline.tsx` | Modify | v2: shading, lane-packing, day popover, PF styling, legend |
| `components/feature/daily-task-summary.tsx`, `daily-task-pm-view.tsx` | Modify | Licencia badge (person row) |
| `app/mis-tareas/page.tsx` | Modify | Licencia badge (session person) |
| `components/feature/pm-dashboard/alert-cards.tsx` | Modify | Licencia badge on ausentes; never hidden |
| `app/calendar/page.tsx`, `app/pm/[userId]/calendar/page.tsx` | Modify | `listCalendarEntries` + holidays prop |
| `tests/fixtures/peopleforce-leave-requests.json` | Create | Real payload frozen (first apply step) |
| `tests/peopleforce-sync.test.ts`, `tests/peopleforce-block.test.ts`, `tests/peopleforce-timeline.test.ts` | Create | Offline suites |
| `docs/architecture.md` | Modify | Dated entry (2026-09-08) |

## Interfaces / Contracts

```ts
// lib/services/peopleforce.ts
type PeopleForceDeps = { fetchJson?: (url: string, init?: RequestInit) => Promise<PeopleForcePayload> }
export function isOfficialLeave(approvals: { id: number; state: string }[]): boolean   // pure
export function normalizeLeaveRequests(payload: unknown): NormalizedLeave[]            // pure; day-spread + halfDay
export async function refreshPeopleForceIfStale(deps?: PeopleForceDeps, force = false): Promise<{fetched: boolean; matched: number; unmatched: number}>
export async function ensurePeopleForceCached(deps?: PeopleForceDeps): Promise<void>   // lazy 1x/day
export async function buildPeopleForceEntries(globalMembers: StoredMember[], from: string, to: string): Promise<TimeOffEntry[]>
export async function assertNoneOnOfficialLeave(personIds: string[], date: string): Promise<void> // throws listing names+date
export function isAuthorizedCronRequest(request: Request): boolean                     // pure, CRON_SECRET

// lib/domain/timeoff.ts
export type TimeOffEntry = { /* …existing… */ source?: "manual" | "peopleforce" }

// lib/db/repos/peopleforce.ts
export function listOfficialOnDate(personIds: string[], date: string): Promise<{personId: string; name: string; leaveType: string; halfDay: string | null}[]>
```

## Testing Strategy

| Layer | What to Test | Approach |
|-------|-------------|----------|
| Unit | `isOfficialLeave` (both/one/331174/pending), normalization (full/half-day), `packLanes`, popover dataset, `isAuthorizedCronRequest` (401/200) | Pure fn, node:test, no DB |
| Integration | upsert idempotent by PF id; window cleanup deletes out-of-window; email (case-insensitive) → person → member; canonical fallback; unmatched row; only official stored; `assignTasks` block (names+date, zero inserts, pre-existing rows untouched, group path); `DaySummary.leaveByPerson`; ausentes `onLeave` | temp DB (`tests/helpers/db.ts`), injected fetch, frozen fixture |
| E2E | N/A (no e2e layer) | — |

## Threat Matrix

N/A — no shell/subprocess/VCS/PR automation or executable-file classification boundary. The cron route is HTTP auth (covered by `isAuthorizedCronRequest` unit tests); the worker step is an in-process function call (meta-gated, fail-open).

## Migration / Rollout

No migration of existing data — 058 is additive, auto-applied by `lib/db/migrate.ts`. Rollback: remove worker tick + `PEOPLEFORCE_API_KEY`; lazy ensure skips without key; delete PF tables if needed. First apply step: capture ONE real payload → `tests/fixtures/peopleforce-leave-requests.json` before writing production code.

## Open Questions

- [ ] Real payload shape (`entries[]` values for half-day, pagination) — fixture-first blocks normalization until captured at apply start.
- [ ] PF `leave_type` values: mapped to `license` + note; confirm any type label is acceptable in the timeline.