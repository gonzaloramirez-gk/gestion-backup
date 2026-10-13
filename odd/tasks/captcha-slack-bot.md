# Feature: Captcha Slack Bot channel

## Objective

Add a dedicated Slack channel where the bot communicates captcha state: (1) an
alert when pending captchas exceed a threshold, and (2) a top-10 ranking of
workers by completed captchas at scheduled cuts. All configuration, templates
and message history live in a new **Bot** tab inside `/captchas`.

## Problem / Why

Supervisors and PM have no proactive visibility of the captcha backlog or of
the day's ranking; today they must open `/captchas` and look. The provider
already exposes the data (`turker/completed` sync + `turker/status`), so the
missing piece is delivery + configuration.

## Scope

- New Slack channel posts (no new bot token; reuse `SLACK_BOT_TOKEN`).
- Pending alert from `https://tasks.joinvillecontrol.com/api/turker/status`
  (`{ pending, active }`) using the same daily cookies as the ranking sync.
- Top-10 ranking (workers only, excluding supervisors and unmapped emails),
  global, by `completed`.
- New Bot tab in `/captchas` for config + templates + history.
- Runs inside `scripts/sync-worker.ts` (VPS), same as the guardias notice.

## Out of scope

- Per-célula rankings.
- New auth/token for Slack or for the turker API.
- Changes to the existing 10-min captcha sync cadence.

## Constraints / Decisions

- **Alert = edge-triggered**: fire once when pending crosses **> threshold**
  from ≤ threshold; re-arm only after it drops to ≤ threshold.
- **Threshold default 10**, configurable.
- **Pending poll every 2 min**, only inside window: Mon–Fri 09:15–17:35 ART,
  Sat 09:00–13:00 ART, never Sunday.
- **Ranking cuts**: Mon–Fri temporal 11:15 + cierre 17:00; Saturday single 12:00.
  All three times **configurable**. Before posting a ranking, force a fresh
  `runCaptchaTick` so the data is current (not up to 10 min stale).
- **Skip national holidays** (`isHoliday(artDateISO)` from `lib/services/holidays.ts`)
  for the ranking. Pending alert runs on holidays too (user request 2026-10-12:
  the backlog keeps moving — only the time window applies).
- **Templates**: bank stored in DB, per kind (`ranking` | `pending`), seeded with
  defaults, editable by any supervisor or PM. Random rotation avoiding the last
  used template.
- Template variables:
  - Ranking: `{fecha}`, `{hora}`, `{ranking}`, `{total}`, `{participantes}`
  - Pending: `{pendientes}`, `{umbral}`, `{fecha}`, `{hora}`
- **Idempotency**: ranking slots persisted (`YYYY-MM-DD|ranking|<cut>` unique) so
  a worker restart never double-posts.
- Bot tab visible to **supervisor + PM** only. Channel id pasted there.
- Respects `NOTIFICATIONS_ENABLED` kill-switch.

## Tasks

- [x] **T1 — DB layer**: migration `100_captcha_slack_bot.sql` (config singleton,
      templates, messages) + repo `lib/db/repos/captcha-slack-bot.ts` (config
      get/upsert, template CRUD + per-kind seed, ranking-slot claim, `pending_above`
      state). Row types kept local to the repo (same precedent as `captcha-tasks.ts`).
      Route: inline (delegation unavailable — `subagent` permission denied).
- [x] **T2 — Pure domain**: `lib/domain/captcha-slack-bot.ts` — template render,
      ranking block builder, template rotation, schedule windows, edge-trigger.
      Unit tests. Route: inline.
- [x] **T3 — Service**: `lib/services/captcha-slack-bot.ts` — `fetchTurkerStatus`,
      `runCaptchaPendingCheck`, `runCaptchaRankingPostIfDue`, `postCaptchaMessage`,
      ranking top-10 builder (reused `aggregateCaptchaUserDay` +
      `joinCaptchaWithRoster` + `splitCaptchaSupervisors`). Route: inline.
- [x] **T4 — Worker wiring**: `scripts/sync-worker.ts` — `runCaptchaBotIfDue`
      (2-min pending guard + per-tick ranking), 60s timer + `--once` hook,
      holiday skip and best-effort inside the service. Route: inline.
