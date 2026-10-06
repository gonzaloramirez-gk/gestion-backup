/**
 * 1688 mirror push — delta push from the 1688 mirror ("Hoja 1") to Tracker-Interno.
 *
 * CONTEXT (do not change the copy path):
 * - Another script owns the mirror: every ~5 min it does a full clear+copy of
 *   the external sheet (INPUT tab) into "Hoja 1". THIS FILE MUST NEVER touch
 *   that logic.
 * - Production reads the mirror via CSV polling. That path is UNTOUCHED by
 *   this script: we only READ "Hoja 1" and only WRITE the hidden state sheet
 *   `_push_state_1688` (key|hash), which the copy and the polling never read.
 *   The state name is 1688-specific on purpose: if this file and
 *   `m6-sync-and-push.gs` ever end up bound to spreadsheets that share tabs, the
 *   two states can never collide.
 *
 * 1688 MIRROR HEADERS (full clear+copy from INPUT, same pattern as M6):
 *   SEARCH_DATE, SIT_SITE_ID, GLOBAL_USER_PRODUCT_ID, OFFERING_ID,
 *   OFFERING_IMAGE, OFFERING_DOMAIN, OFFERING_TITLE, OFFERING_ATTRIBUTES,
 *   MSO_TITLE, MSO_FAMILY, MSO_VARIATION, MSO_URL, MSO_IMAGE, MSO_ATTRIBUTES,
 *   STATUS, USER_ID, TIMESTAMP_START, TIMESTAMP_END, FINAL_RESULT, DETAIL,
 *   OFFERING_ATT_VALOR_DECISION, RIVAL_ATT_VALOR_DECISION, TIM_DAY.
 *
 * WHAT THIS DOES (runs on its OWN time trigger, AFTER the copy):
 * 1. Reads all values of the mirror sheet (default "Hoja 1").
 * 2. Keeps only worked rows: STATUS done/completed (case-insensitive — 1688
 *    uses "Completed"), TIM_DAY equal to the TIMESTAMP_START calendar day
 *    (TIM_DAY wins over SEARCH_DATE; both are covered, FECHA absent here),
 *    and TIMESTAMP_START / TIMESTAMP_END on the same day (the endpoint
 *    rejects cross-day pairs).
 * 3. Builds the stable key LOWER(mail)|day|product|site|classified-result and
 *    a SHA-256 hash of the canonical row content. The key keeps the site
 *    segment for code parity with the M6 script; the server IGNORES the site
 *    for 1688 (isPerSiteCounting is M6-only), so same-product multi-site rows
 *    converge to one via the server product gate — exactly like a CSV re-pull.
 * 4. Diffs against the hidden `_push_state_1688` sheet (key|hash, created +
 *    hidden on first run — the ONLY write to this spreadsheet).
 * 5. POSTs ONLY changed/new rows to POST /api/ingest/sheets, grouped into
 *    pages BY COUNT (at most 2000 rows, at most 2000 per page), each row
 *    carrying its real mirror row number as `fila`; desdeFila/hastaFila are the
 *    min/max of those `fila` (informative: the server derives the slot from
 *    `fila`, not from the page offset). Pages may be non-contiguous — that is
 *    what collapses the ~1.098 pages of the 2026-10-01 incident into 4.
 *    (URL + secret come from Script Properties, never from code).
 * 6. Same robustness as the M6 script: state is checkpointed every 25 CONFIRMED
 *    pages (+ at end); optional `1688_MAX_PAGES_PER_TICK` (0 = unlimited)
 *    caps pages per tick; resends stay byte-identical.
 *
 * EXTRAS (1688 needs more than M6 — see serverside
 * `buildDetailJson` in lib/services/sheets-ingest.ts):
 * - DETAIL -> extras.DETAIL -> detail_json.detail (same column the CSV reads).
 * - OFFERING_ATT_VALOR_DECISION / RIVAL_ATT_VALOR_DECISION -> their own
 *   columns (same aliases as the CSV).
 * - Every other MSO_* / OFFERING_* column (MSO_TITLE, MSO_FAMILY,
 *   MSO_VARIATION, MSO_URL, MSO_IMAGE, MSO_ATTRIBUTES, OFFERING_ID,
 *   OFFERING_IMAGE, OFFERING_DOMAIN, OFFERING_TITLE, OFFERING_ATTRIBUTES —
 *   any spelling, matched by prefix) -> extras -> detail_json remainder.
 *   Only non-empty values are sent. The hash does NOT cover extras (same as
 *   M6): a detail-only in-place edit never re-sends, and even a forced
 *   resend is positionally ignored server-side — exactly like a CSV re-pull
 *   (append-only, accepted).
 * - Server cap: POST /api/ingest/sheets rejects any extras string value
 *   longer than 2000 chars (400 "extras tiene un valor demasiado largo" —
 *   see validatePushRow in lib/services/sheets-ingest.ts). The 1688
 *   MSO_/OFFERING_ attribute blobs exceed it, so EVERY extras value is
 *   truncated to 2000 chars here (plain cut, no marker — the hash does NOT
 *   cover extras, so truncation never changes row identity). Truncated
 *   values are counted in stats.truncatedExtras and logged per tick
 *   (truncatedExtras=N). M6 needs no such guard (it only sends
 *   FINAL_RESULT / product / site — all short), so the M6 push section
 *   carries no such truncation guard (intentional).
 *
 * WHY mirror-row slots (read before "simplifying" the `fila`): same as M6 —
 * `task_sheet_rows` has positional UNIQUEs, so slot = mirror row number
 * (header = 1, first data row = 2). It now travels EXPLICITLY as the per-row
 * `fila`, which is what allows non-contiguous pages; without `fila` the server
 * falls back to `desdeFila + index`, correct only for contiguous pages. Never
 * send sparse rows with a renumbered base (1..N) and no `fila`: the slot would
 * come from the page offset and would not be the mirror's.
 *
 * PROPERTIES (1688_ prefix mirrors the M6_ setup one-to-one; the prefix is
 * the only difference — see apps-script/README.md):
 *   1688_PUSH_URL, 1688_PUSH_SECRET (required),
 *   1688_PUSH_PLANILLA (default "1688"), 1688_MIRROR_SHEET (default "Hoja 1"),
 *   1688_STATE_SHEET (default "_push_state_1688"), 1688_BATCH_SIZE,
 *   1688_MAX_PAGES_PER_TICK, 1688_DRY_RUN, 1688_SPREADSHEET_ID.
 *
 * SETUP: see apps-script/README.md (trigger every 5-10 min AFTER the mirror
 * sync, properties to set, localhost-vs-prod URL, Executions-log check).
 *
 * WORK HOURS: the tick only POSTs during work hours
 * (America/Argentina/Buenos_Aires wall-clock -- Mon-Fri 09:00-18:00,
 * Sat-Sun 09:00-13:00, mirroring the server isWorkTime). Off-hours ticks log
 * and return without touching the spreadsheet or the state sheet.
 * 1688_DRY_RUN=true bypasses the gate (manual testing).
 */

