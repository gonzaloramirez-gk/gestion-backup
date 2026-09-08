```yaml
schema: gentle-ai.verify-result/v1
evidence_revision: sha256:33d5afcab723996477847eb03807f2f3c43b20f2a2257053def2b089647cf7b7
verdict: pass
blockers: 0
critical_findings: 0
requirements: 8/8
scenarios: 16/16
test_command: npm test
test_exit_code: 0
test_output_hash: sha256:404fb90a3a968bec9e413a4ca2b31fed8907ddad9c18d574329f100b52029c26
build_command: npx next build
build_exit_code: 0
build_output_hash: sha256:f7d47a891d2e7250e63f7a009e17e618cb66da0a228ae3182e21ec0d93feaba3
```

## Verification Report

**Change**: peopleforce-leaves
**Version**: delta (new capability, all ADDED)
**Mode**: Strict TDD (openspec/config.yaml `strict_tdd: true` + node:test runner)

### Completeness
| Metric | Value |
|--------|-------|
| Tasks total | 17 |
| Tasks complete | 17 |
| Tasks incomplete | 0 |

### Build & Tests Execution
**Build**: âœ… Passed
```text
npx next build â†’ exit 0 â€” "Compiled successfully in 17.9s"; /api/cron/peopleforce registered;
zero type errors (stale .next/types/validator.ts app/guaridas errors regenerated away, as expected);
no PEOPLEFORCE_API_KEY in build output (grep .next â†’ NO_LEAK_IN_BUILD_OUTPUT).
```

**Tests**: âœ… 544 passed / 0 failed / 0 skipped (exit 0)
```text
npm test â†’ node --import tsx --test --test-force-exit "tests/**/*.test.ts"
tests 544 Â· suites 156 Â· pass 544 Â· fail 0 Â· cancelled 0 Â· skipped 0 Â· duration 29.0s
Focused suites: peopleforce-sync 23 âœ“ Â· peopleforce-timeline 7 âœ“ Â· peopleforce-block 10 âœ“ (40/40)
Known flake (slack-notifications.test.ts): ECONNRESET/fetch-failed traces from the real-network stub
appeared in the log this run (same signature, lines 253/265) but all assertions PASSED â€” flake did not
tip; identical pre-existing signature documented in apply-progress (fails intermittently on baseline).
```

**Coverage**: âž– Not available (config: `coverage.available: false`, threshold 0)

