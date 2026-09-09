# Archive Report: peopleforce-leaves — PeopleForce leave sync

- **Change**: peopleforce-leaves
- **Archived**: 2026-09-08 → `openspec/changes/archive/2026-09-08-peopleforce-leaves/`
- **Mode**: hybrid (OpenSpec filesystem + Engram)
- **Delivery**: `size:exception` (user accepted single delivery, no chaining) — per tasks.md resolved decision
- **Commits**: ZERO — explicit user decision (no commit/push until the user decides)

## Final State (at close — Final-State Authority)

| Fact | Final value |
|------|-------------|
| Verify verdict | **PASS** — `sdd/peopleforce-leaves/verify-report` (Engram #998, persisted 2026-09-08 17:38) |
| Tests | **544/544 pass, 0 fail, 0 skipped** (exit 0); focused PF suites 40/40 (sync 23 + timeline 7 + block 10) |
| Build | `next build` exit 0 — compiled successfully; `/api/cron/peopleforce` registered; **no PEOPLEFORCE_API_KEY leak** in build output (grep → NO_LEAK_IN_BUILD_OUTPUT) |
| Type check | `tsc --noEmit` clean post-build (stale `.next/types/validator.ts` app/guaridas errors regenerated away) |
| API contract | Single GET `leave_requests` + `X-API-KEY` header, verified against the real endpoint |
| Findings | 0 blockers / 0 CRITICAL / 0 WARNING attributable to this change |
| Requirements | 8/8 compliant; scenarios 16/16 compliant |
| Tasks | 17/17 complete (`tasks.md` all `[x]`) |

Sources ranked per Final-State Authority: native verify report (#998) and launch-prompt final-state facts outrank intermediate snapshots. The apply-progress count ("539 pass / 1 fail") is an intermediate snapshot from apply time; the terminal count is the verify run's **544/544 (exit 0)**. The slack-notifications flake (ECONNRESET traces) is pre-existing on baseline and did not tip — not attributable to this change.

## Gates

### Native Review Receipt Gate
`reviewGate` is **structurally absent** — no review artifacts (transaction/ledger/receipt/gate-context) exist for this candidate in Engram or on the filesystem (search confirmed zero `sdd/peopleforce-leaves/review*` topics). No review was ever started for this candidate; receipt-driven development did not govern it. Archived under ordinary repository policy — nothing to read, nothing blocking.

### Task Completion Gate
- Persisted hybrid task artifact `openspec/changes/peopleforce-leaves/tasks.md`: **17/17 `[x]`, 0 unchecked** → gate PASSES.
- **Known bookkeeping gap (flagged, not silently repaired)**: the Engram tasks observation `sdd/peopleforce-leaves/tasks` (#996, persisted 2026-09-08 16:26 at planning time) still shows all 17 boxes unchecked — sdd-apply updated the filesystem `tasks.md` (the hybrid-mode persisted artifact) but never upserted the Engram observation. Per Final-State Authority it is an intermediate snapshot; completion is independently established by the filesystem `tasks.md`, apply-progress (#997), verify-report (#998), and the launch-prompt final-state facts. The orchestrator may re-run/correct sdd-apply to refresh #996, or accept this archive report as the terminal record — no archive-time checkbox reconciliation was performed because the orchestrator did not explicitly instruct it and the hybrid gate (filesystem artifact) already passed.
- The remaining `- [ ]` lines in `design.md` (Open Questions) and `proposal.md` (Success Criteria) are not implementation-task checkboxes; the open questions were resolved during apply (documented as deviations in apply-progress) and all success criteria are met per verify-report.

### CRITICAL gate
No CRITICAL issues in the verification report → archive not blocked. No user override needed or used.

## Spec Sync (repo convention)

The repository deliberately keeps **delta specs flat at `openspec/changes/{change}/spec.md`** and `openspec/specs/` **empty by design** (only `.gitkeep`) — the `orden-tareas-diarias` precedent, confirmed by the orchestrator's instruction. The delta spec (8 ADDED requirements, REQ-1..REQ-8) is therefore the full record for this new capability and was archived **verbatim** (byte-identical, see readback below). No `openspec/specs/{domain}/spec.md` was created; no main-spec merge was performed because the repo does not maintain main specs. This is a deliberate convention decision, not an intentional-partial archive.

## Mechanical Move Evidence (MANDATORY readback)

- Method: `mv` (change folder untracked in git → `git mv` inapplicable), source verified removed after move.
- Readback: recursive diff of pre-move snapshot vs archived tree with identical relative paths → **EMPTY output, exit 0** (the only passing evidence). First pass via `git diff --no-index` on differing root paths reported 100%-similarity renames (byte-identical content, path-only difference); the strict empty-diff readback with normalized relative paths confirmed zero differences.
- Per-file SHA-256: **all 7 files IDENTICAL** between snapshot and archive:
  - `apply-progress.md`, `design.md`, `explore.md`, `proposal.md`, `spec.md`, `tasks.md`, `verify-report.md`
- `archive-report.md` is additive-only (written after the move) and excluded from the comparison by contract.
- Active `openspec/changes/` no longer contains `peopleforce-leaves` (only `archive/` + `orden-tareas-diarias` remain).

## Engram Observation IDs (traceability)

| Artifact | Engram observation | Read |
|----------|--------------------|------|
| explore | #991 `sdd/peopleforce-leaves/explore` | full content (filesystem `explore.md`) |
| proposal | #992 `sdd/peopleforce-leaves/proposal` | full content (filesystem `proposal.md`) |
| spec | #993 `sdd/peopleforce-leaves/spec` | full content (filesystem `spec.md`) |
| design | #994 `sdd/peopleforce-leaves/design` | full content (filesystem `design.md`) |
| tasks | #996 `sdd/peopleforce-leaves/tasks` | **full content from Engram** (Task Completion Gate) + filesystem `tasks.md` |
| apply-progress | #997 `sdd/peopleforce-leaves/apply-progress` | full content (filesystem `apply-progress.md`) |
| verify-report | #998 `sdd/peopleforce-leaves/verify-report` | full content (filesystem `verify-report.md`) |
| gatekeeper review | #995 (discovery, not an SDD artifact) | preview only; not part of the change audit trail |
| review/transaction, review/ledger, review/receipt, review/gate-context | — (do not exist) | search confirmed absence |

## Non-Blocking User Pending Items (not change blockers)

- `CRON_SECRET` not set in `.env.local` → force cron route responds **401 fail-closed** (expected per REQ-8); the VPS worker covers the 1x/day sync. Set the secret to enable the manual/fallback route.
- `PEOPLEFORCE_API_KEY` placeholder prefix (`tu_key_de_peopleforce=`) was **cleaned this session**; the var now holds the real token alone.

## Archive Contents

- `explore.md` ✅ · `proposal.md` ✅ · `spec.md` ✅ (delta, 8 ADDED requirements) · `design.md` ✅ · `tasks.md` ✅ (17/17) · `apply-progress.md` ✅ · `verify-report.md` ✅ · `archive-report.md` ✅ (this file)

## Verdict

SDD cycle complete: planned, implemented (Strict TDD, 17/17 tasks), verified (544/544, build clean, no key leak, 0 CRITICAL), and archived mechanically with byte-identity readback. No intentional-partial archive; no stale unchecked implementation tasks in the archived `tasks.md`.