var M1688_DEFAULTS = {
  PLANILLA: "1688",
  MIRROR_SHEET: "Hoja 1",
  STATE_SHEET: "_push_state_1688",
  BATCH_SIZE: 1000,
  MAX_BATCH_SIZE: 2000,
  MAX_EXTRAS_VALUE_LEN: 2000, // mirrors the server cap (validatePushRow rejects longer extras strings with 400)
  CHECKPOINT_PAGES: 25, // state save cadence (CONFIRMED pages only); + final save at end
  // Confirmación de páginas encoladas (modo intake): el drain corre AL FINAL del
  // tick, en rondas de 1 GET por job vivo. Ver "POR QUÉ el drain va al final".
  STATUS_POLL_ATTEMPTS: 4, // rondas máximas de GET /ingest/status
  STATUS_POLL_INTERVAL_MS: 1500, // pausa entre rondas
  STATUS_DRAIN_DEADLINE_MS: 45000, // techo del drain: nunca más de 45s del tick  MAX_PAGES_PER_TICK: 0, // 0 = unlimited; override via 1688_MAX_PAGES_PER_TICK
  SYNC_FROM_DATE: "2026-08-13", // same sealed-history cutoff as the server
};

/** Time-trigger entry point. Create ONE trigger on this function (see README). */
function m1688MirrorPushTick() {
  var cfg = m1688LoadConfig_();
  // Work-hours gate: outside work hours the tick does nothing (no POST, no
  // spreadsheet or state access). DRY_RUN bypasses it (manual testing).
  if (!cfg.dryRun && !m1688IsWorkTime_()) {
    console.log("[1688-push] outside work hours (America/Argentina/Buenos_Aires) -- no POST this tick.");
    return { sent: 0, insertadas: 0, pages: 0, skipped: "off-hours" };
  }
  var ss = cfg.spreadsheetId
    ? SpreadsheetApp.openById(cfg.spreadsheetId)
    : SpreadsheetApp.getActiveSpreadsheet();
  var mirror = ss.getSheetByName(cfg.mirrorSheet);
  if (!mirror) {
    throw new Error('[1688-push] mirror sheet not found: "' + cfg.mirrorSheet + '"');
  }
  var values = mirror.getDataRange().getValues();
  var built = m1688BuildPushRows_(values);
  console.log(
    "[1688-push] mirror rows=" + built.stats.total +
      " kept=" + built.stats.kept +
      " skipped(status)=" + built.stats.skippedStatus +
      " skipped(fecha)=" + built.stats.skippedFecha +
      " skipped(sameday)=" + built.stats.skippedSameDay +
      " skipped(omitted)=" + built.stats.skippedOmitted +
      " skipped(cutoff)=" + built.stats.skippedCutoff +
      " skipped(incomplete)=" + built.stats.skippedIncomplete +
      " truncatedExtras=" + built.stats.truncatedExtras,
  );

  var state = m1688LoadState_(ss, cfg.stateSheet);
  var changed = [];
  for (var i = 0; i < built.rows.length; i += 1) {
    var row = built.rows[i];
    if (state.map[row.key] !== row.hash) changed.push(row);
  }
  console.log("[1688-push] changed=" + changed.length + " (state keys=" + state.count + ")");

  if (changed.length === 0) {
    console.log("[1688-push] nothing to send — no POST, state sheet untouched.");
    return { sent: 0, insertadas: 0, pages: 0 };
  }
  var pagesAll = m1688GroupPages_(changed, cfg.batchSize);
  var pages = pagesAll;
  var capped = cfg.maxPagesPerTick > 0 && pagesAll.length > cfg.maxPagesPerTick;
  if (capped) pages = pagesAll.slice(0, cfg.maxPagesPerTick);
  if (cfg.dryRun) {
    console.log("[1688-push] DRY RUN — no POST, state sheet untouched. Pages=" + pages.length + (capped ? " (total " + pagesAll.length + ", capped by 1688_MAX_PAGES_PER_TICK=" + cfg.maxPagesPerTick + ")" : "") + " first key: " + changed[0].key);
    return { sent: changed.length, insertadas: 0, pages: pages.length, dryRun: true };
  }

  var totalInsertadas = 0;
  var failedPages = 0;
  var acked = 0;
  var ackedPages = 0;
  var pendingJobs = [];
  // ACK de una página CONFIRMADA: las claves entran al mapa en memoria y se
  // persisten con la cadencia de checkpoint (cada 25 páginas confirmadas).
  function ackPage(page, insertadas) {
    for (var k = 0; k < page.rows.length; k += 1) state.map[page.rows[k].key] = page.rows[k].hash;
    acked += page.rows.length;
    ackedPages += 1;
    totalInsertadas += insertadas || 0;
    if (ackedPages % M1688_DEFAULTS.CHECKPOINT_PAGES === 0) {
      m1688SaveState_(ss, cfg.stateSheet, state.map);
      console.log("[1688-push] checkpoint saved (" + acked + " keys, " + ackedPages + "/" + pages.length + " pages).");
    }
  }

  for (var p = 0; p < pages.length; p += 1) {
    var page = pages[p];
    var res = m1688PostBatch_(cfg.url, cfg.secret, {
      planilla: cfg.planilla,
      desdeFila: page.desdeFila,
      hastaFila: page.hastaFila,
      filas: page.filas,
    });
    console.log(
      "[1688-push] page " + (p + 1) + "/" + pages.length +
        (capped ? " (total " + pagesAll.length + ")" : "") +
        " mirrorRows=" + page.desdeFila + "-" + page.hastaFila +
        " rows=" + page.rows.length + " http=" + res.status +
        " enqueued=" + (res.enqueued ? "yes" : "no") + " insertadas=" + res.insertadas,
    );
    // 202 = encolado, NO consumido: la clave NO se guarda hasta ver `done` en
    // /ingest/status. Antes el 202 ackeyaba y una fila descartada quedaba
    // marcada como enviada para siempre.
    if (res.enqueued) {
      pendingJobs.push({ page: page, jobId: res.jobId });
      continue;
    }
    if (m1688DirectAcked_(res)) ackPage(page, res.insertadas);
    else failedPages += 1;
  }

  // Drain de confirmación al FINAL del tick (no por página: serializar sería
  // Σ(espera) en vez de max(espera), y la página N+1 ni siquiera estaría
  // encolada mientras esperamos la N). 1 GET por job vivo por ronda.
  var remaining = pendingJobs;
  var drainStart = Date.now();
  var roundsLeft = M1688_DEFAULTS.STATUS_POLL_ATTEMPTS;
  while (remaining.length > 0 && roundsLeft > 0 && Date.now() - drainStart < M1688_DEFAULTS.STATUS_DRAIN_DEADLINE_MS) {
    var stillPending = [];
    for (var q = 0; q < remaining.length; q += 1) {
      var item = remaining[q];
      var job = m1688JobStatus_(cfg, item.jobId);
      if (!job.known || job.status === "pending" || job.status === "running") {
        stillPending.push(item);
        continue;
      }
      // Estado terminal: `done` consume, `error` no. Colisiones sin reasignar
      // tampoco consumieron: sin slot libre la fila no entró.
      if (m1688PageAcked_(job)) {
        ackPage(item.page, 0);
      } else {
        failedPages += 1;
        console.log("[1688-push] page job " + String(item.jobId).slice(0, 8) + " status=" + job.status + " — NO ack, se reintenta el próximo tick.");
      }
    }
    remaining = stillPending;
    if (remaining.length === 0) break;
    roundsLeft -= 1;
    if (roundsLeft > 0 && Date.now() - drainStart < M1688_DEFAULTS.STATUS_DRAIN_DEADLINE_MS) {
      Utilities.sleep(M1688_DEFAULTS.STATUS_POLL_INTERVAL_MS);
    }
  }
  if (remaining.length > 0) {
    console.log("[1688-push] " + remaining.length + "/" + pendingJobs.length + " page(s) encoladas sin estado terminal tras " + M1688_DEFAULTS.STATUS_POLL_ATTEMPTS + " rondas — claves SIN guardar, se reintentan el próximo tick.");
  }

  // Guardado final SÓLO con claves confirmadas.
  if (acked > 0 && ackedPages % M1688_DEFAULTS.CHECKPOINT_PAGES !== 0) {
    m1688SaveState_(ss, cfg.stateSheet, state.map);
    console.log("[1688-push] state sheet updated (" + acked + " keys).");
  }
  if (capped) {
    console.log("[1688-push] tick capped at " + pages.length + "/" + pagesAll.length + " pages (1688_MAX_PAGES_PER_TICK=" + cfg.maxPagesPerTick + ") — remainder retries next tick.");
  }
  if (failedPages > 0) {
    throw new Error("[1688-push] " + failedPages + "/" + pages.length + " pages failed — state kept for retry next tick.");
  }
  console.log("[1688-push] done: sent=" + changed.length + " pages=" + pages.length + (capped ? " (total " + pagesAll.length + ")" : "") + " insertadas=" + totalInsertadas);
  return { sent: changed.length, insertadas: totalInsertadas, pages: pages.length };
}

