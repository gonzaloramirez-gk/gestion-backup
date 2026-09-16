/**
 * M6 mirror push — delta push from the M6 mirror ("Hoja 1") to Tracker-Interno.
 *
 * CONTEXT (do not change the copy path):
 * - Another script (`sincronizarPlanillasPesadas`) owns the mirror: every ~5 min
 *   it does a full clear+copy of the external sheet into "Hoja 1" (5000-row
 *   batches). THIS FILE MUST NEVER touch that logic.
 * - Production reads the mirror via CSV polling. That path is UNTOUCHED by
 *   this script: we only READ "Hoja 1" and only WRITE the hidden state sheet
 *   `_push_state` (key|hash), which the copy and the polling never read.
 *
 * WHAT THIS DOES (runs on its OWN time trigger, AFTER the copy):
 * 1. Reads all values of the mirror sheet (default "Hoja 1").
 * 2. Keeps only worked rows: TASK_STATUS done/completed (case-insensitive),
 *    FECHA equal to the TIMESTAMP_START calendar day, and TIMESTAMP_START /
 *    TIMESTAMP_END on the same day (the endpoint rejects cross-day pairs).
 * 3. Builds the stable key LOWER(mail)|day|product|site|classified-result and
 *    a SHA-256 hash of the canonical row content.
 * 4. Diffs against the hidden `_push_state` sheet (key|hash, created + hidden
 *    on first run — the ONLY write to this spreadsheet).
 * 5. POSTs ONLY changed/new rows to POST /api/ingest/sheets, grouped into
 *    pages of CONSECUTIVE mirror rows (singletons allowed), each page with
 *    desdeFila/hastaFila = its mirror bounds and at most 2000 rows
 *    (URL + secret come from Script Properties, never from code).
 * 6. Robustness for the big first run (e.g. 3239 changed rows in 1098
 *    fragmented pages): state is checkpointed to `_push_state` every 25
 *    acked pages (+ at end), so a 6-minute timeout keeps progress and the
 *    next tick resumes with the remainder only. Optional Script Property
 *    M6_MAX_PAGES_PER_TICK (0 = unlimited) caps pages per tick for
 *    predictable tick length; the un-acked remainder retries next tick by
 *    design. Resends stay byte-identical; contiguity rule unchanged.
 *
 * WHY mirror-row slots (read before "simplifying" this):
 * - `task_sheet_rows` has positional UNIQUEs (migrations 030 without result,
 *   041 with result): INSERT OR IGNORE silently drops any row whose
 *   (member, date, sort_order) slot is already taken — even when the content
 *   is brand new. The CSV path derives the slot from the sheet position, so
 *   the push MUST do the same: slot = mirror row number (header = 1, first
 *   data row = 2). A resend then hits the same slot with the same content and
 *   dedupes to 0 inserts (byte-identical, idempotent); an in-place edit at the
 *   same position is positionally ignored EXACTLY like a CSV re-pull would
 *   ignore it (append-only, accepted — proven by tests/m6-mirror-push-parity).
 * - NEVER send sparse rows with a renumbered base (1..N): their slots would
 *   collide with unrelated old rows and new effective rows would be lost.
 *
 * SETUP: see apps-script/README.md (trigger every 5-10 min AFTER the mirror
 * sync, properties to set, localhost-vs-prod URL, Executions-log check).
 *
 * WORK HOURS: the tick only POSTs during work hours
 * (America/Argentina/Buenos_Aires wall-clock -- Mon-Fri 09:00-18:00,
 * Sat-Sun 09:00-13:00, mirroring the server isWorkTime). Off-hours ticks log
 * and return without touching the spreadsheet or the state sheet.
 * M6_DRY_RUN=true bypasses the gate (manual testing).
 */

var M6_DEFAULTS = {
  PLANILLA: "M6",
  MIRROR_SHEET: "Hoja 1",
  STATE_SHEET: "_push_state",
  BATCH_SIZE: 1000,
  MAX_BATCH_SIZE: 2000,
  CHECKPOINT_PAGES: 25, // state save cadence (acked pages); + final save at end
  MAX_PAGES_PER_TICK: 0, // 0 = unlimited; override via M6_MAX_PAGES_PER_TICK
  SYNC_FROM_DATE: "2026-08-13", // same sealed-history cutoff as the server
};

