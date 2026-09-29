/**
 * Catalog ALL-IN-ONE — heavy copy + delta push in ONE file and ONE trigger.
 *
 * WHY THIS FILE EXISTS (read before splitting it again):
 * - Before, the copy (FUENTE -> Hoja 1) and the push ran on separate
 *   triggers. If the push read "Hoja 1" while the copy was rewriting it
 *   (clear + batches), it pushed a partial snapshot: little or nothing new,
 *   and the app "did not update" even when the log said it sent. Manual runs
 *   worked because they ran after the copy was already complete.
 * - Here the order is structural, not by schedule: ONE trigger every 5 min
 *   on `catalogSyncAndPush()` runs the copy and, ONLY if it finished OK,
 *   the push over the just-copied data. If the copy fails, the push does NOT
 *   run (the run stays Failed, visible) — never push over a half-written
 *   mirror.
 * - A script lock stops two ticks from overlapping (a big backlog + a tick
 *   every 5 min): if the previous one is still running, this tick skips with
 *   a log and the next one resumes (the push checkpoints every 25 pages).
 *
 * COPY STEP (from the old owner script, logic kept):
 * - Full clear+copy FUENTE -> Hoja 1 in batches of 1000 with sleep 500.
 * - Date fix: any source cell holding a Date keeps its value (no TZ shift)
 *   and the destination number format is forced to "dd/MM/yyyy HH:mm:ss".
 * - Old script used hardcoded spreadsheet IDs; here they come from Script
 *   Properties (CATALOG_COPY_*), same as the M6 worker.
 *
 * PUSH SHAPE — CONFIRMED 2026-09-28 against the real mirror: STATUS (values
 * "DONE"), USER_ID (mail), TIM_DAY (**serial day number**, e.g. 46293 =
 * 2026-09-28 — decoded in `catFmtDay_`), TIMESTAMP_START/END (Date cells),
 * FECHA/TIM_DAY is optional (falls back to the TIMESTAMP_START day when
 * missing); TIMESTAMP_START/END text in dd/MM/yyyy HH:mm:ss is normalized
 * to YYYY-MM-DD HH:MM:SS before POST (the only shape the server accepts).
 * no FINAL_RESULT column (everything sent counts as `done`), optional
 * PRODUCT_IDENTIFIER (numeric ok) / SIT_SITE_ID. Per-side results
 * (RESULT_MELI/RESULT_COMP, "match"/"Not_found") are intentionally NOT sent:
 * same contract as M6 (only FINAL_RESULT drives classification server-side).
 * If headers rotate, update `catBuildPushRows_` column aliases and extras —
 * paging/state/POST logic stays the same.
 *
 * RULES OF THIS FILE:
 * - `catalogSyncAndPush` is the ONLY function with a trigger. Delete old
 *   triggers on `sincronizarCatalog` and `catalogMirrorPushTick`.
 * - `sincronizarCatalog` and `catalogMirrorPushTick` stay for manual runs /
 *   backfill (same behavior as the trigger path).
 * - Do NOT keep another Catalog copy/push file in the same project with the
 *   same function names (they would collide and double-send).
 * - The ONLY write of the push is the hidden `_push_state_catalog` sheet
 *   (key|hash). The copy never reads it, the CSV never exports it. The state
 *   name is Catalog-specific on purpose: M6/1688/Shipping/Catalog states can
 *   never collide even if bound to spreadsheets sharing tabs.
 * - All function names use catalog/cat_ prefix, all properties use CATALOG_
 *   prefix: no collisions with M6/1688/Shipping workers.
 *
 * WORKER VARIANT (async intake — only difference vs a sync push):
 * - Set CATALOG_PUSH_URL to https://<worker-domain>/ingest/sheets (NOT
 *   /api/ingest/sheets; e.g. the app host is NOT the intake — the worker
 *   lives on its own Dokploy/VPS host).
 * - Success is HTTP 202 {ok:true, id, status:"pending"} (enqueued, durable).
 *   The legacy sync 200 + insertadas is still accepted.
 * - Optional polling: GET https://<worker-domain>/ingest/status?id=<jobId>
 *   with the same x-ingest-secret header.
 * - A 202 acks the page: enqueue is durable and byte-identical resends
 *   dedupe server-side, so state/checkpoint logic is unchanged.
 *
 * PROPERTIES (Project Settings -> Script Properties; the secret ONLY here):
 *   CATALOG_PUSH_URL / CATALOG_PUSH_SECRET (required),
 *   CATALOG_PUSH_PLANILLA (default "Catalog") / CATALOG_MIRROR_SHEET /
 *   CATALOG_STATE_SHEET / CATALOG_BATCH_SIZE / CATALOG_MAX_PAGES_PER_TICK /
 *   CATALOG_DRY_RUN / CATALOG_SPREADSHEET_ID (optional, same as M6),
 *   CATALOG_COPY_ORIGEN_ID / CATALOG_COPY_DESTINO_ID (required: spreadsheet
 *   IDs — never in code),
 *   CATALOG_COPY_ORIGEN_HOJA (default "FUENTE"),
 *   CATALOG_COPY_DESTINO_HOJA (default "Hoja 1").
 *
 * TIME BUDGET (6 min limit per trigger run):
 * copy ~40-60s + push (with cap/checkpoints). If a huge backlog nears the
 * limit, set CATALOG_MAX_PAGES_PER_TICK=200 and the rest converges on later
 * ticks. WORK HOURS: the copy always runs; the push keeps its gate (Mon-Fri
 * 09:00-18:00, Sat-Sun 09:00-13:00 ART).
 */