/** Reads config from Script Properties. URL + secret are NEVER logged. */
function m1688LoadConfig_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  var url = (props["1688_PUSH_URL"] || "").trim();
  var secret = (props["1688_PUSH_SECRET"] || "").trim();
  if (!url) throw new Error("[1688-push] missing Script Property 1688_PUSH_URL (see apps-script/README.md).");
  if (!secret) throw new Error("[1688-push] missing Script Property 1688_PUSH_SECRET (see apps-script/README.md).");
  var batchRaw = parseInt(props["1688_BATCH_SIZE"] || "", 10);
  var maxPagesRaw = parseInt(props["1688_MAX_PAGES_PER_TICK"] || "", 10);
  return {
    url: url,
    secret: secret,
    // Base del intake (sin /status?id=): el 202 trae el id del job y el ACK
    // condicional lo consulta acá. Mismo host y mismo secreto que el POST.
    statusBase: m1688StatusBase_(url),
    planilla: (props["1688_PUSH_PLANILLA"] || M1688_DEFAULTS.PLANILLA).trim() || M1688_DEFAULTS.PLANILLA,
    mirrorSheet: (props["1688_MIRROR_SHEET"] || M1688_DEFAULTS.MIRROR_SHEET).trim() || M1688_DEFAULTS.MIRROR_SHEET,
    stateSheet: (props["1688_STATE_SHEET"] || M1688_DEFAULTS.STATE_SHEET).trim() || M1688_DEFAULTS.STATE_SHEET,
    spreadsheetId: (props["1688_SPREADSHEET_ID"] || "").trim(),
    batchSize: isNaN(batchRaw) || batchRaw < 1 ? M1688_DEFAULTS.BATCH_SIZE : Math.min(batchRaw, M1688_DEFAULTS.MAX_BATCH_SIZE),
    maxPagesPerTick: isNaN(maxPagesRaw) || maxPagesRaw < 0 ? M1688_DEFAULTS.MAX_PAGES_PER_TICK : maxPagesRaw,
    dryRun: String(props["1688_DRY_RUN"] || "").trim().toLowerCase() === "true",
  };
}