### Spec Compliance Matrix
| Requirement | Scenario | Test | Result |
|-------------|----------|------|--------|
| REQ-1 Official requires both approvers | GIVEN both approvals approved â†’ stored official | `tests/peopleforce-sync.test.ts > isOfficialLeave "es oficial SOLO con 333408 Y 333401 approved"` + `normalizeLeaveRequests` + fixture test (only 4620281 stored) | âœ… COMPLIANT |
| REQ-1 | GIVEN only 331174 approved â†’ not official, ignored | `tests/peopleforce-sync.test.ts > isOfficialLeave "331174 (Pamela) NUNCA cuenta"` + "solo se persisten oficiales" (4002 no stored) | âœ… COMPLIANT |
| REQ-2 Refresh 1â€“2x/day lazy ensure | GIVEN leave approved overnight â†’ morning read syncs first, block applies | `tests/peopleforce-sync.test.ts > "day-marker: segundo refresh no fetchea"` (meta last_sync, 1 fetch) + `tests/peopleforce-block.test.ts` assignTasks (ensureâ†’block ordering in `lib/services/daily-tasks.ts:133-134`) | âœ… COMPLIANT |
| REQ-2 | GIVEN worker missed day â†’ calendar open lazy-ensures | `tests/peopleforce-timeline.test.ts > buildPeopleForceEntries` (lazy ensure in `lib/services/timeoff.ts:33`) + day-marker test | âœ… COMPLIANT |
| REQ-3 Person-scoped storage; window âˆ’7d/+60d | GIVEN stored leave ending before âˆ’7d â†’ deleted; beyond +60d not inserted | `tests/peopleforce-sync.test.ts > "ventana âˆ’7d/+60d"` (6002/6003 rejected) + `"cleanup: fila que saliÃ³ de la ventana se borra"` | âœ… COMPLIANT |
| REQ-3 | GIVEN completed sync â†’ only PF tables changed; time_off untouched | `tests/peopleforce-sync.test.ts > "solo se persisten oficiales; time_off queda INTACTO"` (manual count stays 1) | âœ… COMPLIANT |
| REQ-4 Matching chain; unmatched â†’ PM report | GIVEN email equals google_email (case-insensitive) â†’ stored for that person | `tests/peopleforce-sync.test.ts > "matchea employee.email â†’ google_email (case-insensitive)"` (Veronica.Cedeno@GrupoKelsoft.com vs lowercase seed) | âœ… COMPLIANT |
| REQ-4 | GIVEN email miss â†’ canonical-name hit stores; else unmatched row, sync continues | `tests/peopleforce-sync.test.ts > "fallback normalizePersonName"` + `"sin match â†’ peopleforce_unmatched y el sync continÃºa"` | âœ… COMPLIANT |
| REQ-5 Calendar merge + LeaveTimeline v2 | GIVEN member on official leave â†’ read-only bar on member's row | `tests/peopleforce-timeline.test.ts > "id pf-<id>, type license, status approved, note, source peopleforce"` + `"solo oficiales y person-scoped"`; surfaces: `app/calendar/page.tsx:35`, `app/pm/[userId]/calendar/page.tsx:43`, `app/pm/[userId]/page.tsx:45` (all via `listAllTimeOff`, `lib/services/timeoff.ts:27-35`) | âœ… COMPLIANT |
| REQ-5 | GIVEN both calendars render v2 â†’ merged PF rows; barMeta callers unchanged | `leave-timeline.tsx:333` (`barMeta ? barMeta(entry) : â€¦` preserved), v2 features (packLanes L187, day popover L443-487, PF_META L46-50, legend L392-416); `packLanes`/`entriesForDay` tests; build compiles all consumers | âœ… COMPLIANT |
| REQ-6 assignTasks blocks only NEW assignments | GIVEN person on official leave for assignDate â†’ whole call errors names+date; nothing inserted | `tests/peopleforce-block.test.ts > "error con nombre y fecha; cero inserts"` + `"all-or-nothing: UNA persona tumba la llamada"` + `"nombres separados por coma"` + `"path de grupo"` | âœ… COMPLIANT |
| REQ-6 | GIVEN existing row for person/date â†’ legacy ON CONFLICT skip applies | `tests/peopleforce-block.test.ts > "filas pre-existentes quedan INTACTAS"` (count stays 1) + `"ON CONFLICT legacy sigue aplicando"` (second call skipped:0) | âœ… COMPLIANT |
| REQ-7 Licencia badges; PM ausentes never hidden | GIVEN person on official leave that day â†’ DaySummary badge shows; tasks stay listed | `tests/peopleforce-block.test.ts > "DaySummary.leaveByPerson"` (leaveType set; `summary.total===1` in empty case) + badges `daily-task-summary.tsx:167-173`, `daily-task-pm-view.tsx:178-184`, `app/mis-tareas/page.tsx:115-130` | âœ… COMPLIANT |
| REQ-7 | GIVEN ausente on official leave on `hasta` â†’ stays listed with badge | `tests/peopleforce-block.test.ts > "ausente con licencia oficial en hasta â†’ onLeave: true"` (deepEqual full list, never filtered; `pm-dashboard.ts:532-551`) + approval test `tests/pm-dashboard.test.ts:426` (`onLeave: false`) | âœ… COMPLIANT |
| REQ-8 Fixture-first; server-only key; docs | GIVEN fixture and seeded temp DB â†’ tests offline, no network/key | fixture `tests/fixtures/peopleforce-leave-requests.json` (150,415 B, real HTTP 200, `__meta`) used in `peopleforce-sync.test.ts:466-481`; injected fetch + temp DB (`tests/helpers/db.ts`) in all 3 suites | âœ… COMPLIANT |
| REQ-8 | GIVEN a client build â†’ no PEOPLEFORCE_API_KEY in output | `npx next build` exit 0 + grep `.next/static|server` â†’ NO_LEAK_IN_BUILD_OUTPUT; key only read server-side (`lib/services/peopleforce.ts:122-131`); cron route fail-closed (`isAuthorizedCronRequest` test: undefined secret â†’ false) | âœ… COMPLIANT |

