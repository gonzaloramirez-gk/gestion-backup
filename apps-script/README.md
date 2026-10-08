# M6 sync+push (un solo archivo, un solo trigger → `POST /api/ingest/sheets`)

`m6-sync-and-push.gs` hace TODO el ciclo M6 en orden garantizado: primero la
copia pesada full clear+copy (cada ~5 min) y, SOLO si terminó OK, el push de
filas trabajadas del mirror (`Hoja 1`) al endpoint de ingesta de
Tracker-Interno. Un solo archivo, un solo trigger (`m6SyncAndPush`): el push
nunca lee a medio copiar. La lógica de copia y de push es la de siempre; lo
nuevo es el orden estructural + un lock anti-solapamiento. El polling CSV de
producción no se toca.

## What it does per tick

1. Reads the mirror values (read-only on `Hoja 1`).
2. Keeps worked rows: `TASK_STATUS` done/completed, `FECHA` == `TIMESTAMP_START`
   day, same-day `TIMESTAMP_START`/`TIMESTAMP_END`, day ≥ `2026-08-13`,
   `FINAL_RESULT` not `omitted_*`.
3. Keys each row `LOWER(mail)|day|product|site|classified-result` + SHA-256 of
   the canonical content; diffs against the hidden `_push_state` sheet
   (`key|hash`, created + hidden on first run — the ONLY write to the
   spreadsheet, on a separate sheet).
4. POSTs ONLY changed rows, grouped into pages **by count** (≤
   `M6_BATCH_SIZE`, capped at 2000), ordered by mirror row number but **not
   requiring contiguity**. Every row carries its own **`fila`** = real mirror
   row number (1-based, header included) and the server uses that as
   `sort_order`. `desdeFila`/`hastaFila` are just the min/max of those `fila`
   (informative). Resends stay byte-identical and idempotent: identity is
   (real row + content), not position-in-page.
5. **Acks a page in `_push_state` only when the server confirmed it consumed
   the rows.** Direct mode (200): `ok === true` and no unreassigned collision.
   Intake mode (202 + `id`): the page stays pending until
   `GET /ingest/status?id=` reports terminal `done` — a `202` only means
   "enqueued". A job in `error`, or a `done` whose `result` reports more
   `colisiones` than `slotsReasignados`, does NOT ack: the page retries next
   tick (see "Conditional ACK" below).
6. Saves `_push_state` incrementally (every 25 **confirmed** pages + at end)
   and optionally caps pages per tick via `M6_MAX_PAGES_PER_TICK` (`0` =
   unlimited): a timeout or a cap leaves the remainder for the next tick.

## Setup (10 min)

1. Open the mirror spreadsheet → Extensions → Apps Script. Dejá UN solo
   archivo M6: pegá `m6-sync-and-push.gs` y BORRÁ `m6-mirror-push.gs` y tu
   copia anterior del proyecto (no deben convivir duplicados de funciones).
   Pegar el archivo no cambia ningún comportamiento hasta que muevas el
   trigger (paso 4): `sincronizarPlanillasPesadas` y `m6MirrorPushTick`
   siguen corriendo manual igual que antes.