- [x] **T5 — Bot tab UI**: `/captchas` `?tab=bot` switch + `CaptchaBotTab` +
      `CaptchaBotForm` (config, template banks, history) + `bot-actions.ts` gated
      supervisor/PM. Route: inline.
- [x] **T6 — Verify**: `npx tsc --noEmit` clean; `npm test` — new suite 15/15 pass
      (3 pre-existing failing files confirmed failing on clean HEAD); `eslint`
      clean on touched files; `npm run build` OK. Manual round-trip of the tab
      still pending (needs the running app + a real channel id). Route: inline.

## Delivery

- Branch: `feat/captcha-slack-bot` (create before first commit; currently on default).
- Work-unit commits per task group; tests and docs with the behavior.
- Author line heuristic: ~400 changed lines per task; forecast ≈ 600–800 total.
- RDD: assess each work-unit commit when the switch is enabled.

## Acceptance criteria

- Pending crossing > threshold posts exactly once to the configured channel and
  re-arms after drop; no duplicate on worker restart.
- Ranking posts at the 3 configured slots on workdays, top 10 workers, no
  supervisors, no raw emails, no posts on holidays/Sunday.
- Restart-safe (persisted slots), respects kill-switch, skips silently with no
  channel id.
- Bot tab renders for supervisor/PM only; hidden/blocked for others.

## Evidence log

- `0f3a16e` feat(captcha): Slack bot backend (pending alert + ranking posts) —
  migration 100, repo, domain, service, worker wiring, 15 unit tests.
- `2b68e21` feat(captcha): Bot tab in /captchas (config, templates, history).
- `97f6c3c` feat(captcha): manual "send ranking now" button in Bot tab —
  `sendCaptchaRankingNow` service + action + button (ignores schedule/holiday,
  requires a channel; records in history with its own slot).
- Merged to `main` (fast-forward, `a1abc95..97f6c3c`) and pushed.
- Fix: templates were seeded lazily (only on send), so the tab showed empty
  banks on a fresh DB. Moved the seed to migration
  `101_captcha_bot_templates_seed.sql` (3 variations per kind, fixed ids,
  `INSERT OR IGNORE`, once) and removed the lazy seeding so user edits/deletes
  stick. Verified: 3 ranking + 3 pending rows on a fresh DB.
- Split ranking templates: migration `102_captcha_bot_ranking_split.sql` turns
  existing `ranking` into `ranking_temporal` and adds 3 `ranking_cierre`
  defaults. Kind enum is now `pending | ranking_temporal | ranking_cierre`
  (legacy `ranking` normalizes to temporal). Saturday uses the cierre set. The
  manual button now has a temporal/cierre selector. Verified seed: 3/3/3.
- UI: rebuilt the template cards (one card per variation, 5-row monospace
  textarea, click-to-insert variable chips, live preview with sample data) and
  three separate banks. `ingest-jobs.test.ts` flake (not a regression).
- Checks: `npx tsc --noEmit` OK; `npx eslint` on touched files OK;
  `npm run build` OK; `node --test tests/captcha-slack-bot.test.ts` 15/15.
- Known pre-existing failures (verified on clean HEAD, unrelated):
  `tests/peopleforce-timeline.test.ts`, `tests/slack-notifications.test.ts`,
  `tests/task-sheets-repair-convergence.test.ts`.
- Pending: end-to-end post to a real Slack channel (needs channel id + token in
  the VPS env) and confirmation the provider `turker/status` accepts the daily
  cookies. Manual bot-tab round-trip in the browser.
- Change (2026-10-12, user request): pending alert no longer skips national
  holidays — removed the `isHoliday` gate in `runCaptchaPendingCheck` (the
  backlog keeps moving on holidays; only the time window applies). Ranking cuts
  still skip holidays. Regression test: in-window holiday (2026-10-12) posts.
- Classification fix (2026-10-12, user request): supervisor matching now also
  uses `users.slack_email` (supervisor "gonza" works captchas with his corporate
  email but his username is not an email → surfaced in the worker ranking as
  "test"). Page (`app/captchas/page.tsx`) and bot (`buildCaptchaRanking`) share
  the new `captchaSupervisorSets` domain helper: that email is excluded from the
  general ranking and the Slack posts, and lands in the supervisors ranking.
  Regression test in `tests/captcha-domain.test.ts`.
