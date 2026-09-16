# Mirror push (Apps Script delta → `POST /api/ingest/sheets`)

`m6-mirror-push.gs` pushes worked rows from the M6 mirror (`Hoja 1`, owned by
us, refreshed every ~5 min by the existing `sincronizarPlanillasPesadas`
full clear+copy) to the Tracker-Interno ingest endpoint — WITHOUT touching
the copy logic or the production CSV polling.

## What it does per tick

1. Reads the mirror values (read-only on `Hoja 1`).
2. Keeps worked rows: `TASK_STATUS` done/completed, `FECHA` == `TIMESTAMP_START`
   day, same-day `TIMESTAMP_START`/`TIMESTAMP_END`, day ≥ `2026-08-13`,
   `FINAL_RESULT` not `omitted_*`.
3. Keys each row `LOWER(mail)|day|product|site|classified-result` + SHA-256 of
   the canonical content; diffs against the hidden `_push_state` sheet
   (`key|hash`, created + hidden on first run — the ONLY write to the
   spreadsheet, on a separate sheet).
4. POSTs ONLY changed rows, grouped into pages of CONSECUTIVE mirror rows
   (singletons allowed), each with `desdeFila`/`hastaFila` = its mirror
   bounds, ≤ 2000 rows/page. `sort_order` == mirror row number, so resends are
   byte-identical and idempotent, and edits behave exactly like a CSV re-pull
   (see "Positional slots" below + `tests/m6-mirror-push-parity.test.ts`).
5. Saves `_push_state` incrementally (every 25 acked pages + at end) and
   optionally caps pages per tick via `M6_MAX_PAGES_PER_TICK` (`0` =
   unlimited): a timeout or a cap leaves the remainder for the next tick
   (see "Big first run" below). Resends stay byte-identical; contiguity
   rule unchanged.

## Setup (10 min)

1. Open the mirror spreadsheet → Extensions → Apps Script. Create a file
   `m6-mirror-push` and paste `m6-mirror-push.gs`. Do NOT edit
   `sincronizarPlanillasPesadas` (separate file, separate trigger).
2. Set Script Properties (Project Settings → Script Properties — the secret
   lives ONLY here, never in code):

   | Property | Required | Default | What |
   |---|---|---|---|
   | `M6_PUSH_URL` | yes | — | Endpoint URL (see Local vs prod) |
   | `M6_PUSH_SECRET` | yes | — | Same value as server `SHEETS_INGEST_SECRET` |
   | `M6_PUSH_PLANILLA` | no | `M6` | Task id or exact title |
   | `M6_MIRROR_SHEET` | no | `Hoja 1` | Mirror tab name |
   | `M6_STATE_SHEET` | no | `_push_state` | Hidden state tab |
    | `M6_BATCH_SIZE` | no | `1000` | Rows per page (capped at 2000) |
    | `M6_MAX_PAGES_PER_TICK` | no | `0` (= unlimited) | Pages per tick cap for predictable tick length; un-acked remainder retries next tick |
    | `M6_DRY_RUN` | no | `false` | `true` = compute + log, no POST/state write (also bypasses the work-hours gate) |
   | `M6_SPREADSHEET_ID` | no | active | Only if the script is container-bound elsewhere |

3. Run `m6MirrorPushTick` once manually with `M6_DRY_RUN=true`: check the
   Execution log shows `mirror rows=… kept=… changed=…` and `DRY RUN`.
   On the real M6 mirror the first dry-run reports `changed=3239` in `1098`
   pages (heavy fragmentation by omitted/filtered rows) — that is the
   backlog the capped ticks below will drain, not an error.
4. Create the time trigger (Triggers → Add Trigger): function
   `m6MirrorPushTick`, event source Time-driven, every **5–10 minutes**,
   scheduled AFTER the mirror sync (e.g. if the copy runs at :00/:05/:10…,
   run the push at :02/:07/:12…). Overlap is safe anyway (idempotent pages),
   the offset just minimizes empty ticks. NOTE: the tick only POSTs during
   work hours (America/Argentina/Buenos_Aires — Mon–Fri 09:00–18:00,
   Sat–Sun 09:00–13:00, mirroring the server `isWorkTime`); off-hours ticks
   log and skip without touching the spreadsheet. `M6_DRY_RUN=true` bypasses
   the gate for manual testing (same for 1688 via `1688_DRY_RUN=true`).