/** Time-trigger entry point. Create ONE trigger on this function (see README). */
function m6MirrorPushTick() {
  var cfg = m6LoadConfig_();
  // Work-hours gate: outside work hours the tick does nothing (no POST, no
  // spreadsheet or state access). DRY_RUN bypasses it (manual testing).
  if (!cfg.dryRun && !m6IsWorkTime_()) {
    console.log("[m6-push] outside work hours (America/Argentina/Buenos_Aires) -- no POST this tick.");
    return { sent: 0, insertadas: 0, pages: 0, skipped: "off-hours" };
  }
  var ss = cfg.spreadsheetId
    ? SpreadsheetApp.openById(cfg.spreadsheetId)
    : SpreadsheetApp.getActiveSpreadsheet();
  var mirror = ss.getSheetByName(cfg.mirrorSheet);
  if (!mirror) {
    throw new Error('[m6-push] mirror sheet not found: "' + cfg.mirrorSheet + '"');
  }
  var values = mirror.getDataRange().getValues();
  var built = m6BuildPushRows_(values);
  console.log(
    "[m6-push] mirror rows=" + built.stats.total +
      " kept=" + built.stats.kept +
      " skipped(status)=" + built.stats.skippedStatus +
      " skipped(fecha)=" + built.stats.skippedFecha +
      " skipped(sameday)=" + built.stats.skippedSameDay +
      " skipped(omitted)=" + built.stats.skippedOmitted +
      " skipped(cutoff)=" + built.stats.skippedCutoff +
      " skipped(incomplete)=" + built.stats.skippedIncomplete,
  );

  var state = m6LoadState_(ss, cfg.stateSheet);
  var changed = [];
  for (var i = 0; i < built.rows.length; i += 1) {
    var row = built.rows[i];
    if (state.map[row.key] !== row.hash) changed.push(row);
  }
  console.log("[m6-push] changed=" + changed.length + " (state keys=" + state.count + ")");

  if (changed.length === 0) {
    console.log("[m6-push] nothing to send — no POST, state sheet untouched.");
    return { sent: 0, insertadas: 0, pages: 0 };
  }
  var pagesAll = m6GroupPages_(changed, cfg.batchSize);
  var pages = pagesAll;
  var capped = cfg.maxPagesPerTick > 0 && pagesAll.length > cfg.maxPagesPerTick;
  if (capped) pages = pagesAll.slice(0, cfg.maxPagesPerTick);
  if (cfg.dryRun) {
    console.log("[m6-push] DRY RUN — no POST, state sheet untouched. Pages=" + pages.length + (capped ? " (total " + pagesAll.length + ", capped by M6_MAX_PAGES_PER_TICK=" + cfg.maxPagesPerTick + ")" : "") + " first key: " + changed[0].key);
    return { sent: changed.length, insertadas: 0, pages: pages.length, dryRun: true };
  }

  var totalInsertadas = 0;
  var failedPages = 0;
  var acked = 0;
  var ackedPages = 0;
  for (var p = 0; p < pages.length; p += 1) {
    var page = pages[p];
    var res = m6PostBatch_(cfg.url, cfg.secret, {
      planilla: cfg.planilla,
      desdeFila: page.desdeFila,
      hastaFila: page.hastaFila,
      filas: page.filas,
    });
    console.log(
      "[m6-push] page " + (p + 1) + "/" + pages.length +
        (capped ? " (total " + pagesAll.length + ")" : "") +
        " mirrorRows=" + page.desdeFila + "-" + page.hastaFila +
        " rows=" + page.rows.length + " http=" + res.status +
        " ok=" + res.ok + " insertadas=" + res.insertadas,
    );
    if (res.ok) {
      totalInsertadas += res.insertadas;
      for (var k = 0; k < page.rows.length; k += 1) state.map[page.rows[k].key] = page.rows[k].hash;
      acked += page.rows.length;
      ackedPages += 1;
      // Incremental checkpoint: a 6-minute timeout keeps progress and the
      // next tick resumes with the remainder only (resends stay
      // byte-identical, so already-acked rows dedupe to 0 inserts anyway).
      if (ackedPages % M6_DEFAULTS.CHECKPOINT_PAGES === 0) {
        m6SaveState_(ss, cfg.stateSheet, state.map);
        console.log("[m6-push] checkpoint saved (" + acked + " keys, " + ackedPages + "/" + pages.length + " pages).");
      }
    } else {
      failedPages += 1;
    }
  }

  if (acked > 0 && ackedPages % M6_DEFAULTS.CHECKPOINT_PAGES !== 0) {
    m6SaveState_(ss, cfg.stateSheet, state.map);
    console.log("[m6-push] state sheet updated (" + acked + " keys).");
  }
  if (capped) {
    console.log("[m6-push] tick capped at " + pages.length + "/" + pagesAll.length + " pages (M6_MAX_PAGES_PER_TICK=" + cfg.maxPagesPerTick + ") — remainder retries next tick.");
  }
  if (failedPages > 0) {
    throw new Error("[m6-push] " + failedPages + "/" + pages.length + " pages failed — state kept for retry next tick.");
  }
  console.log("[m6-push] done: sent=" + changed.length + " pages=" + pages.length + (capped ? " (total " + pagesAll.length + ")" : "") + " insertadas=" + totalInsertadas);
  return { sent: changed.length, insertadas: totalInsertadas, pages: pages.length };
}