/**
 * Work-hours gate (mirrors the server isWorkTime in lib/domain/date.ts):
 * America/Argentina/Buenos_Aires wall-clock -- Mon-Fri 09:00-18:00,
 * Sat-Sun 09:00-13:00. Uses explicit-TZ Utilities.formatDate ("u" = ISO
 * weekday 1 = Monday .. 7 = Sunday, "H" = 0-23 hour), so it does not depend
 * on the script project's own timezone setting.
 */
function m1688IsWorkTime_() {
  var tz = "America/Argentina/Buenos_Aires";
  var now = new Date();
  var dow = Number(Utilities.formatDate(now, tz, "u"));
  var hour = Number(Utilities.formatDate(now, tz, "H"));
  if (dow <= 5) return hour >= 9 && hour < 18;
  return hour >= 9 && hour < 13;
}

/**
 * Status endpoint of the intake, derived from the push URL:
 * https://host/ingest/sheets -> https://host/ingest/status
 * Keeps the ACK path in lockstep with the POST URL (same host + secret).
 */
function m1688StatusBase_(pushUrl) {
  var trimmed = String(pushUrl == null ? "" : pushUrl).trim();
  var cut2 = trimmed.lastIndexOf("/");
  if (cut2 <= 0) return trimmed;
  return trimmed.slice(0, cut2);
}