var CATALOG_DEFAULTS = {
  PLANILLA: "Catalog",
  MIRROR_SHEET: "Hoja 1",
  STATE_SHEET: "_push_state_catalog",
  BATCH_SIZE: 1000,
  MAX_BATCH_SIZE: 2000,
  CHECKPOINT_PAGES: 25, // state save cadence (acked pages); + final save at end
  MAX_PAGES_PER_TICK: 0, // 0 = unlimited; override via CATALOG_MAX_PAGES_PER_TICK
  SYNC_FROM_DATE: "2026-08-13", // same sealed-history cutoff as the server
  DATE_MASK: "dd/MM/yyyy HH:mm:ss", // display mask forced on Date cells (no value shift)
  COPY_BATCH: 1000, // old owner script batch size (M6 uses 5000; Catalog keeps 1000)
};

/**
 * ONLY entry point with a trigger (every 5 min). Copy first; the push ONLY
 * runs if the copy finished OK, reading EXACTLY what was just copied.
 */
function catalogSyncAndPush() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) {
    console.log("[catalog] previous tick still running — skip (next tick resumes).");
    return { ok: true, skipped: "locked" };
  }
  try {
    var copyCfg = catCopyConfig_();
    var copia = catCopiarCatalogo_(copyCfg);
    console.log("[catalog-copy] OK: " + copia.filas + " rows x " + copia.columnas + " cols in " + (Math.round(copia.ms / 100) / 10) + "s.");
    if (copia.vacio) {
      // Empty origin = suspicious (deleted tab or failed read): do not
      // push over an unverified mirror.
      console.log("[catalog] empty origin — push skipped.");
      return { ok: true, copia: copia, push: { sent: 0, insertadas: 0, pages: 0, skipped: "origen-vacio" } };
    }
    // The push reads EXACTLY what the copy just wrote (same
    // spreadsheet + same sheet): a half-copied read is impossible.
    var push = catalogMirrorPushTick({ spreadsheetId: copyCfg.idDestino, mirrorSheet: copyCfg.nombreHojaDestino });
    console.log("[catalog] tick done OK: copy " + copia.filas + " rows + push sent=" + push.sent + " insertadas=" + push.insertadas + ".");
    return { ok: true, copia: copia, push: push };
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

/** Manual/backfill compat: the copy alone, as before (no own trigger). */
function sincronizarCatalog() {
  return catCopiarCatalogo_(catCopyConfig_());
}

/** Copy config from Script Properties (IDs never go in code). */
function catCopyConfig_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  function req(name) {
    var v = String(props[name] == null ? "" : props[name]).trim();
    if (!v) throw new Error("[catalog-copy] missing Script Property " + name + " (see apps-script/README.md).");
    return v;
  }
  function opt(name, dflt) {
    var v = String(props[name] == null ? "" : props[name]).trim();
    return v || dflt;
  }
  return {
    idOrigen: req("CATALOG_COPY_ORIGEN_ID"),
    idDestino: req("CATALOG_COPY_DESTINO_ID"),
    nombreHojaOrigen: opt("CATALOG_COPY_ORIGEN_HOJA", "FUENTE"),
    nombreHojaDestino: opt("CATALOG_COPY_DESTINO_HOJA", "Hoja 1"),
    lote: CATALOG_DEFAULTS.COPY_BATCH,
  };
}