**Compliance summary**: 16/16 scenarios compliant

### Correctness (Static Evidence)
| Requirement | Status | Notes |
|------------|--------|-------|
| REQ-1 | âœ… Implemented | `isOfficialLeave(approvals, leaveState)` `lib/services/peopleforce.ts:61-65` â€” leave state gate added from fixture evidence (4654127/4706621 pending with both approvals) |
| REQ-2 | âœ… Implemented | day-marker meta `peopleforce_sync_meta`, `refreshPeopleForceIfStale` (injectable fetch, fail-open), `ensurePeopleForceCached` in listAllTimeOff/assignTasks/buildSummary, worker tick `runPeopleForceRefreshIfDue` (`scripts/sync-worker.ts:217-226,298`), cron route `app/api/cron/peopleforce/route.ts` |
| REQ-3 | âœ… Implemented | migration 058 (3 tables + index `(person_id, starts_on, ends_on)`), upsert by PF id `ON CONFLICT`, `deletePeopleForceLeavesOutsideWindow`, PF data never written to time_off |
| REQ-4 | âœ… Implemented | `matchEmployee` chain emailâ†’google_email (NOCASE)â†’personâ†’member global; canonical fallback; unmatched upsert, sync continues |
| REQ-5 | âœ… Implemented | merge in `listAllTimeOff` (gatekeeper MED-1), `TimeOffEntry.source?`, TimeOffItem source-aware (MED-2, `time-off-item.tsx:117`), LeaveTimeline v2 (shading, packLanes, day popover, PF bars, legend; barMeta/hideLegend unchanged) |
| REQ-6 | âœ… Implemented | `assertNoneOnOfficialLeave` after `uniquePersonIds` before any insert (`daily-tasks.ts:133-134`) â€” all-or-nothing, pre-existing rows untouched |
| REQ-7 | âœ… Implemented | `DaySummary.leaveByPerson`, badges in 3 surfaces, `ausentes[].onLeave` flag â€” ausentes never filtered (`pm-dashboard.ts:532-551`), counts unchanged |
| REQ-8 | âœ… Implemented | fixture frozen; offline suites; key server-only; CRON_SECRET fail-closed; dated `docs/architecture.md` entry (2026-09-08, lines 221-244) |

### Coherence (Design)
| Decision | Followed? | Notes |
|----------|-----------|-------|
| D1 Mirror tables (058), never time_off | âœ… Yes | migration 058 + tests assert time_off untouched |
| D2 Range + half_day, PK = PF id | âœ… Yes | schema matches; half_day derived from entries[] (null in fixture) |
| D3 Pure isOfficialLeave() at ingest | âœ… Yes | `official`=1 defensive column |
| D4 Match once at ingest, NOCASE email, canonical fallback | âœ… Yes | `matchEmployee` |
| D5 Meta day-marker, fail-open, lazy ensure | âœ… Yes | meta last_sync ART; no key/fetch error â†’ stale, never throws |
| D6 Block between group resolution and assignMany | âœ… Yes | `daily-tasks.ts:120-134` |
| D7 source? optional; id pf-<id>, type license, status approved, note = leave_type | âœ… Yes | `buildPeopleForceEntries` + timeline contract tests |
| D8 In-place LeaveTimeline v2, optional props, pure helpers | âœ… Yes | `lib/domain/timeline.ts` (packLanes, entriesForDay), barMeta/hideLegend preserved |
| D9 (implicit) fixture-first capture | âœ… Yes | 150 KB real payload frozen with `__meta` |

