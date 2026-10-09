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
  for both the alert and the ranking.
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

- [ ] **T1 — DB layer**: migration `100_captcha_slack_bot.sql` (config singleton,
      templates, messages) + row types in `lib/db/schema.ts` + repo
      `lib/db/repos/captcha-slack-bot.ts` (config get/upsert, template CRUD + seed,
      message record with ranking-slot dedupe, `pending_above` state).
      Route: delegated writer (backend core).
- [ ] **T2 — Pure domain**: `lib/domain/captcha-slack-bot.ts` — template render,
      ranking block builder, template rotation, schedule windows, edge-trigger.
      Unit tests. Route: same writer as T1.
- [ ] **T3 — Service**: `lib/services/captcha-slack-bot.ts` — `fetchTurkerStatus`,
      `runCaptchaPendingCheck`, `runCaptchaRankingPost`, `postCaptchaMessage`,
      ranking top-10 builder (reuse `aggregateCaptchaUserDay` +
      `joinCaptchaWithRoster` + `splitCaptchaSupervisors`). Route: same writer.
- [ ] **T4 — Worker wiring**: `scripts/sync-worker.ts` — 2-min pending guard,
      ranking slot guard, holiday skip, best-effort. Route: same writer.
- [ ] **T5 — Bot tab UI**: `/captchas` tab switch + Bot tab (config form, template
      banks, history) + server actions gated supervisor/PM. Route: delegated
      writer (UI).
- [ ] **T6 — Verify**: `npm test`, `npm run lint`, `npx tsc --noEmit`; manual
      round-trip of the tab. Route: verifier worker.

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

- (pending)