5. Set `M6_DRY_RUN=false` and watch two ticks in Executions (below). For the
   big first run set `M6_MAX_PAGES_PER_TICK=200` (≈100 s at ~0.5 s/POST,
   well under the 6-minute Apps Script limit) and let the backlog converge
   over ~6 ticks; each tick checkpoints `_push_state` every 25 acked pages,
   so a timeout keeps progress and the next tick resumes with the remainder
   only. Remove the cap (or raise it) once `changed` is small.

## Local vs prod URL

- Apps Script runs on Google's servers: it CANNOT reach your laptop's
  `http://localhost:3000`. For local proof do NOT point the script at
  localhost — run the repo parity suite instead (next section). If you must
  exercise the real script locally, expose the dev server with a tunnel
  (`cloudflared tunnel --url http://localhost:3000`, `ngrok http 3000`) and
  put the `https://…` tunnel URL in `M6_PUSH_URL` temporarily.
- Prod: `M6_PUSH_URL=https://<your-host>/api/ingest/sheets` with the prod
  `SHEETS_INGEST_SECRET`. Rotate per `docs/sheets-ingest.md`.

## Local proof (no spreadsheet needed)

```powershell
node --import tsx --test --test-force-exit tests/m6-mirror-push-parity.test.ts
```

5 tests on temp DBs only (never `data/tracker.db`): CSV↔push row+stat parity,
push-side guards, delta/idempotency incl. a parallel CSV re-pull comparison,
origin-dupe handling, and the 10k-row cost contrast — plus 1 pure
(no-DB) tick-cap/resume test for `M6_MAX_PAGES_PER_TICK` + checkpointing.

## Verify in the Executions log

Per tick you should see (counts only — the secret and row contents are never
logged):

```text
[m6-push] mirror rows=… kept=… skipped(status)=… skipped(fecha)=… …
[m6-push] changed=N (state keys=M)
[m6-push] page 1/P mirrorRows=A-B rows=K http=200 ok=true insertadas=J
[m6-push] checkpoint saved (X keys, 25/P pages).
[m6-push] state sheet updated (N keys).
[m6-push] done: sent=N pages=P insertadas=J
```

- Steady tick: `changed=0` → `nothing to send — no POST, state sheet untouched`.
- Big first run: expect several ticks with `changed` shrinking each time
  (e.g. `changed=3239 pages=1098` → capped `page 1/200 (total 1098)` +
  `tick capped at 200/1098 pages … remainder retries next tick`). A
  6-minute timeout mid-run is NOT a failure: checkpoints every 25 acked
  pages already persisted, so the next tick resumes with the remainder
  only (never from scratch); any byte-identical resend dedupes to
  0 inserts server-side.
- `http=403` → wrong `M6_PUSH_SECRET`. `http=404` → wrong `M6_PUSH_PLANILLA`.
  `http=413` → page too big (lower `M6_BATCH_SIZE`). `http=400` with a range
  message → open an issue: pages must always be contiguous (see below).
- A failed page keeps its keys out of `_push_state`, so the next tick retries
  exactly the missing pages.

## Positional slots (why pages carry desdeFila/hastaFila)

`task_sheet_rows` has positional UNIQUEs (migrations `030` without result,
`041` with result): `INSERT OR IGNORE` silently drops a new-content row whose
`(member, date, sort_order)` slot is taken. The CSV path derives the slot from
the sheet position, so the push does the same (`slot` = mirror row number via
the page range). Consequences, all proven by the parity test:

- Resends hit the same slot with the same content → 0 inserts.
- A same-slot in-place edit is ignored server-side — EXACTLY like a CSV
  re-pull (append-only, accepted; new bottom rows insert on both paths).
- NEVER send sparse rows with a renumbered 1..N base: slots would collide
  with unrelated old rows and new work would be silently lost. If you touch
  the paging, keep `filas.length == hastaFila - desdeFila + 1` with slots ==
  mirror numbers.

## Cost evidence (measured, 10k-row shaped fixture)

```
[m6-cost] mirror=10000 changed=12 pages=2
  CSV-full tick: fetch 10000 rows (874 KiB) + parse 10000
  push-delta tick: 2 POSTs x 12 rows (2.1 KiB)
  steady tick: CSV re-downloads 10000 rows anyway; push sends 0 POSTs
```

The server additionally scopes work to affected member-days only
(`insertSheetRows` date-scoped SELECT + `recomputeTaskSheetDates` on the
batch dates), while a CSV tick re-runs the full-sheet pipeline.