/**
 * Reads one enqueued job's state. Never throws: an unreadable status means
 * "not confirmed", so the page retries next tick.
 */
function m1688JobStatus_(cfg, jobId) {
  var response;
  try {
    response = UrlFetchApp.fetch(cfg.statusBase + "/status?id=" + encodeURIComponent(jobId), {
      method: "get",
      headers: { "x-ingest-secret": cfg.secret, "ngrok-skip-browser-warning": "true" },
      muteHttpExceptions: true,
    });
  } catch (err) {
    console.log("[1688-push] status GET failed (network): " + (err && err.message ? err.message : err));
    return { known: false };
  }
  var code = response.getResponseCode();
  var text = "";
  try { text = response.getContentText(); } catch (err) { text = ""; }
  var parsed = null;
  try { parsed = JSON.parse(text); } catch (err) { parsed = null; }
  if (code === 200 && parsed && parsed.ok === true) {
    var status = String(parsed.status || "");
    if (status === "done" || status === "error" || status === "running" || status === "pending") {
      return { known: true, status: status, result: String(parsed.result == null ? "" : parsed.result) };
    }
  }
  return { known: false };
}

/**
 * ¿El server CONSUMIÓ la página? Sólo entonces se guarda la clave.
 * - Intake (202 + id): confirma el estado terminal `done`. Un `error` NO ack.
 * - Colisiones: si el `result` reporta colisiones sin slotsReasignados
 *   suficientes, alguna fila NO entró y la página se reintenta el próximo tick.
 */
function m1688PageAcked_(job) {
  if (!job.known || job.status !== "done") return false;
  var text = String(job.result == null ? "" : job.result);
  var colMatch = text.match(/(\d+)\s*colisiones/);
  if (!colMatch) return true;
  var colisiones = Number(colMatch[1]) || 0;
  if (colisiones === 0) return true;
  var reasMatch = text.match(/\+\s*(\d+)\s*reasignad/);
  var reasignados = reasMatch ? Number(reasMatch[1]) || 0 : 0;
  if (reasignados < colisiones) {
    console.log("[1688-push] job consumió la página con " + colisiones + " colisiones y sólo " + reasignados + " reasignadas — NO ack (se reintenta).");
    return false;
  }
  return true;
}

/** The server reported the whole batch as consumed (direct mode, 200 + ok). */
function m1688DirectAcked_(res) {
  if (!res || !res.ok) return false;
  var colisiones = Number(res.colisiones) || 0;
  if (colisiones === 0) return true;
  var reasignados = Number(res.slotsReasignados) || 0;
  if (reasignados < colisiones) {
    console.log("[1688-push] página con " + colisiones + " colisiones y sólo " + reasignados + " reasignadas — NO ack (se reintenta).");
    return false;
  }
  return true;
}

/**
 * Groups changed rows into POST pages: maximal runs of CONSECUTIVE mirror
 * rows (singletons allowed), chunked to `batchSize`. Each page carries
 * desdeFila/hastaFila = its mirror bounds, so the server assigns
 * sort_order = mirror row number (positional stability — see file header).
 * Only changed rows are ever sent: runs are consecutive BY CONSTRUCTION
 * (no filler rows), so filas.length always matches the range.
 * Intra-page origin dupes (same mail|day|product|site|result twice, i.e. the
 * origin exported the same physical row twice) keep the FIRST only — the same
 * "solo se trabaja con un solo id" gate the server applies per request.
 */
function m1688GroupPages_(changed, batchSize) {
  var ordered = changed.slice().sort(function (a, b) { return a.n - b.n; });
  var cap = Math.min(Math.max(batchSize, 1), M1688_DEFAULTS.MAX_BATCH_SIZE);
  var pages = [];
  for (var off = 0; off < ordered.length; off += cap) {
    var chunk = ordered.slice(off, off + cap);
    var seen = {};
    var kept = [];
    for (var j = 0; j < chunk.length; j += 1) {
      var gate = chunk[j].gateKey;
      if (seen[gate]) continue;
      seen[gate] = true;
      kept.push(chunk[j]);
    }
    if (kept.length > 0) pages.push(m1688PageOf_(kept));
  }
  return pages;
}