/**
 * Heavy copy full clear+copy (old owner logic: batches of 1000, sleep 500,
 * date display fix to dd/MM/yyyy HH:mm:ss with no value shift) + clear
 * errors and report. Returns { filas, columnas, ms, vacio }. THROWS on
 * failure — the orchestrator does NOT run the push in that case.
 */
function catCopiarCatalogo_(cfg) {
  var t0 = Date.now();
  var libroOrigen;
  try {
    libroOrigen = SpreadsheetApp.openById(cfg.idOrigen);
  } catch (err) {
    throw new Error("[catalog-copy] cannot open origin spreadsheet (" + (err && err.message ? err.message : err) + ").");
  }
  var libroDestino;
  try {
    libroDestino = SpreadsheetApp.openById(cfg.idDestino);
  } catch (err) {
    throw new Error("[catalog-copy] cannot open destination spreadsheet (" + (err && err.message ? err.message : err) + ").");
  }
  var origen = libroOrigen.getSheetByName(cfg.nombreHojaOrigen);
  if (!origen) throw new Error('[catalog-copy] origin sheet not found "' + cfg.nombreHojaOrigen + '". If the tab name rotated, update CATALOG_COPY_ORIGEN_HOJA.');
  var destino = libroDestino.getSheetByName(cfg.nombreHojaDestino);
  if (!destino) throw new Error('[catalog-copy] destination sheet not found "' + cfg.nombreHojaDestino + '". Check CATALOG_COPY_DESTINO_HOJA.');

  var ultimaFila = origen.getLastRow();
  var ultimaCol = origen.getLastColumn();

  if (ultimaFila === 0 || ultimaCol === 0) {
    console.log("[catalog-copy] empty origin (0 rows/cols) — destination untouched.");
    return { filas: 0, columnas: 0, ms: Date.now() - t0, vacio: true };
  }

  // Clear old data and formats in the destination.
  destino.clearContents();
  destino.clearFormats();

  var filasFaltantes = ultimaFila - destino.getMaxRows();
  if (filasFaltantes > 0) destino.insertRowsAfter(destino.getMaxRows(), filasFaltantes);

  var colFaltantes = ultimaCol - destino.getMaxColumns();
  if (colFaltantes > 0) destino.insertColumnsAfter(destino.getMaxColumns(), colFaltantes);

  var lote = cfg.lote;

  for (var inicio = 1; inicio <= ultimaFila; inicio += lote) {
    var cantidadFilas = Math.min(lote, ultimaFila - inicio + 1);

    var rangoOrigen = origen.getRange(inicio, 1, cantidadFilas, ultimaCol);

    // Raw data and number/date formats.
    var datos = rangoOrigen.getValues();
    var formatos = rangoOrigen.getNumberFormats();

    // Date display fix (old script behavior): Date cells keep their value
    // (no TZ shift) and only the display mask is forced to dd/MM/yyyy
    // HH:mm:ss so Sheets shows them the same way as the origin.
    for (var i = 0; i < datos.length; i += 1) {
      for (var j = 0; j < datos[i].length; j += 1) {
        if (Object.prototype.toString.call(datos[i][j]) === "[object Date]") {
          if (!isNaN(datos[i][j].getTime())) formatos[i][j] = CATALOG_DEFAULTS.DATE_MASK;
        }
      }
    }

    var rangoDestino = destino.getRange(inicio, 1, cantidadFilas, ultimaCol);

    // Paste data and apply the exact format mask.
    rangoDestino.setValues(datos);
    rangoDestino.setNumberFormats(formatos);

    Utilities.sleep(500);
  }
  return { filas: ultimaFila, columnas: ultimaCol, ms: Date.now() - t0, vacio: false };
}