/** Reads config from Script Properties. URL + secret are NEVER logged. */
function m6LoadConfig_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  var url = (props.M6_PUSH_URL || "").trim();
  var secret = (props.M6_PUSH_SECRET || "").trim();
  if (!url) throw new Error("[m6-push] missing Script Property M6_PUSH_URL (see apps-script/README.md).");
  if (!secret) throw new Error("[m6-push] missing Script Property M6_PUSH_SECRET (see apps-script/README.md).");
  var batchRaw = parseInt(props.M6_BATCH_SIZE || "", 10);
  var maxPagesRaw = parseInt(props.M6_MAX_PAGES_PER_TICK || "", 10);
  return {
    url: url,
    secret: secret,
    planilla: (props.M6_PUSH_PLANILLA || M6_DEFAULTS.PLANILLA).trim() || M6_DEFAULTS.PLANILLA,
    mirrorSheet: (props.M6_MIRROR_SHEET || M6_DEFAULTS.MIRROR_SHEET).trim() || M6_DEFAULTS.MIRROR_SHEET,
    stateSheet: (props.M6_STATE_SHEET || M6_DEFAULTS.STATE_SHEET).trim() || M6_DEFAULTS.STATE_SHEET,
    spreadsheetId: (props.M6_SPREADSHEET_ID || "").trim(),
    batchSize: isNaN(batchRaw) || batchRaw < 1 ? M6_DEFAULTS.BATCH_SIZE : Math.min(batchRaw, M6_DEFAULTS.MAX_BATCH_SIZE),
    maxPagesPerTick: isNaN(maxPagesRaw) || maxPagesRaw < 0 ? M6_DEFAULTS.MAX_PAGES_PER_TICK : maxPagesRaw,
    dryRun: String(props.M6_DRY_RUN || "").trim().toLowerCase() === "true",
  };
}

/**
 * Work-hours gate (mirrors the server isWorkTime in lib/domain/date.ts):
 * America/Argentina/Buenos_Aires wall-clock -- Mon-Fri 09:00-18:00,
 * Sat-Sun 09:00-13:00. Uses explicit-TZ Utilities.formatDate ("u" = ISO
 * weekday 1 = Monday .. 7 = Sunday, "H" = 0-23 hour), so it does not depend
 * on the script project's own timezone setting.
 */