/** One POST page from a COUNT-based chunk (may be NON-contiguous). */
function m1688PageOf_(rows) {
  return {
    desdeFila: rows[0].n,
    hastaFila: rows[rows.length - 1].n,
    rows: rows,
    filas: rows.map(function (r) { return r.body; }),
  };
}

/**
 * Maps raw mirror values to deterministic push rows.
 * Each row keeps `n` = its 1-based mirror row number (header = 1): the
 * positional slot the server will store as sort_order via desdeFila/hastaFila.
 * Returns { rows: [{n, key, gateKey, hash, body}], stats }.
 *
 * Column coverage vs the 1688 headers: STATUS/USER_ID/TIM_DAY reuse the same
 * alias lists as the M6 script (STATUS <- task_status|status, USER_ID <-
 * user|user_id, TIM_DAY <- fecha|tim_day|search_date|date|update date with
 * TIM_DAY winning over SEARCH_DATE); DETAIL, OFFERING_ATT_VALOR_DECISION and
 * RIVAL_ATT_VALOR_DECISION are looked up by exact name; every remaining
 * MSO_* / OFFERING_* column is picked up by prefix (any spelling — covers both
 * OFFERING_ATTRIBUTES here and the OFFERING_ATRIBUTES typo in the M6 mirror).
 */
function m1688BuildPushRows_(values) {
  var stats = {
    total: 0, kept: 0, skippedStatus: 0, skippedFecha: 0, skippedSameDay: 0,
    skippedOmitted: 0, skippedCutoff: 0, skippedIncomplete: 0, truncatedExtras: 0,
  };
  if (!values || values.length < 2) return { rows: [], stats: stats };
  var header = values[0].map(function (h) { return String(h == null ? "" : h).trim().toLowerCase(); });
  function col() {
    for (var n = 0; n < arguments.length; n += 1) {
      var idx = header.indexOf(String(arguments[n]).toLowerCase());
      if (idx !== -1) return idx;
    }
    return -1;
  }
  var cStatus = col("task_status", "status");
  var cUser = col("user", "user_id");
  var cFecha = col("fecha", "tim_day", "search_date", "date", "update date");
  var cResult = col("final_result", "decision");
  var cProduct = col("global_user_product_id", "product_id", "user_product_id");
  var cSite = col("sit_site_id", "site_id", "site");
  var cStart = col("timestamp_start", "timestamp_init");
  var cEnd = col("timestamp_end", "timestamp_finish");
  var cDetail = col("detail");
  var cOffering = col("offering_att_valor_decision");
  var cRival = col("rival_att_valor_decision");
  if (cStatus === -1 || cUser === -1 || cFecha === -1 || cStart === -1 || cEnd === -1) {
    throw new Error("[1688-push] mirror is missing a required column (need STATUS, USER_ID, TIM_DAY, TIMESTAMP_START, TIMESTAMP_END).");
  }
  // Prefix extras: every MSO_* / OFFERING_* column not already mapped above
  // (keeps any present/future context column without code changes).
  var cPrefixExtras = [];
  for (var h = 0; h < header.length; h += 1) {
    var name = header[h];
    if (name.indexOf("mso_") !== 0 && name.indexOf("offering_") !== 0) continue;
    if (h === cDetail || h === cOffering || h === cRival || h === cResult || h === cProduct || h === cSite) continue;
    cPrefixExtras.push(h);
  }

  var rows = [];
  for (var r = 1; r < values.length; r += 1) {
    var line = values[r];
    var status = String(line[cStatus] == null ? "" : line[cStatus]).trim().toLowerCase();
    var mailRaw = String(line[cUser] == null ? "" : line[cUser]).trim();
    var inicio = m1688FmtTs_(line[cStart]);
    var fin = m1688FmtTs_(line[cEnd]);
    if (!mailRaw || !inicio || !fin) {
      // Blank separator / partially written row from the copy — skip quietly.
      if (mailRaw || inicio || fin) stats.skippedIncomplete += 1;
      continue;
    }
    stats.total += 1;
    if (status !== "done" && status !== "completed") { stats.skippedStatus += 1; continue; }
    var day = inicio.slice(0, 10);
    if (fin.slice(0, 10) !== day) { stats.skippedSameDay += 1; continue; }
    if (m1688FmtDay_(line[cFecha]) !== day) { stats.skippedFecha += 1; continue; }
    if (day < M1688_DEFAULTS.SYNC_FROM_DATE) { stats.skippedCutoff += 1; continue; }
    var rawResult = cResult === -1 ? "" : String(line[cResult] == null ? "" : line[cResult]).trim();
    var classified = m1688Classify_(rawResult);
    if (classified === "omitted") { stats.skippedOmitted += 1; continue; }
    var product = cProduct === -1 ? "" : String(line[cProduct] == null ? "" : line[cProduct]).trim();
    var site = cSite === -1 ? "" : String(line[cSite] == null ? "" : line[cSite]).trim();
    var result = rawResult === "" ? "done" : classified; // same default as the server
    var key = mailRaw.toLowerCase() + "|" + day + "|" + product + "|" + site + "|" + result;
    // Fixed extras order + SHA-256 over the canonical string: the same mirror
    // input always yields the same bytes, so retries are byte-identical and
    // the server dedupes them to 0 inserts. Mail is lowercased in the key
    // (the server resolves members case-insensitively, so a mail-only case
    // change is NOT a new row); product/site keep raw case. Extras stay OUT
    // of the hash on purpose (same as M6): a detail-only edit never re-sends,
    // and a forced resend is positionally ignored like a CSV re-pull.
    var extras = {};
    if (rawResult !== "") m1688PutExtra_(extras, "FINAL_RESULT", rawResult, stats);
    if (product !== "") m1688PutExtra_(extras, "GLOBAL_USER_PRODUCT_ID", product, stats);
    if (site !== "") m1688PutExtra_(extras, "SIT_SITE_ID", site, stats);
    var detailRaw = cDetail === -1 ? "" : String(line[cDetail] == null ? "" : line[cDetail]).trim();
    if (detailRaw !== "") m1688PutExtra_(extras, "DETAIL", detailRaw, stats);
    var offeringRaw = cOffering === -1 ? "" : String(line[cOffering] == null ? "" : line[cOffering]).trim();
    if (offeringRaw !== "") m1688PutExtra_(extras, "OFFERING_ATT_VALOR_DECISION", offeringRaw, stats);
    var rivalRaw = cRival === -1 ? "" : String(line[cRival] == null ? "" : line[cRival]).trim();
    if (rivalRaw !== "") m1688PutExtra_(extras, "RIVAL_ATT_VALOR_DECISION", rivalRaw, stats);
    for (var e = 0; e < cPrefixExtras.length; e += 1) {
      var colIdx = cPrefixExtras[e];
      var val = String(line[colIdx] == null ? "" : line[colIdx]).trim();
      if (val === "") continue;
      var keyName = String(values[0][colIdx] == null ? "" : values[0][colIdx]).trim();
      if (keyName === "" || extras[keyName] !== undefined) continue;
      m1688PutExtra_(extras, keyName, val, stats);
    }
    var body = {
      mail: mailRaw,
      inicio: inicio,
      fin: fin,
      // `fila` = número real de fila del espejo (1-based, header incluido). El
      // server lo usa como sort_order, así que páginas NO contiguas conservan el
      // slot correcto: es lo que habilita el paging por cantidad.
      fila: r + 1,
      extras: extras,
    };
    var hash = m1688Hash_(mailRaw.toLowerCase() + "|" + inicio + "|" + fin + "|" + result + "|" + product + "|" + site);
    rows.push({ n: r + 1, key: key, gateKey: key, hash: hash, body: body });
    stats.kept += 1;
  }
  return { rows: rows, stats: stats };
}