/**
 * Delta push of the mirror to Tracker-Interno (M6 logic, Catalog names).
 *
 * Normally called by `catalogSyncAndPush` with { spreadsheetId, mirrorSheet }
 * to read EXACTLY what was just copied. Without args it behaves standalone
 * (config/active + own trigger/manual) for backfill.
 *
 * (Same contract as M6: reads "Hoja 1", keeps done/completed +
 *  FECHA == start day + same-day pair, stable key + SHA-256 vs hidden
 *  `_push_state_catalog` — ONLY write — and POSTs ONLY changes in pages of
 *  consecutive rows. Positional slots: sort_order == mirror row number, see
 *  "WHY mirror-row slots" below.)
 *
 * SHAPE PENDING: column aliases mirror M6 (TASK_STATUS, USER, FECHA,
 * TIMESTAMP_START/END, FINAL_RESULT). Adjust here once the real Catalog
 * headers are confirmed.
 */
function catalogMirrorPushTick(optOverride) {
  var cfg = catLoadConfig_();
  // Orchestrator override (same just-copied data); without override the
  // standalone config applies as always.
  if (optOverride && optOverride.spreadsheetId) cfg.spreadsheetId = String(optOverride.spreadsheetId);
  if (optOverride && optOverride.mirrorSheet) cfg.mirrorSheet = String(optOverride.mirrorSheet);
  // Work-hours gate: outside work hours the tick does nothing (no POST, no
  // spreadsheet or state access). DRY_RUN bypasses it (manual testing).
  if (!cfg.dryRun && !catIsWorkTime_()) {
    console.log("[catalog-push] outside work hours (America/Argentina/Buenos_Aires) -- no POST this tick.");
    return { sent: 0, insertadas: 0, pages: 0, skipped: "off-hours" };
  }
  var ss = cfg.spreadsheetId
    ? SpreadsheetApp.openById(cfg.spreadsheetId)
    : SpreadsheetApp.getActiveSpreadsheet();
  var mirror = ss.getSheetByName(cfg.mirrorSheet);
  if (!mirror) {
    throw new Error('[catalog-push] mirror sheet not found: "' + cfg.mirrorSheet + '"');
  }
  var values = mirror.getDataRange().getValues();
  var built = catBuildPushRows_(values);
  console.log(
    "[catalog-push] mirror rows=" + built.stats.total +
      " kept=" + built.stats.kept +
      " skipped(status)=" + built.stats.skippedStatus +
      " skipped(fecha)=" + built.stats.skippedFecha +
      " skipped(sameday)=" + built.stats.skippedSameDay +
      " skipped(omitted)=" + built.stats.skippedOmitted +
      " skipped(cutoff)=" + built.stats.skippedCutoff +
      " skipped(incomplete)=" + built.stats.skippedIncomplete,
  );

  var state = catLoadState_(ss, cfg.stateSheet);
  var changed = [];
  for (var i = 0; i < built.rows.length; i += 1) {
    var row = built.rows[i];
    if (state.map[row.key] !== row.hash) changed.push(row);
  }
  console.log("[catalog-push] changed=" + changed.length + " (state keys=" + state.count + ")");

  if (changed.length === 0) {
    console.log("[catalog-push] nothing to send — no POST, state sheet untouched.");
    return { sent: 0, insertadas: 0, pages: 0 };
  }
  var pagesAll = catGroupPages_(changed, cfg.batchSize);
  var pages = pagesAll;
  var capped = cfg.maxPagesPerTick > 0 && pagesAll.length > cfg.maxPagesPerTick;
  if (capped) pages = pagesAll.slice(0, cfg.maxPagesPerTick);
  if (cfg.dryRun) {
    console.log("[catalog-push] DRY RUN — no POST, state sheet untouched. Pages=" + pages.length + (capped ? " (total " + pagesAll.length + ", capped by CATALOG_MAX_PAGES_PER_TICK=" + cfg.maxPagesPerTick + ")" : "") + " first key: " + changed[0].key);
    return { sent: changed.length, insertadas: 0, pages: pages.length, dryRun: true };
  }

  var totalInsertadas = 0;
  var failedPages = 0;
  var acked = 0;
  var ackedPages = 0;
  for (var p = 0; p < pages.length; p += 1) {
    var page = pages[p];
    var res = catPostBatch_(cfg.url, cfg.secret, {
      planilla: cfg.planilla,
      desdeFila: page.desdeFila,
      hastaFila: page.hastaFila,
      filas: page.filas,
    });
    console.log(
      "[catalog-push] page " + (p + 1) + "/" + pages.length +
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
      if (ackedPages % CATALOG_DEFAULTS.CHECKPOINT_PAGES === 0) {
        catSaveState_(ss, cfg.stateSheet, state.map);
        console.log("[catalog-push] checkpoint saved (" + acked + " keys, " + ackedPages + "/" + pages.length + " pages).");
      }
    } else {
      failedPages += 1;
    }
  }

  if (acked > 0 && ackedPages % CATALOG_DEFAULTS.CHECKPOINT_PAGES !== 0) {
    catSaveState_(ss, cfg.stateSheet, state.map);
    console.log("[catalog-push] state sheet updated (" + acked + " keys).");
  }
  if (capped) {
    console.log("[catalog-push] tick capped at " + pages.length + "/" + pagesAll.length + " pages (CATALOG_MAX_PAGES_PER_TICK=" + cfg.maxPagesPerTick + ") — remainder retries next tick.");
  }
  if (failedPages > 0) {
    throw new Error("[catalog-push] " + failedPages + "/" + pages.length + " pages failed — state kept for retry next tick.");
  }
  console.log("[catalog-push] done: sent=" + changed.length + " pages=" + pages.length + (capped ? " (total " + pagesAll.length + ")" : "") + " insertadas=" + totalInsertadas);
  return { sent: changed.length, insertadas: totalInsertadas, pages: pages.length };
}