## Safety (why production polling is untouched)

- The mirror tab is read-only for this script (`getValues`); the copy script
  is a different file/trigger and is never modified.
- The ONLY write is the hidden `_push_state` tab (creates it once, keeps it
  hidden): the copy never reads it, the CSV export never includes it, the
  endpoint never sees it.
- Push rows go through the SAME server pipeline as the CSV (`insertSheetRows`
  content dedupe + `recomputeTaskSheetDates` on affected dates only); the CSV
  hash is not touched, so the next pull tick with identical CSV stays a no-op.
- Failure mode is "data arrives later via the next pull", never corruption:
  failed pages are retried next tick, and the polling path keeps working
  independently underneath.

## 1688 mirror push (`mirror-push-1688.gs`)

Same logic as the M6 script, for the 1688 mirror (`Hoja 1`, full clear+copy
from the INPUT tab, same pattern). Differences are intentional and minimal:

- Entry point `m1688MirrorPushTick` (`m1688*` helpers, `[1688-push]` log tag).
- Script Properties use the **`1688_` prefix** (one-to-one mirror of `M6_`):

  | Property | Required | Default | What |
  |---|---|---|---|
  | `1688_PUSH_URL` | yes | — | Endpoint URL (see Local vs prod) |
  | `1688_PUSH_SECRET` | yes | — | Same value as server `SHEETS_INGEST_SECRET` |
  | `1688_PUSH_PLANILLA` | no | `1688` | Task id or exact title |
  | `1688_MIRROR_SHEET` | no | `Hoja 1` | Mirror tab name |
  | `1688_STATE_SHEET` | no | `_push_state_1688` | Hidden state tab (own name: never collides with `_push_state` even if both scripts end up in one spreadsheet) |
  | `1688_BATCH_SIZE` | no | `1000` | Rows per page (capped at 2000) |
  | `1688_MAX_PAGES_PER_TICK` | no | `0` (= unlimited) | Pages per tick cap; remainder retries next tick |
  | `1688_DRY_RUN` | no | `false` | `true` = compute + log, no POST/state write (also bypasses the work-hours gate) |
  | `1688_SPREADSHEET_ID` | no | active | Only if the script is container-bound elsewhere |

- Header variants covered: `STATUS` (1688 uses `Completed`), `USER_ID`,
  `TIM_DAY` (wins over `SEARCH_DATE`; `FECHA` absent here) — same alias
  lists as M6, so the core gates are identical.
- Extras beyond M6: `DETAIL` → `detail_json.detail` (same column the CSV
  reads), `OFFERING_ATT_VALOR_DECISION` / `RIVAL_ATT_VALOR_DECISION` → their
  columns, and every other `MSO_*` / `OFFERING_*` column (any spelling, by
  prefix) → `detail_json` remainder. Only non-empty values are sent; extras
  stay out of the row hash (same as M6).
- Extras cap: the server rejects any extras string value over 2000 chars
  (`400 "…extras tiene un valor demasiado largo"` — `validatePushRow` in
  `lib/services/sheets-ingest.ts`), and the real 1688 `MSO_` /
  `OFFERING_ATTRIBUTES` blobs exceed it. The script truncates every extras
  value to 2000 chars (plain cut, no marker — the hash does NOT cover
  extras, so identity stays stable) and counts truncations in
  `truncatedExtras` (per-tick log `truncatedExtras=N`). M6 needs no guard:
  it only sends `FINAL_RESULT` / product / site (all short, no attribute
  blobs), so `m6-mirror-push.gs` is intentionally left byte-intact.
- No site-split: the push key keeps the `site` segment (code parity with
  M6), but the server ignores it for 1688 (`isPerSiteCounting` is M6-only) —
  same product on two sites counts once, exactly like a CSV re-pull.

Setup, trigger offset, local-vs-prod URL, positional slots, cost and safety
notes above apply as-is (read them first). Local proof (temp DBs only):

```powershell
node --import tsx --test --test-force-exit tests/mirror-push-1688-parity.test.ts
```

4 tests: CSV↔push row+stat parity on 1688 headers (push via planilla title
`"1688"`, incl. a `TIM_DAY` in dd/mm/yyyy), DETAIL/decisions/context
mapping, push-side guards (incl. `TIM_DAY`-wins-over-`SEARCH_DATE`), and the
no-site-split gate on both paths. In the Executions log expect the same
lines as M6 with the `[1688-push]` tag.