/**
 * Puts one extras value, truncating to the server cap (2000 chars) when the
 * 1688 MSO_/OFFERING_ attribute blobs exceed it. Plain cut, no marker: the
 * hash does NOT cover extras, so truncation never changes row identity and
 * retries stay byte-identical. Counts every truncated value in
 * stats.truncatedExtras (logged per tick).
 */
function m1688PutExtra_(extras, keyName, val, stats) {
  if (val.length > M1688_DEFAULTS.MAX_EXTRAS_VALUE_LEN) {
    extras[keyName] = val.slice(0, M1688_DEFAULTS.MAX_EXTRAS_VALUE_LEN);
    stats.truncatedExtras += 1;
  } else {
    extras[keyName] = val;
  }
}

/** Same classification order as classifyResult() on the server — keep in sync. */
function m1688Classify_(value) {
  var raw = String(value == null ? "" : value).trim().toLowerCase();
  if (!raw) return "other";
  if (raw.indexOf("omitted") !== -1) return "omitted";
  if (raw.indexOf("not_found") !== -1 || raw.indexOf("notfound") !== -1) return "not_found";
  if (raw.indexOf("found") !== -1) return "found";
  if (raw.indexOf("no_match") !== -1 || raw.indexOf("no match") !== -1) return "no_match";
  if (raw.indexOf("hard") !== -1) return "hard_match";
  if (raw.indexOf("soft") !== -1) return "soft_match";
  return "other";
}