### TDD Compliance
| Check | Result | Details |
|-------|--------|---------|
| TDD Evidence reported | âœ… | Full TDD Cycle Evidence table in apply-progress (17 task rows, RED/GREEN/TRIANGULATE/REFACTOR + safety net) |
| All tasks have tests | âœ… | 16/17 tasks mapped to test files; 1.1 (fixture) and 1.2/1.3 (structural) verified by suites that consume them |
| RED confirmed (tests exist) | âœ… | 3/3 test files exist and run: peopleforce-sync (23), peopleforce-timeline (7), peopleforce-block (10) |
| GREEN confirmed (tests pass) | âœ… | 40/40 focused tests pass in full-suite execution |
| Triangulation adequate | âœ… | isOfficialLeave 5 cases, normalize 4, matching 3, window 2, packLanes 3, assignTasks 6, ausentes 2, cron auth 3 |
| Safety Net for modified files | âœ… | full suite green (544 pass); modified `tests/pm-dashboard.test.ts` approval updated (426) per REQ-7 contract |

**TDD Compliance**: 6/6 checks passed

---

### Test Layer Distribution
| Layer | Tests | Files | Tools |
|-------|-------|-------|-------|
| Unit | 14 | 2 | node:test (isOfficialLeave, normalize, packLanes, entriesForDay, isAuthorizedCronRequest) |
| Integration | 26 | 3 | node:test + temp DB (`tests/helpers/db.ts`) + injected fetch + fixture |
| E2E | 0 | 0 | not installed (capability: e2e unavailable) |
| **Total** | **40** | **3** | |

---

### Changed File Coverage
Coverage analysis skipped â€” no coverage tool detected (`openspec/config.yaml` `coverage.available: false`). Not a failure per module rules.

---

### Assertion Quality
âœ… All assertions verify real behavior â€” audit of the 3 suites found zero trivial assertions: no tautologies, no ghost loops (all `for`/`map` over seeded, asserted-non-empty collections with companion non-empty tests), no type-only-alone assertions, no smoke-only renders; assertions use `assert.equal/deepEqual/rejects` on concrete values, error messages with date+names, and row counts. Injected fetch (no vi.mock) keeps mock/assertion ratio at 0.

---

### Quality Metrics
**Linter**: âš ï¸ 3 errors + 2 warnings â€” ALL pre-existing in `components/feature/daily-task-summary.tsx` (PersonColumn in render L157/352/353, setState-in-effect L407, unused imports L7/L9); `git diff` confirms the change is badge-only (L165-180), none of the lint issues are in the diff. Zero lint issues in the 18 other changed files.
**Type Checker**: âœ… No errors â€” `npx tsc --noEmit` exit 0 (the pre-existing `.next/types/validator.ts` `app/guaridas` errors were regenerated away by `next build`, as documented).

### Issues Found
**CRITICAL**: None
**WARNING**: None attributable to this change
- (informational) `tests/slack-notifications.test.ts` flake reproduced its ECONNRESET/fetch-failed traces this run but assertions still passed; same pre-existing signature as baseline (real network inside stub fetch) â€” no regression.
- (informational, user config pending) `CRON_SECRET` missing from `.env.local` â†’ cron route responds 401 fail-closed (expected, REQ-8); `PEOPLEFORCE_API_KEY` contains the `tu_key_de_peopleforce=` placeholder prefix â€” service reads the full var, so the sync may fail until the user sets the real token alone.

**SUGGESTION**:
- Apply-progress reports "539 pass / 1 fail" while this verify run measured 544 pass / 0 fail â€” total count differs by 4 and the flake did not tip; worth re-running `npm test` once more on the baseline to confirm the exact green count before archive.
- `vacation-cell-calendar` (latent `barMeta` consumer) has no runtime test; contract verified by build + source only (no component-test tooling available).

### Verdict
**PASS** â€” 17/17 tasks complete, 8/8 requirements and 16/16 scenarios compliant with runtime-passing coverage tests (544/544, exit 0), `next build` exit 0 with no key leak, API contract honored (single GET leave_requests + X-API-KEY), zero commits in the working tree as decided by the user, and Strict TDD evidence fully confirmed (6/6).