function m6IsWorkTime_() {
  var tz = "America/Argentina/Buenos_Aires";
  var now = new Date();
  var dow = Number(Utilities.formatDate(now, tz, "u"));
  var hour = Number(Utilities.formatDate(now, tz, "H"));
  if (dow <= 5) return hour >= 9 && hour < 18;
  return hour >= 9 && hour < 13;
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
function m6GroupPages_(changed, batchSize) {
  var ordered = changed.slice().sort(function (a, b) { return a.n - b.n; });
  var runs = [];
  var current = [];
  for (var i = 0; i < ordered.length; i += 1) {
    if (current.length > 0 && ordered[i].n !== current[current.length - 1].n + 1) {
      runs.push(current);
      current = [];
    }
    current.push(ordered[i]);
  }
  if (current.length > 0) runs.push(current);

  var cap = Math.min(Math.max(batchSize, 1), M6_DEFAULTS.MAX_BATCH_SIZE);
  var pages = [];
  for (var r = 0; r < runs.length; r += 1) {
    for (var off = 0; off < runs[r].length; off += cap) {
      var chunk = runs[r].slice(off, off + cap);
      var seen = {};
      var kept = [];
      for (var j = 0; j < chunk.length; j += 1) {
        var gate = chunk[j].gateKey;
        if (seen[gate]) continue;
        seen[gate] = true;
        kept.push(chunk[j]);
      }
      // Dropping an intra-page dupe can split contiguity (e.g. kept [5,7]):
      // emit one page per consecutive sub-run so filas.length always matches
      // desdeFila..hastaFila (the server rejects gapped ranges with 400).
      var sub = [];
      for (var s = 0; s < kept.length; s += 1) {
        if (sub.length > 0 && kept[s].n !== sub[sub.length - 1].n + 1) {
          pages.push(m6PageOf_(sub));
          sub = [];
        }
        sub.push(kept[s]);
      }
      if (sub.length > 0) pages.push(m6PageOf_(sub));
    }
  }
  return pages;
}

/** One POST page from a consecutive run: filas.length == range length. */
function m6PageOf_(run) {
  return {
    desdeFila: run[0].n,
    hastaFila: run[run.length - 1].n,
    rows: run,
    filas: run.map(function (r) { return r.body; }),
  };
}

/**
 * Maps raw mirror values to deterministic push rows.
 * Each row keeps `n` = its 1-based mirror row number (header = 1): the
 * positional slot the server will store as sort_order via desdeFila/hastaFila.
 * Returns { rows: [{n, key, gateKey, hash, body}], stats }.
 */
function m6BuildPushRows_(values) {
  var stats = {
    total: 0, kept: 0, skippedStatus: 0, skippedFecha: 0, skippedSameDay: 0,
    skippedOmitted: 0, skippedCutoff: 0, skippedIncomplete: 0,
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
  if (cStatus === -1 || cUser === -1 || cFecha === -1 || cStart === -1 || cEnd === -1) {
    throw new Error("[m6-push] mirror is missing a required column (need TASK_STATUS, USER, FECHA, TIMESTAMP_START, TIMESTAMP_END).");
  }

  var rows = [];
  for (var r = 1; r < values.length; r += 1) {
    var line = values[r];
    var status = String(line[cStatus] == null ? "" : line[cStatus]).trim().toLowerCase();
    var mailRaw = String(line[cUser] == null ? "" : line[cUser]).trim();
    var inicio = m6FmtTs_(line[cStart]);
    var fin = m6FmtTs_(line[cEnd]);
    if (!mailRaw || !inicio || !fin) {
      // Blank separator / partially written row from the copy — skip quietly.
      if (mailRaw || inicio || fin) stats.skippedIncomplete += 1;
      continue;
    }
    stats.total += 1;
    if (status !== "done" && status !== "completed") { stats.skippedStatus += 1; continue; }
    var day = inicio.slice(0, 10);
    if (fin.slice(0, 10) !== day) { stats.skippedSameDay += 1; continue; }
    if (m6FmtDay_(line[cFecha]) !== day) { stats.skippedFecha += 1; continue; }
    if (day < M6_DEFAULTS.SYNC_FROM_DATE) { stats.skippedCutoff += 1; continue; }
    var rawResult = cResult === -1 ? "" : String(line[cResult] == null ? "" : line[cResult]).trim();
    var classified = m6Classify_(rawResult);
    if (classified === "omitted") { stats.skippedOmitted += 1; continue; }
    var product = cProduct === -1 ? "" : String(line[cProduct] == null ? "" : line[cProduct]).trim();
    var site = cSite === -1 ? "" : String(line[cSite] == null ? "" : line[cSite]).trim();
    var result = rawResult === "" ? "done" : classified; // same default as the server
    var key = mailRaw.toLowerCase() + "|" + day + "|" + product + "|" + site + "|" + result;
    // Fixed extras order + SHA-256 over the canonical string: the same mirror
    // input always yields the same bytes, so retries are byte-identical and
    // the server dedupes them to 0 inserts. Mail is lowercased in the key
    // (the server resolves members case-insensitively, so a mail-only case
    // change is NOT a new row); product/site keep raw case (a case change
    // there IS a new effective row server-side, so it must re-send).
    var extras = {};
    if (rawResult !== "") extras.FINAL_RESULT = rawResult;
    if (product !== "") extras.GLOBAL_USER_PRODUCT_ID = product;
    if (site !== "") extras.SIT_SITE_ID = site;
    var body = { mail: mailRaw, inicio: inicio, fin: fin, extras: extras };
    var hash = m6Hash_(mailRaw.toLowerCase() + "|" + inicio + "|" + fin + "|" + result + "|" + product + "|" + site);
    rows.push({ n: r + 1, key: key, gateKey: key, hash: hash, body: body });
    stats.kept += 1;
  }
  return { rows: rows, stats: stats };
}

/** Same classification order as classifyResult() on the server — keep in sync. */
function m6Classify_(value) {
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
function m6FmtDay_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return m6Pad_(value.getFullYear()) + "-" + m6Pad_(value.getMonth() + 1) + "-" + m6Pad_(value.getDate());
  }
  var s = String(value).trim();
  var iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return iso[1] + "-" + m6Pad_(iso[2]) + "-" + m6Pad_(iso[3]);
  var eu = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (eu) return eu[3] + "-" + m6Pad_(eu[2]) + "-" + m6Pad_(eu[1]);
  return "";
}

/** Any Sheets/CSV timestamp -> "YYYY-MM-DD HH:MM:SS" (local sheet time, no TZ shift). */
function m6FmtTs_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return m6FmtDay_(value) + " " + m6Pad_(value.getHours()) + ":" + m6Pad_(value.getMinutes()) + ":" + m6Pad_(value.getSeconds());
  }
  var s = String(value).trim();
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})/);
  if (m) {
    return m[1] + "-" + m6Pad_(m[2]) + "-" + m6Pad_(m[3]) + " " + m6Pad_(m[4]) + ":" + m[5] + ":" + m[6];
  }
  return "";
}