/** Reads config from Script Properties. URL + secret are NEVER logged. */
function catLoadConfig_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  var url = (props.CATALOG_PUSH_URL || "").trim();
  var secret = (props.CATALOG_PUSH_SECRET || "").trim();
  if (!url) throw new Error("[catalog-push] missing Script Property CATALOG_PUSH_URL (see apps-script/README.md).");
  if (!secret) throw new Error("[catalog-push] missing Script Property CATALOG_PUSH_SECRET (see apps-script/README.md).");
  var batchRaw = parseInt(props.CATALOG_BATCH_SIZE || "", 10);
  var maxPagesRaw = parseInt(props.CATALOG_MAX_PAGES_PER_TICK || "", 10);
  return {
    url: url,
    secret: secret,
    planilla: (props.CATALOG_PUSH_PLANILLA || CATALOG_DEFAULTS.PLANILLA).trim() || CATALOG_DEFAULTS.PLANILLA,
    mirrorSheet: (props.CATALOG_MIRROR_SHEET || CATALOG_DEFAULTS.MIRROR_SHEET).trim() || CATALOG_DEFAULTS.MIRROR_SHEET,
    stateSheet: (props.CATALOG_STATE_SHEET || CATALOG_DEFAULTS.STATE_SHEET).trim() || CATALOG_DEFAULTS.STATE_SHEET,
    spreadsheetId: (props.CATALOG_SPREADSHEET_ID || "").trim(),
    batchSize: isNaN(batchRaw) || batchRaw < 1 ? CATALOG_DEFAULTS.BATCH_SIZE : Math.min(batchRaw, CATALOG_DEFAULTS.MAX_BATCH_SIZE),
    maxPagesPerTick: isNaN(maxPagesRaw) || maxPagesRaw < 0 ? CATALOG_DEFAULTS.MAX_PAGES_PER_TICK : maxPagesRaw,
    dryRun: String(props.CATALOG_DRY_RUN || "").trim().toLowerCase() === "true",
  };
}