2. Set Script Properties (Project Settings → Script Properties — el secreto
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
   | `M6_COPY_ORIGEN_ID` | yes | — | Spreadsheet origen (resultados; sale de tu script de copia actual) |
   | `M6_COPY_DESTINO_ID` | yes | — | Spreadsheet destino (el del mirror `Hoja 1`) |
   | `M6_COPY_ORIGEN_HOJA` | no | `results-20260512-102433` | Tab origen (si rota de nombre, se actualiza acá sin tocar código) |
   | `M6_COPY_DESTINO_HOJA` | no | `Hoja 1` | Tab destino = lo que lee el push |

3. Run `m6MirrorPushTick` once manually with `M6_DRY_RUN=true`: check the
   Execution log shows `mirror rows=… kept=… changed=…` and `DRY RUN`.
   The same work that used to report `changed=3239` in `1098` pages now
   reports a handful (4 on the 10k fixture) — the fragmentation was rows
   scattered between omitted/filtered ones, and pages are grouped by count
   now that each row carries its real `fila`.
4. Triggers: BORRÁ los viejos (`sincronizarPlanillasPesadas` y
   `m6MirrorPushTick`) y creá UNO solo (Triggers → Add Trigger): función
   `m6SyncAndPush`, event source Time-driven, cada **5 minutos**. No hay
   offset que calcular: copia y push corren encadenados en el mismo tick, y
   si un tick anterior sigue corriendo el nuevo se saltea solo (lock). NOTE:
   la copia corre siempre; el push solo POSTea durante work hours (America/Argentina/Buenos_Aires — Mon–Fri 09:00–18:00,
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
[m6-copy] OK: 1234 filas x 12 columnas en 41.2s.
[m6] tick completo OK: copia 1234 filas + push sent=N insertadas=J.
```

- Steady tick: `changed=0` → `nothing to send — no POST, state sheet untouched`.
- Big first run: pages are grouped by count, so a `3239`-row backlog is a
  handful of pages, not ~1.098. A 6-minute timeout mid-run is NOT a failure:
  checkpoints every 25 **confirmed** pages already persisted, so the next tick
  resumes with the remainder only (never from scratch); any byte-identical
  resend dedupes to 0 inserts server-side.
- Intake mode adds one line per enqueued page plus the drain summary:
  `page 1/4 … http=202 enqueued=yes`, then either a confirmation or
  `… page(s) encoladas sin estado terminal … claves SIN guardar`.
- `http=403` → wrong `M6_PUSH_SECRET`. `http=404` → wrong `M6_PUSH_PLANILLA`.
  `http=413` → page too big (lower `M6_BATCH_SIZE`).
- `NO ack, se reintenta el próximo tick` → the server did not confirm the
  page (job `error`, or more `colisiones` than `slotsReasignados`). Its keys
  stay out of `_push_state`, so the next tick sends the identical page again.
- A failed page keeps its keys out of `_push_state`, so the next tick retries
  exactly the missing pages.

## Positional slots (`fila` por fila, no el offset de página)

`task_sheet_rows` has positional UNIQUEs (migrations `030` without result,
`041` with result): the physical slot of a row is `(member, date,
sort_order)`. The CSV path derives that slot from the sheet position, so the
push does the same — `sort_order` = mirror row number (header = 1, first data
row = 2).

**How it travels now: each row carries its own `fila`.** The server uses that
value as `sort_order` when present and falls back to the legacy
`desdeFila + index` only when it is absent. Consequences, all proven by the
parity tests:

- **Dispersed rows CAN be sent.** Identity is the real mirror row plus its
  content, so a page may mix rows 2, 4 and 6. That is what collapses the
  fragmentation of the 2026-10-01 incident (~1.098 pages → 4 on the same
  fixture).
- Resends hit the same `fila` with the same content → 0 inserts.
- A same-`fila` edit appends alongside the old row (the server reassigns the
  slot and reports `colisiones` / `slotsReasignados`) — append-only, the old
  row is never updated or deleted, exactly like a CSV re-pull.
- If the server finds the slot taken with different content and finds no free
  slot to reassign to, it reports more `colisiones` than `slotsReasignados`.
  The script then does **not** ack the page and retries it next tick. Nothing
  is silently lost.
- **Still forbidden:** sending sparse rows with a renumbered 1..N base **and no
  `fila`** — the slot would come from the page offset and would not be the
  mirror's. And legacy pages (no `fila`) must keep
  `filas.length == hastaFila - desdeFila + 1`, which the server validates.

## Conditional ACK (why `_push_state` only holds confirmed rows)

A page's keys go into `_push_state` only after the server confirms it consumed
the rows:

| Mode | Confirms consumption |
|---|---|
| Direct (`200 {ok, insertadas, ...}`) | `ok === true` and `colisiones <= slotsReasignados` |
| Intake (`202 {ok, id, status}`) | `GET /ingest/status?id=` reaches terminal `done` |

A `202` only means the job is *enqueued*, not that the rows landed. Before this
change the script acked on the `202`: if the server dropped a row (a slot
collision hit `INSERT OR IGNORE`), that row stayed marked as sent **forever** and
was never retried — the silent data loss of the incident.

### Why the confirmation drain runs at the END of the tick

The drain posts all pages first, records the returned job ids, then polls.
Waiting per page (POST → wait `done` → POST next) measures the worst case,
Σ(wait): the worker drains FIFO per planilla, so page N+1 isn't even enqueued
while we wait for N. With the drain at the end the POSTs go out back to back,
the worker chews through the whole batch, and by the time we start asking most
jobs are already terminal — each round resolves several pages with one GET each.

Measured on the 10k-row fixture: **4 pages → 4 POSTs + 1 round of 4 GETs**
(~1–2s), against the old fragmented model where the same tick produced ~1.098
jobs. `STATUS_POLL_ATTEMPTS` (default 4 rounds) and `STATUS_DRAIN_DEADLINE_MS`
(default 45s) cap the drain so it can never eat the 6-minute budget. Jobs still
non-terminal at the end of the drain keep their keys **out** of `_push_state`
and retry next tick; a byte-identical resend dedupes to 0 inserts, so waiting
costs nothing but a re-read.

## Cost evidence (measured, 10k-row shaped fixture)

```
[m6-fragmentacion] mirror=10000 trabajadas=6667
  paging legacy (runs contiguos) = 3334 páginas
  paging por cantidad (fila explícita) = 4 páginas

[m6-cost] mirror=10000 changed=12 pages=1
  clear+copy: 200020 celdas leídas + 200020 escritas  <- DOMINANTE
  diff: 10000 comparaciones de clave (~10ms)
  CSV-full tick: fetch 10000 rows (874 KiB) + parse 10000
  push-delta tick: 1 POST x 12 rows (2.2 KiB)
  steady tick: CSV re-downloads 10000 rows anyway; push sends 0 POSTs
```

Where the tick time goes, and what was NOT changed:

- **The full clear+copy of the mirror dominates** (~200k cells read + ~200k
  written, in batches of 5000 with `sleep`). It is deliberately **not**
  converted to an incremental delta: the origin tab is one tab *per run* and it
  rotates (`results-20260512-102433`), so it is not append-only. Copying only
  "the new rows" would leave the previous run's snapshot behind and, if the
  origin ever reorders or rotates, would silently corrupt the mirror — no error,
  just wrong slots. Integrity wins over seconds. Revisit only if the origin
  becomes genuinely append-only.
- The **diff is cheap** (10k in-memory key comparisons, ~10ms) and the
  **SHA-256 is not the bottleneck**: the content key already gates it (only
  rows that pass every filter get hashed). Hashing fewer rows would require
  changing the `_push_state` schema, which is what guarantees the byte-identical
  diff, so it was left alone.

The server additionally scopes work to affected member-days only
(`insertSheetRows` date-scoped SELECT + recompute on the batch dates), while a
CSV tick re-runs the full-sheet pipeline.

## Safety (why production polling is untouched)

- Copia y push viven en el mismo archivo pero en etapas separadas con orden
  garantizado: el push corre SOLO si la copia terminó OK. Si la copia falla,
  la ejecución queda en Failed (visible) y el push no toca nada — nunca se
  empuja sobre un mirror a medio escribir. Un lock de script evita ticks
  solapados (el que llega tarde se saltea con un log).
- The ONLY write is the hidden `_push_state` tab (creates it once, keeps it
  hidden): the copy never reads it, the CSV export never includes it, the
  endpoint never sees it.
- Push rows go through the SAME server pipeline as the CSV (`insertSheetRows`
  content dedupe + `recomputeTaskSheetDates` on affected dates only); the CSV
  hash is not touched, so the next pull tick with identical CSV stays a no-op.
- Failure mode is "data arrives later via the next pull", never corruption:
  failed or unconfirmed pages are retried next tick, and the polling path keeps
  working independently underneath.
- The mirror copy is deliberately kept as a full clear+copy: the origin tab
  rotates per run, so an incremental delta could corrupt the mirror silently.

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
  blobs), so the M6 push section carries no such truncation guard
  (intentional — only the 1688 side truncates).
- No site-split: the push key keeps the `site` segment (code parity with
  M6), but the server ignores it for 1688 (`isPerSiteCounting` is M6-only) —
  same product on two sites counts once, exactly like a CSV re-pull.

Setup, trigger offset, local-vs-prod URL, positional slots, cost and safety
notes above apply as-is (read them first). Local proof (temp DBs only):

```powershell
node --import tsx --test --test-force-exit tests/mirror-push-1688-parity.test.ts
```

Tests: CSV↔push row+stat parity on 1688 headers (push via planilla title
  `"1688"`, incl. a `TIM_DAY` in dd/mm/yyyy), DETAIL/decisions/context
  mapping, push-side guards (incl. `TIM_DAY`-wins-over-`SEARCH_DATE`), the
  no-site-split gate on both paths, the extras cap (2000 chars), plus the
  non-contiguous-page/`fila` proof and the conditional-ACK gate. In the
  Executions log expect the same lines as M6 with the `[1688-push]` tag.

## Shipping sync+push (`shipping-sync-and-push.gs`)

Same unified design as the M6 file (single file, single trigger
`shippingSyncAndPush` every 5 min: full clear+copy first, push only on
success, script lock against overlap). Differences are all in the sheet
shape — the pipeline, paging, checkpoints, cap, dry-run and work-hours gate
are identical:

- Entry points: `shippingSyncAndPush()` (sole trigger) + `sincronizarShipping()`
  (manual copy) + `shippingMirrorPushTick(opt)` (manual/standalone push).
  All helpers are `ship*`; log tags `[shipping]` / `[shipping-copy]` /
  `[shipping-push]`. No name collides with the M6/1688 files.
- Script Properties use the **`SHIPPING_` prefix** (one-to-one mirror of `M6_`):

  | Property | Required | Default | What |
  |---|---|---|---|
  | `SHIPPING_PUSH_URL` | yes | — | Endpoint URL (see Local vs prod) |
  | `SHIPPING_PUSH_SECRET` | yes | — | Same value as server `SHEETS_INGEST_SECRET` |
  | `SHIPPING_PUSH_PLANILLA` | no | `Shipping` | Task id or exact title |
  | `SHIPPING_MIRROR_SHEET` | no | `Hoja 1` | Mirror tab name |
  | `SHIPPING_STATE_SHEET` | no | `_push_state_shipping` | Hidden state tab (own name: never collides) |
  | `SHIPPING_BATCH_SIZE` | no | `1000` | Rows per page (capped at 2000) |
  | `SHIPPING_MAX_PAGES_PER_TICK` | no | `0` (= unlimited) | Pages per tick cap; remainder retries next tick |
  | `SHIPPING_DRY_RUN` | no | `false` | `true` = compute + log, no POST/state write (also bypasses the work-hours gate) |
  | `SHIPPING_SPREADSHEET_ID` | no | active | Only if the script is container-bound elsewhere |
  | `SHIPPING_COPY_ORIGEN_ID` | yes | — | Origin spreadsheet id |
  | `SHIPPING_COPY_DESTINO_ID` | yes | — | Mirror spreadsheet id |
  | `SHIPPING_COPY_ORIGEN_HOJA` | no | `Shipping` | Origin tab (update here if it rotates, no code change) |
  | `SHIPPING_COPY_DESTINO_HOJA` | no | `Hoja 1` | Must match `SHIPPING_MIRROR_SHEET` |

- Headers: `USER_ID`, `IS_COMPLETED` (gate, see below), `Fecha` (day),
  `START_TIME`/`FINISH_TIME` (bare times anchored to Fecha). All five
  required — a missing one fails loudly instead of pushing partial data.
- Gate: only `IS_COMPLETED`-truthy rows travel (native Sheets booleans, 1/0
  and the server's textual set — same meaning as `isCompletedTruthy`). No
  result column exists: everything sent counts as `done` server-side.
- Key = `LOWER(mail)|day|inicio|fin` + SHA-256 of the canonical content.
  `TASK_ID` and `TIME_PER_TASK` are deliberately ignored (provenance comes
  from the positional slot; elapsed is always recomputed from the pair).
- Paging and ACK are the M6 ones (by count + per-row `fila`, ack only on
  server confirmation): read "Positional slots" and "Conditional ACK" above
  before touching `shipGroupPages_` or the tick.
- First run: like M6, set `SHIPPING_MAX_PAGES_PER_TICK=200`, watch
  `changed` shrink over ticks, then remove the cap. In the Executions log
  expect `[shipping-copy] OK: …` + the usual `[shipping-push]` lines +
  `[shipping] tick completo OK: …`.
- Server contract proof (temp DBs only):
  `tests/shipping-push.test.ts` — the 2 real sample rows via `planilla
  "Shipping"` become 2 `done` rows with elapsed 40/58, stats done=2,
  byte-identical resend dedupes to 0, plus the non-contiguous-page/`fila`
  proof and the conditional-ACK gate. No `result` extras anywhere.

## Catalog sync+push (`catalog-sync-and-push.gs`)

Same unified design as the M6 file (single file, single trigger
`catalogSyncAndPush` every 5 min: full clear+copy first, push only on
success, script lock against overlap). Differences are all in the sheet
shape — the pipeline, paging, checkpoints, cap, dry-run and work-hours gate
are identical:

- Entry points: `catalogSyncAndPush()` (sole trigger) + `sincronizarCatalog()`
  (manual copy) + `catalogMirrorPushTick(opt)` (manual/standalone push).
  All helpers are `cat*`/`catalog*`; log tags `[catalog]` /
  `[catalog-copy]` / `[catalog-push]`. Delete old triggers on
  `sincronizarCatalog` and `catalogMirrorPushTick` — no other Catalog
  copy/push file may live in the same project (name collision =
  double-send).
- Script Properties use the **`CATALOG_` prefix** (one-to-one mirror of `M6_`):

  | Property | Required | Default | What |
  |---|---|---|---|
  | `CATALOG_PUSH_URL` | yes | — | Endpoint URL (see Local vs prod) |
  | `CATALOG_PUSH_SECRET` | yes | — | Same value as server `SHEETS_INGEST_SECRET` |
  | `CATALOG_PUSH_PLANILLA` | no | `Catalog` | Task id or exact title |
  | `CATALOG_MIRROR_SHEET` | no | `Hoja 1` | Mirror tab name |
  | `CATALOG_STATE_SHEET` | no | `_push_state_catalog` | Hidden state tab (own name: never collides) |
  | `CATALOG_BATCH_SIZE` | no | `1000` | Rows per page (capped at 2000) |
  | `CATALOG_MAX_PAGES_PER_TICK` | no | `0` (= unlimited) | Pages per tick cap; remainder retries next tick |
  | `CATALOG_DRY_RUN` | no | `false` | `true` = compute + log, no POST/state write (also bypasses the work-hours gate) |
  | `CATALOG_SPREADSHEET_ID` | no | active | Only if the script is container-bound elsewhere |
  | `CATALOG_COPY_ORIGEN_ID` | yes | — | Origin spreadsheet id |
  | `CATALOG_COPY_DESTINO_ID` | yes | — | Mirror spreadsheet id |
  | `CATALOG_COPY_ORIGEN_HOJA` | no | `FUENTE` | Origin tab (update here if it rotates, no code change) |
  | `CATALOG_COPY_DESTINO_HOJA` | no | `Hoja 1` | Must match `CATALOG_MIRROR_SHEET` |

- Copy: `FUENTE` → `Hoja 1`, full clear+copy in batches of 1000 with sleep
  500 (old owner logic kept). Date cells keep their value (no TZ shift),
  display mask forced to `dd/MM/yyyy HH:mm:ss`. IDs come from Script
  Properties, never from code.
- Push shape: **M6 aliases assumed** (server resolves `planilla "Catalog"`
  by exact title — the task already exists). Required columns
  `TASK_STATUS`/`USER`/`FECHA`/`TIMESTAMP_START`/`TIMESTAMP_END` (with the
  usual alias lists); optional `FINAL_RESULT` (+ product/site). If the real
  mirror has other headers, update the aliases/extras in
  `catBuildPushRows_` — paging/state/POST stay the same.
- Intake + paging: this is the file that pointed `CATALOG_PUSH_URL` at the
  async worker, so it is the reference for the conditional ACK (a `202` does
  NOT ack; the tick drains `GET /ingest/status?id=` at the end and acks only
  terminal `done`). Paging is by count with a per-row `fila`, same as M6 —
  read "Positional slots" and "Conditional ACK" above.
- First run: like M6, set `CATALOG_MAX_PAGES_PER_TICK=200`, watch
  `changed` shrink over ticks, then remove the cap. In the Executions log
  expect `[catalog-copy] OK: …` + the usual `[catalog-push]` lines +
  `[catalog] tick done OK: …`.

## IgnaWeb push-only (`ignaweb-push.gs`) — SIN espejo

IgnaWeb es el caso más simple del repo: **la hoja `Input` original ES el
insumo**, así que el script va **container-bound** a esa planilla
(Extensiones → Apps Script desde la hoja) y empuja directo, sin copia. No hay
archivo espejo, no hay dos spreadsheet IDs, no hay ventana de "leer a medio
copiar". El pipeline de push (delta por hash, paging por cantidad con `fila`,
checkpoints, ACK condicional, gate de horario) es el mismo de M6/Shipping.

- Entry point único con trigger: `ignawebPushTick()`. Todos los helpers son
  `ignaweb*`; log tag `[ignaweb]`. No colisiona con M6/1688/Shipping/Catalog.
  **Sin trigger propio de copia**: no lo hay, y no hay que crearlo.
- Cadencia recomendada: **1 vez/día** (IgnaWeb es histórico + analíticas, ver
  `docs/architecture.md`), no cada 5 min como M6.
- Script Properties con prefijo **`IGNAWEB_`** (URL + secreto van SOLO acá):

  | Property | Required | Default | What |
  |---|---|---|---|
  | `IGNAWEB_PUSH_URL` | yes | — | Endpoint URL (`…/api/ingest/sheets`, ver Local vs prod) |
  | `IGNAWEB_PUSH_SECRET` | yes | — | Mismo valor que el server `SHEETS_INGEST_SECRET` |
  | `IGNAWEB_PUSH_PLANILLA` | no | `IgnaWeb` | Task id o título exacto (la tarea debe existir en el tracker) |
  | `IGNAWEB_SOURCE_SHEET` | no | `Input` | Pestaña fuente (el insumo original) |
  | `IGNAWEB_STATE_SHEET` | no | `_push_state_ignaweb` | Hoja oculta de estado (`key\|hash`) |
  | `IGNAWEB_BATCH_SIZE` | no | `1000` | Filas por página (tope 2000) |
  | `IGNAWEB_MAX_PAGES_PER_TICK` | no | `0` (= unlimited) | Tope de páginas por tick; el resto se reintenta |
  | `IGNAWEB_DRY_RUN` | no | `false` | `true` = calcula + loguea, sin POST ni escritura de estado |
  | `IGNAWEB_WORK_HOURS_GATE` | no | `true` | IgnaWeb corre **lun–vie 09:00–17:00 ART**; fuera de esa ventana el tick no hace POST. Poné `false` para desactivarlo |
  | `IGNAWEB_SYNC_FROM_DATE` | no | `2026-08-13` | Corte de histórico sellado (mismo que el server) |
  | `IGNAWEB_COL_USER` | no | `Users` | Nombre real de la columna de usuario |
  | `IGNAWEB_COL_DATE` | no | `FECHA` | Columna de día (opcional; sólo cross-check) |
  | `IGNAWEB_COL_START` | no | `TIMESTAMP_INIT` | Columna de inicio |
  | `IGNAWEB_COL_FINISH` | no | `TIMESTAMP_FINISH` | Columna de fin |
  | `IGNAWEB_STATUS_POLL_ATTEMPTS` | no | `8` | Rondas de `GET /ingest/status` (sólo modo worker/intake) |
  | `IGNAWEB_STATUS_POLL_INTERVAL_MS` | no | `5000` | Pausa entre rondas de status (ms) |
  | `IGNAWEB_STATUS_DRAIN_DEADLINE_MS` | no | `120000` | Techo duro del drain de confirmación (ms) |

- **URL: worker vs app (elegí uno).**
  - **Worker (intake async, recomendado):** `https://<worker-host>/ingest/sheets`
    — responde `202` + `id`; el worker inserta y el tick **confirma** con
    `GET <worker>/ingest/status`. El worker procesa la cola cada ~15s
    (`INGEST_POLL_MS`), así que la ventana de polling debe superar ese drain;
    de ahí los defaults `8 × 5s` (~40s). Si tu worker fuera más lento, subí
    `IGNAWEB_STATUS_POLL_ATTEMPTS`/`_INTERVAL_MS` (sin tocar código).
  - **App (directo):** `https://tracker-gk.vercel.app/api/ingest/sheets`
    — responde `200` y ackea en el **mismo** tick, sin polling. Cómodo para
    probar, pero escribe directo a Turso desde Vercel (sin el lock del worker).
- Forma de la hoja: cada fila es UNA tarea; un usuario puede tener hasta 10
  tareas por día (a veces menos, ~250 filas/día). No hay columna de
  resultado/estado. Las columnas relevantes son usuario + inicio + fin;
  cualquier otra (p.ej. una `Start` vacía) se ignora.
- Gate de fila trabajada: usuario no vacío + inicio y fin válidos, MISMO día,
  `fin > inicio`, día ≥ `IGNAWEB_SYNC_FROM_DATE`. Si `FECHA` viene y no
  coincide con el día del inicio, la fila se saltea (anomalía contada).
- Key = `LOWER(user)|día|inicio|fin` + SHA-256 del contenido. Se manda
  `{ mail, inicio, fin, fila }` — **sin** `extras`: el server defaultea
  `result = "done"`.
- **Sin producto NO colapsa** (verificado en `lib/services/sheets-ingest.ts`):
  el gate de duplicados del origen sólo aplica si la fila trae `product_id`.
  IgnaWeb no manda producto → las hasta-10 tareas del mismo usuario/día entran
  todas.
- Setup: pegá `ignaweb-push.gs` en la planilla de IgnaWeb (Extensions → Apps
  Script), cargá las propiedades, y creá UN trigger sobre `ignawebPushTick`
  (conveniente: diario). Mandá un lote de prueba con `IGNAWEB_DRY_RUN=true`
  primero (calcula + loguea, sin POST). Planned cutover: sumá `IgnaWeb` a
  `SHEET_PULL_DISABLED_TITLES` (o su id a `SHEET_PULL_DISABLED_IDS`) para
  dejarla push-only.
- **Si el script NO va container-bound**, hay que agregar una property de
  spreadsheet id; hoy asume `getActiveSpreadsheet()` a propósito (cero IDs).
- **Si `Input` se limpia/reinicia entre ticks**, las filas no empujadas se
  pierden: la hoja de estado evita re-enviar, no recupera lo borrado. En ese
  caso habría que volver al modelo con espejo (M6/Shipping).