/** Any Sheets/CSV day value -> "YYYY-MM-DD" (Date objects, ISO, dd/mm/yyyy). */
function m1688FmtDay_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return m1688Pad_(value.getFullYear()) + "-" + m1688Pad_(value.getMonth() + 1) + "-" + m1688Pad_(value.getDate());
  }
  var s = String(value).trim();
  var iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return iso[1] + "-" + m1688Pad_(iso[2]) + "-" + m1688Pad_(iso[3]);
  var eu = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (eu) return eu[3] + "-" + m1688Pad_(eu[2]) + "-" + m1688Pad_(eu[1]);
  return "";
}

/** Any Sheets/CSV timestamp -> "YYYY-MM-DD HH:MM:SS" (local sheet time, no TZ shift). */
function m1688FmtTs_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return m1688FmtDay_(value) + " " + m1688Pad_(value.getHours()) + ":" + m1688Pad_(value.getMinutes()) + ":" + m1688Pad_(value.getSeconds());
  }
  var s = String(value).trim();
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})/);
  if (m) {
    return m[1] + "-" + m1688Pad_(m[2]) + "-" + m1688Pad_(m[3]) + " " + m1688Pad_(m[4]) + ":" + m[5] + ":" + m[6];
  }
  return "";
}

function m1688Pad_(n) {
  var s = String(n);
  return s.length >= 2 ? s : "0" + s;
}

function m1688Hash_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  var hex = "";
  for (var i = 0; i < bytes.length; i += 1) {
    var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (b < 16 ? "0" : "") + b.toString(16);
  }
  return hex;
}

/** Loads key->hash from the hidden state sheet (empty map when it has no rows yet). */
function m1688LoadState_(ss, stateSheetName) {
  var sheet = ss.getSheetByName(stateSheetName);
  if (!sheet) return { map: {}, count: 0, missing: true };
  var last = sheet.getLastRow();
  if (last < 2) return { map: {}, count: 0, missing: false };
  var data = sheet.getRange(2, 1, last - 1, 2).getValues();
  var map = {};
  for (var i = 0; i < data.length; i += 1) {
    var k = String(data[i][0] == null ? "" : data[i][0]).trim();
    var h = String(data[i][1] == null ? "" : data[i][1]).trim();
    if (k) map[k] = h;
  }
  return { map: map, count: Object.keys(map).length, missing: false };
}

/**
 * Persists key->hash (creates + hides the sheet on first run). Single batched
 * write. This is the ONLY write this script ever does to the spreadsheet.
 */
function m1688SaveState_(ss, stateSheetName, map) {
  var sheet = ss.getSheetByName(stateSheetName);
  if (!sheet) {
    sheet = ss.insertSheet(stateSheetName);
    sheet.getRange(1, 1, 1, 2).setValues([["key", "hash"]]);
    sheet.hideSheet();
  }
  var keys = Object.keys(map).sort();
  var data = keys.map(function (k) { return [k, map[k]]; });
  sheet.clearContents();
  sheet.getRange(1, 1, 1, 2).setValues([["key", "hash"]]);
  if (data.length > 0) sheet.getRange(2, 1, data.length, 2).setValues(data);
  if (!sheet.isSheetHidden()) sheet.hideSheet();
}

function m1688PostBatch_(url, secret, payload) {
  var response;
  try {
    response = UrlFetchApp.fetch(url, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(payload),
      headers: { "x-ingest-secret": secret, "ngrok-skip-browser-warning": "true" },
      muteHttpExceptions: true,
    });
  } catch (err) {
    console.log("[1688-push] POST failed (network): " + (err && err.message ? err.message : err));
    return { status: 0, ok: false, enqueued: false, insertadas: 0 };
  }
  var status = response.getResponseCode();
  var text = "";
  try { text = response.getContentText(); } catch (err) { text = ""; }
  var parsed = null;
  try { parsed = JSON.parse(text); } catch (err) { parsed = null; }
  // Never log the payload secret or full bodies — counts only.
  //
  // 202 {ok, id, status:"pending"} = ENCOLADO, todavía NO consumido. La página
  // queda pendiente de confirmación (GET /status) y sus claves NO se guardan
  // hasta ver `done` — antes el 202 ackeyaba y una fila descartada quedaba
  // marcada como enviada para siempre.
  if (status === 202 && parsed && parsed.ok === true && parsed.id) {
    return { status: status, ok: false, enqueued: true, jobId: String(parsed.id), insertadas: 0 };
  }
  if (status === 200 && parsed && parsed.ok === true) {
    return {
      status: status,
      ok: true,
      enqueued: false,
      insertadas: Number(parsed.insertadas) || 0,
      colisiones: parsed.colisiones === undefined ? null : Number(parsed.colisiones) || 0,
      slotsReasignados: parsed.slotsReasignados === undefined ? null : Number(parsed.slotsReasignados) || 0,
    };
  }
  console.log("[1688-push] POST rejected http=" + status + " body=" + String(text).slice(0, 300));
  return { status: status, ok: false, enqueued: false, insertadas: 0 };
}