/**
 * Work-hours gate (mirrors the server isWorkTime in lib/domain/date.ts):
 * America/Argentina/Buenos_Aires wall-clock -- Mon-Fri 09:00-18:00,
 * Sat-Sun 09:00-13:00. Uses explicit-TZ Utilities.formatDate ("u" = ISO
 * weekday 1 = Monday .. 7 = Sunday, "H" = 0-23 hour), so it does not depend
 * on the script project's own timezone setting.
 */
function catIsWorkTime_() {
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
 * sort_order = mirror row number (positional stability — see WHY below).
 * Only changed rows are ever sent: runs are consecutive BY CONSTRUCTION
 * (no filler rows), so filas.length always matches the range.
 * Intra-page origin dupes (same mail|day|product|site|result twice, i.e. the
 * origin exported the same physical row twice) keep the FIRST only — the same
 * "solo se trabaja con un solo id" gate the server applies per request.
 */
function catGroupPages_(changed, batchSize) {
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

  var cap = Math.min(Math.max(batchSize, 1), CATALOG_DEFAULTS.MAX_BATCH_SIZE);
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
          pages.push(catPageOf_(sub));
          sub = [];
        }
        sub.push(kept[s]);
      }
      if (sub.length > 0) pages.push(catPageOf_(sub));
    }
  }
  return pages;
}

/** One POST page from a consecutive run: filas.length == range length. */
function catPageOf_(run) {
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
 *
 * SHAPE PENDING: M6 aliases assumed (see file header). Confirm against the
 * real Catalog mirror before the first production tick.
 */
function catBuildPushRows_(values) {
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
  if (cStatus === -1 || cUser === -1 || cStart === -1 || cEnd === -1) {
    throw new Error("[catalog-push] mirror is missing a required column (need TASK_STATUS/STATUS, USER/USER_ID, TIMESTAMP_START, TIMESTAMP_END; FECHA/TIM_DAY is optional).");
  }

  var rows = [];
  for (var r = 1; r < values.length; r += 1) {
    var line = values[r];
    var status = String(line[cStatus] == null ? "" : line[cStatus]).trim().toLowerCase();
    var mailRaw = String(line[cUser] == null ? "" : line[cUser]).trim();
    var inicio = catFmtTs_(line[cStart]);
    var fin = catFmtTs_(line[cEnd]);
    if (!mailRaw || !inicio || !fin) {
      // Blank separator / partially written row from the copy — skip quietly.
      if (mailRaw || inicio || fin) stats.skippedIncomplete += 1;
      continue;
    }
    stats.total += 1;
    if (status !== "done" && status !== "completed") { stats.skippedStatus += 1; continue; }
    var day = inicio.slice(0, 10);
    if (fin.slice(0, 10) !== day) { stats.skippedSameDay += 1; continue; }
    // FECHA/TIM_DAY is optional: when missing, fall back to the day derived
    // from TIMESTAMP_START. When present, keep the cross-check as before.
    if (cFecha !== -1 && catFmtDay_(line[cFecha]) !== day) { stats.skippedFecha += 1; continue; }
    if (day < CATALOG_DEFAULTS.SYNC_FROM_DATE) { stats.skippedCutoff += 1; continue; }
    var rawResult = cResult === -1 ? "" : String(line[cResult] == null ? "" : line[cResult]).trim();
    var classified = catClassify_(rawResult);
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
    var hash = catHash_(mailRaw.toLowerCase() + "|" + inicio + "|" + fin + "|" + result + "|" + product + "|" + site);
    rows.push({ n: r + 1, key: key, gateKey: key, hash: hash, body: body });
    stats.kept += 1;
  }
  return { rows: rows, stats: stats };
}

/** Same classification order as classifyResult() on the server — keep in sync. */
function catClassify_(value) {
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
function catFmtDay_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return catPad_(value.getFullYear()) + "-" + catPad_(value.getMonth() + 1) + "-" + catPad_(value.getDate());
  }
  // Sheets serial day number (e.g. TIM_DAY comes as 46293 = 2026-09-28):
  // days since 1899-12-30. Real timestamps have a time part; a bare day
  // serial is an integer, but floor() also tolerates datetime serials.
  if (typeof value === "number" && isFinite(value)) {
    var serialMs = Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000;
    var serialDate = new Date(serialMs);
    return catPad_(serialDate.getUTCFullYear()) + "-" + catPad_(serialDate.getUTCMonth() + 1) + "-" + catPad_(serialDate.getUTCDate());
  }
  var s = String(value).trim();
  // Numeric strings in serial range (a 4-digit year like "2026" never falls
  // in here): same serial decoding as above.
  if (/^\d+(\.\d+)?$/.test(s)) {
    var num = Number(s);
    if (num >= 30000 && num <= 80000) {
      var strMs = Date.UTC(1899, 11, 30) + Math.floor(num) * 86400000;
      var strDate = new Date(strMs);
      return catPad_(strDate.getUTCFullYear()) + "-" + catPad_(strDate.getUTCMonth() + 1) + "-" + catPad_(strDate.getUTCDate());
    }
    return "";
  }
  var iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return iso[1] + "-" + catPad_(iso[2]) + "-" + catPad_(iso[3]);
  var eu = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (eu) return eu[3] + "-" + catPad_(eu[2]) + "-" + catPad_(eu[1]);
  return "";
}