function m6Pad_(n) {
  var s = String(n);
  return s.length >= 2 ? s : "0" + s;
}

function m6Hash_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  var hex = "";
  for (var i = 0; i < bytes.length; i += 1) {
    var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (b < 16 ? "0" : "") + b.toString(16);
  }
  return hex;
}

/** Loads key->hash from the hidden state sheet (empty map when it has no rows yet). */
function m6LoadState_(ss, stateSheetName) {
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
function m6SaveState_(ss, stateSheetName, map) {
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

function m6PostBatch_(url, secret, payload) {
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
    console.log("[m6-push] POST failed (network): " + (err && err.message ? err.message : err));
    return { status: 0, ok: false, insertadas: 0 };
  }
  var status = response.getResponseCode();
  var text = "";
  try { text = response.getContentText(); } catch (err) { text = ""; }
  var parsed = null;
  try { parsed = JSON.parse(text); } catch (err) { parsed = null; }
  // Never log the payload secret or full bodies — counts only.
  if (status === 200 && parsed && parsed.ok === true) {
    return { status: status, ok: true, insertadas: Number(parsed.insertadas) || 0 };
  }
  console.log("[m6-push] POST rejected http=" + status + " body=" + String(text).slice(0, 300));
  return { status: status, ok: false, insertadas: 0 };
}