/** Any Sheets/CSV timestamp -> "YYYY-MM-DD HH:MM:SS" (local sheet time, no TZ shift). */
function catFmtTs_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return catFmtDay_(value) + " " + catPad_(value.getHours()) + ":" + catPad_(value.getMinutes()) + ":" + catPad_(value.getSeconds());
  }
  var s = String(value).trim();
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})/);
  if (m) {
    return m[1] + "-" + catPad_(m[2]) + "-" + catPad_(m[3]) + " " + catPad_(m[4]) + ":" + m[5] + ":" + m[6];
  }
  // dd/MM/yyyy HH:mm:ss input (mirror format) -> normalize to YYYY-MM-DD HH:MM:SS.
  var eu = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (eu) {
    var sec = eu[6] == null ? "00" : eu[6];
    return eu[3] + "-" + catPad_(eu[2]) + "-" + catPad_(eu[1]) + " " + catPad_(eu[4]) + ":" + eu[5] + ":" + sec;
  }
  return "";
}

function catPad_(n) {
  var s = String(n);
  return s.length >= 2 ? s : "0" + s;
}

function catHash_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  var hex = "";
  for (var i = 0; i < bytes.length; i += 1) {
    var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (b < 16 ? "0" : "") + b.toString(16);
  }
  return hex;
}

/** Loads key->hash from the hidden state sheet (empty map when it has no rows yet). */
function catLoadState_(ss, stateSheetName) {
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
 * write. This is the ONLY write this script ever does besides the mirror copy
 * itself (which only this file's copy step performs).
 */
function catSaveState_(ss, stateSheetName, map) {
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

function catPostBatch_(url, secret, payload) {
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
    console.log("[catalog-push] POST failed (network): " + (err && err.message ? err.message : err));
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
  // Worker async intake: 202 {ok:true, id, status:"pending"} means enqueued
  // (durable). Ack the page with 0 insertadas; a byte-identical resend
  // dedupes server-side. Optional polling: GET /ingest/status?id=<jobId>.
  if (status === 202 && parsed && parsed.ok === true && parsed.id) {
    console.log("[catalog-push] enqueued job " + String(parsed.id).slice(0, 8) + " (pending).");
    return { status: status, ok: true, insertadas: 0, jobId: parsed.id };
  }
  console.log("[catalog-push] POST rejected http=" + status + " body=" + String(text).slice(0, 300));
  return { status: status, ok: false, insertadas: 0 };
}

/**
 * WHY mirror-row slots (read before "simplifying" the paging):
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
 */
