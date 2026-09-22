/**
 * Shipping TODO-EN-UNO — copia espejo + push delta en UN solo archivo y UN solo trigger.
 *
 * POR QUÉ UN SOLO ARCHIVO/TRIGGER (leer antes de separarlo):
 * - La copia full clear+copy reescribe "Hoja 1" por lotes. Con triggers
 *   separados, el push podía leer a medio copiar y empujar una foto parcial
 *   (poco o nada nuevo) mientras la app "no se actualizaba". Acá el orden es
 *   estructural: UN trigger cada 5 min sobre `shippingSyncAndPush()` corre la
 *   copia y, SOLO si terminó OK, el push sobre lo recién copiado. Si la copia
 *   falla, el push NO corre (la ejecución queda en Failed, visible).
 * - Un lock de script evita que dos ticks se solapen; si el anterior sigue
 *   corriendo, este tick se saltea con un log y el próximo retoma (el push
 *   checkpointa cada 25 páginas).
 *
 * QUÉ EMPUJA (difiere de M6/1688 a propósito):
 * - La hoja NO tiene columna de resultados: cada fila con IS_COMPLETED
 *   verdadero cuenta como trabajada (`done` en el server). No hay found/soft/
 *   hard: no existe `shipClassify_` ni `result` en la clave.
 * - Gate: IS_COMPLETED verdadero (tolera booleano TRUE/FALSE de Sheets,
 *   1/0 y texto done/completed/yes/si... — mismo conjunto que el server).
 *   Todo lo demás se saltea en silencio (cuenta como skipped(status)).
 * - Fecha = columna Fecha (D/M/YYYY, ISO o Date); START_TIME/FINISH_TIME son
 *   HORAS solas que se anclan a ese día. Par same-day estructural.
 * - TIME_PER_TASK se IGNORA (no viaja, no entra al hash): el server calcula
 *   `elapsed` del par inicio→fin como en todo el sistema; mandarlo solo
 *   inflaría `detail_json`.
 * - TASK_ID se IGNORA: la identidad es contenido (mail|día|inicio|fin) y la
 *   procedencia la da el slot posicional (nº de fila del mirror), igual que
 *   M6. Un TASK_ID regenerado no debe provocar un reenvío total.
 * - Clave estable: LOWER(mail)|día|inicio|fin + SHA-256 del contenido
 *   canónico. Dos tareas idénticas al segundo del mismo usuario colisionarían
 *   (se conserva la primera): en la práctica no ocurre; documentado acá para
 *   que conste la decisión.
 *
 * REGLAS DE ESTE ARCHIVO:
 * - `shippingSyncAndPush` es la ÚNICA función con trigger.
 * - `sincronizarShipping` y `shippingMirrorPushTick` quedan para corridas
 *   manuales / backfill (mismo comportamiento).
 * - La ÚNICA escritura propia es la hoja oculta `_push_state_shipping`
 *   (key|hash); la copia solo toca el mirror.
 *
 * WORKER VARIANT (async intake — only difference vs shipping-sync-and-push.gs):
 * - Set SHIPPING_PUSH_URL to https://<worker-domain>/ingest/sheets (NOT
 *   /api/ingest/sheets; e.g. the app host tracker-gk.vercel.app is NOT the
 *   intake — the worker lives on its own Dokploy/VPS host).
 * - Success is HTTP 202 {ok:true, id, status:"pending"} (enqueued, durable).
 *   The legacy sync 200 + insertadas is still accepted.
 * - Optional polling: GET https://<worker-domain>/ingest/status?id=<jobId>
 *   with the same x-ingest-secret header.
 * - A 202 acks the page: enqueue is durable and byte-identical resends
 *   dedupe server-side, so state/checkpoint logic is unchanged.
 *
 * PROPIEDADES (Project Settings → Script Properties; el secreto SOLO acá):
 *   SHIPPING_PUSH_URL / SHIPPING_PUSH_SECRET (requeridas),
 *   SHIPPING_PUSH_PLANILLA (default "Shipping"), SHIPPING_MIRROR_SHEET,
 *   SHIPPING_STATE_SHEET, SHIPPING_BATCH_SIZE, SHIPPING_MAX_PAGES_PER_TICK,
 *   SHIPPING_DRY_RUN, SHIPPING_SPREADSHEET_ID (opcionales, igual que M6),
 *   SHIPPING_COPY_ORIGEN_ID / SHIPPING_COPY_DESTINO_ID (requeridas: IDs de
 *   los spreadsheets — no van en código),
 *   SHIPPING_COPY_ORIGEN_HOJA (default "Shipping"),
 *   SHIPPING_COPY_DESTINO_HOJA (default "Hoja 1").
 *
 * PRESUPUESTO DE TIEMPO (límite 6 min por ejecución con trigger):
 * copia ~30-60s + push (con tope/checkpoints). Para el primer backfill usar
 * SHIPPING_MAX_PAGES_PER_TICK=200 y quitar el tope al converger. WORK HOURS:
 * la copia corre siempre; el push mantiene el gate lun-vie 09:00-18:00,
 * sáb-dom 09:00-13:00 ART (igual que el server isWorkTime).
 */

var SHIP_DEFAULTS = {
  PLANILLA: "Shipping",
  MIRROR_SHEET: "Hoja 1",
  STATE_SHEET: "_push_state_shipping",
  BATCH_SIZE: 1000,
  MAX_BATCH_SIZE: 2000,
  CHECKPOINT_PAGES: 25, // state save cadence (acked pages); + final save at end
  MAX_PAGES_PER_TICK: 0, // 0 = unlimited; override via SHIPPING_MAX_PAGES_PER_TICK
  SYNC_FROM_DATE: "2026-08-13", // same sealed-history cutoff as the server
};

/**
 * ÚNICO entry point con trigger (cada 5 min). Copia primero; el push SOLO
 * corre si la copia terminó OK, leyendo EXACTAMENTE lo recién copiado.
 */
function shippingSyncAndPush() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) {
    console.log("[shipping] tick anterior en curso — skip (el próximo tick retoma).");
    return { ok: true, skipped: "locked" };
  }
  try {
    var copyCfg = shipCopyConfig_();
    var copia = shipCopiarEspejo_(copyCfg);
    console.log("[shipping-copy] OK: " + copia.filas + " filas x " + copia.columnas + " columnas en " + (Math.round(copia.ms / 100) / 10) + "s.");
    if (copia.vacio) {
      // Origen vacío = sospechoso (tab borrado o lectura fallida): no se
      // empuja sobre un mirror sin verificar.
      console.log("[shipping] origen vacío — push omitido.");
      return { ok: true, copia: copia, push: { sent: 0, insertadas: 0, pages: 0, skipped: "origen-vacio" } };
    }
    // El push lee EXACTAMENTE lo que la copia acaba de escribir (mismo
    // spreadsheet + misma hoja): imposible leer a medio copiar.
    var push = shippingMirrorPushTick({ spreadsheetId: copyCfg.idDestino, mirrorSheet: copyCfg.nombreHojaDestino });
    console.log("[shipping] tick completo OK: copia " + copia.filas + " filas + push sent=" + push.sent + " insertadas=" + push.insertadas + ".");
    return { ok: true, copia: copia, push: push };
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

/** Compat manual/backfill: la copia sola, como antes (sin trigger propio). */
function sincronizarShipping() {
  return shipCopiarEspejo_(shipCopyConfig_());
}

/** Config de la copia desde Script Properties (los IDs no van en código). */
function shipCopyConfig_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  function req(name) {
    var v = String(props[name] == null ? "" : props[name]).trim();
    if (!v) throw new Error("[shipping-copy] falta la Script Property " + name + " (ver apps-script/README.md).");
    return v;
  }
  function opt(name, dflt) {
    var v = String(props[name] == null ? "" : props[name]).trim();
    return v || dflt;
  }
  return {
    idOrigen: req("SHIPPING_COPY_ORIGEN_ID"),
    idDestino: req("SHIPPING_COPY_DESTINO_ID"),
    nombreHojaOrigen: opt("SHIPPING_COPY_ORIGEN_HOJA", "Shipping"),
    nombreHojaDestino: opt("SHIPPING_COPY_DESTINO_HOJA", "Hoja 1"),
    lote: 5000,
  };
}

/**
 * Copia espejo full clear+copy (misma lógica probada de M6 + errores claros y
 * reporte). Devuelve { filas, columnas, ms, vacio }. LANZA si algo falla —
 * el orquestador NO corre el push en ese caso.
 */
function shipCopiarEspejo_(cfg) {
  var t0 = Date.now();
  var libroOrigen;
  try {
    libroOrigen = SpreadsheetApp.openById(cfg.idOrigen);
  } catch (err) {
    throw new Error("[shipping-copy] no se pudo abrir el spreadsheet origen (" + (err && err.message ? err.message : err) + ").");
  }
  var libroDestino;
  try {
    libroDestino = SpreadsheetApp.openById(cfg.idDestino);
  } catch (err) {
    throw new Error("[shipping-copy] no se pudo abrir el spreadsheet destino (" + (err && err.message ? err.message : err) + ").");
  }
  var origen = libroOrigen.getSheetByName(cfg.nombreHojaOrigen);
  if (!origen) throw new Error('[shipping-copy] no existe la hoja origen "' + cfg.nombreHojaOrigen + '". Si rotó el nombre del tab, actualizá SHIPPING_COPY_ORIGEN_HOJA.');
  var destino = libroDestino.getSheetByName(cfg.nombreHojaDestino);
  if (!destino) throw new Error('[shipping-copy] no existe la hoja destino "' + cfg.nombreHojaDestino + '". Revisá SHIPPING_COPY_DESTINO_HOJA.');

  var ultimaFila = origen.getLastRow();
  var ultimaCol = origen.getLastColumn();

  if (ultimaFila === 0 || ultimaCol === 0) {
    console.log("[shipping-copy] origen vacío (0 filas/columnas) — no se tocó el destino.");
    return { filas: 0, columnas: 0, ms: Date.now() - t0, vacio: true };
  }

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
    var datos = rangoOrigen.getValues();
    var formatos = rangoOrigen.getNumberFormats();

    var rangoDestino = destino.getRange(inicio, 1, cantidadFilas, ultimaCol);
    rangoDestino.setValues(datos);
    rangoDestino.setNumberFormats(formatos);

    Utilities.sleep(500);
  }
  return { filas: ultimaFila, columnas: ultimaCol, ms: Date.now() - t0, vacio: false };
}

/**
 * Push delta del mirror a Tracker-Interno (gate IS_COMPLETED + combinación
 * Fecha+hora; sin columna de resultados: todo lo que viaja es `done`).
 *
 * Normalmente lo invoca `shippingSyncAndPush` con { spreadsheetId,
 * mirrorSheet } para leer EXACTAMENTE lo recién copiado. Sin argumentos se
 * comporta standalone (config/active + trigger/manual propio) para backfill.
 */
function shippingMirrorPushTick(optOverride) {
  var cfg = shipLoadConfig_();
  // Override del orquestador (misma data recién copiada); sin override vale
  // la config standalone de siempre.
  if (optOverride && optOverride.spreadsheetId) cfg.spreadsheetId = String(optOverride.spreadsheetId);
  if (optOverride && optOverride.mirrorSheet) cfg.mirrorSheet = String(optOverride.mirrorSheet);
  // Work-hours gate: outside work hours the tick does nothing (no POST, no
  // spreadsheet or state access). DRY_RUN bypasses it (manual testing).
  if (!cfg.dryRun && !shipIsWorkTime_()) {
    console.log("[shipping-push] outside work hours (America/Argentina/Buenos_Aires) -- no POST this tick.");
    return { sent: 0, insertadas: 0, pages: 0, skipped: "off-hours" };
  }
  var ss = cfg.spreadsheetId
    ? SpreadsheetApp.openById(cfg.spreadsheetId)
    : SpreadsheetApp.getActiveSpreadsheet();
  var mirror = ss.getSheetByName(cfg.mirrorSheet);
  if (!mirror) {
    throw new Error('[shipping-push] mirror sheet not found: "' + cfg.mirrorSheet + '"');
  }
  var values = mirror.getDataRange().getValues();
  var built = shipBuildPushRows_(values);
  console.log(
    "[shipping-push] mirror rows=" + built.stats.total +
      " kept=" + built.stats.kept +
      " skipped(status)=" + built.stats.skippedStatus +
      " skipped(fecha)=" + built.stats.skippedFecha +
      " skipped(sameday)=" + built.stats.skippedSameDay +
      " skipped(omitted)=" + built.stats.skippedOmitted +
      " skipped(cutoff)=" + built.stats.skippedCutoff +
      " skipped(incomplete)=" + built.stats.skippedIncomplete,
  );

  var state = shipLoadState_(ss, cfg.stateSheet);
  var changed = [];
  for (var i = 0; i < built.rows.length; i += 1) {
    var row = built.rows[i];
    if (state.map[row.key] !== row.hash) changed.push(row);
  }
  console.log("[shipping-push] changed=" + changed.length + " (state keys=" + state.count + ")");

  if (changed.length === 0) {
    console.log("[shipping-push] nothing to send — no POST, state sheet untouched.");
    return { sent: 0, insertadas: 0, pages: 0 };
  }
  var pagesAll = shipGroupPages_(changed, cfg.batchSize);
  var pages = pagesAll;
  var capped = cfg.maxPagesPerTick > 0 && pagesAll.length > cfg.maxPagesPerTick;
  if (capped) pages = pagesAll.slice(0, cfg.maxPagesPerTick);
  if (cfg.dryRun) {
    console.log("[shipping-push] DRY RUN — no POST, state sheet untouched. Pages=" + pages.length + (capped ? " (total " + pagesAll.length + ", capped by SHIPPING_MAX_PAGES_PER_TICK=" + cfg.maxPagesPerTick + ")" : "") + " first key: " + changed[0].key);
    return { sent: changed.length, insertadas: 0, pages: pages.length, dryRun: true };
  }

  var totalInsertadas = 0;
  var failedPages = 0;
  var acked = 0;
  var ackedPages = 0;
  for (var p = 0; p < pages.length; p += 1) {
    var page = pages[p];
    var res = shipPostBatch_(cfg.url, cfg.secret, {
      planilla: cfg.planilla,
      desdeFila: page.desdeFila,
      hastaFila: page.hastaFila,
      filas: page.filas,
    });
    console.log(
      "[shipping-push] page " + (p + 1) + "/" + pages.length +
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
      if (ackedPages % SHIP_DEFAULTS.CHECKPOINT_PAGES === 0) {
        shipSaveState_(ss, cfg.stateSheet, state.map);
        console.log("[shipping-push] checkpoint saved (" + acked + " keys, " + ackedPages + "/" + pages.length + " pages).");
      }
    } else {
      failedPages += 1;
    }
  }

  if (acked > 0 && ackedPages % SHIP_DEFAULTS.CHECKPOINT_PAGES !== 0) {
    shipSaveState_(ss, cfg.stateSheet, state.map);
    console.log("[shipping-push] state sheet updated (" + acked + " keys).");
  }
  if (capped) {
    console.log("[shipping-push] tick capped at " + pages.length + "/" + pagesAll.length + " pages (SHIPPING_MAX_PAGES_PER_TICK=" + cfg.maxPagesPerTick + ") — remainder retries next tick.");
  }
  if (failedPages > 0) {
    throw new Error("[shipping-push] " + failedPages + "/" + pages.length + " pages failed — state kept for retry next tick.");
  }
  console.log("[shipping-push] done: sent=" + changed.length + " pages=" + pages.length + (capped ? " (total " + pagesAll.length + ")" : "") + " insertadas=" + totalInsertadas);
  return { sent: changed.length, insertadas: totalInsertadas, pages: pages.length };
}

/** Reads config from Script Properties. URL + secret are NEVER logged. */
function shipLoadConfig_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  var url = (props.SHIPPING_PUSH_URL || "").trim();
  var secret = (props.SHIPPING_PUSH_SECRET || "").trim();
  if (!url) throw new Error("[shipping-push] missing Script Property SHIPPING_PUSH_URL (see apps-script/README.md).");
  if (!secret) throw new Error("[shipping-push] missing Script Property SHIPPING_PUSH_SECRET (see apps-script/README.md).");
  var batchRaw = parseInt(props.SHIPPING_BATCH_SIZE || "", 10);
  var maxPagesRaw = parseInt(props.SHIPPING_MAX_PAGES_PER_TICK || "", 10);
  return {
    url: url,
    secret: secret,
    planilla: (props.SHIPPING_PUSH_PLANILLA || SHIP_DEFAULTS.PLANILLA).trim() || SHIP_DEFAULTS.PLANILLA,
    mirrorSheet: (props.SHIPPING_MIRROR_SHEET || SHIP_DEFAULTS.MIRROR_SHEET).trim() || SHIP_DEFAULTS.MIRROR_SHEET,
    stateSheet: (props.SHIPPING_STATE_SHEET || SHIP_DEFAULTS.STATE_SHEET).trim() || SHIP_DEFAULTS.STATE_SHEET,
    spreadsheetId: (props.SHIPPING_SPREADSHEET_ID || "").trim(),
    batchSize: isNaN(batchRaw) || batchRaw < 1 ? SHIP_DEFAULTS.BATCH_SIZE : Math.min(batchRaw, SHIP_DEFAULTS.MAX_BATCH_SIZE),
    maxPagesPerTick: isNaN(maxPagesRaw) || maxPagesRaw < 0 ? SHIP_DEFAULTS.MAX_PAGES_PER_TICK : maxPagesRaw,
    dryRun: String(props.SHIPPING_DRY_RUN || "").trim().toLowerCase() === "true",
  };
}

/**
 * Work-hours gate (mirrors the server isWorkTime in lib/domain/date.ts):
 * America/Argentina/Buenos_Aires wall-clock -- Mon-Fri 09:00-18:00,
 * Sat-Sun 09:00-13:00. Uses explicit-TZ Utilities.formatDate ("u" = ISO
 * weekday 1 = Monday .. 7 = Sunday, "H" = 0-23 hour), so it does not depend
 * on the script project's own timezone setting.
 */
function shipIsWorkTime_() {
  var tz = "America/Argentina/Buenos_Aires";
  var now = new Date();
  var dow = Number(Utilities.formatDate(now, tz, "u"));
  var hour = Number(Utilities.formatDate(now, tz, "H"));
  if (dow <= 5) return hour >= 9 && hour < 18;
  return hour >= 9 && hour < 13;
}

/**
 * Gate IS_COMPLETED: solo cuentan las filas trabajadas. Tolera el booleano
 * nativo de Sheets (TRUE()/FALSE() llegan como boolean, no como string),
 * 1/0 y el mismo conjunto textual del server (`isCompletedTruthy` en
 * lib/services/task-sheets.ts — mantener en sync si cambia).
 */
function shipIsCompletedTruthy_(value) {
  if (value === true) return true;
  if (value === false || value == null) return false;
  var raw = String(value).trim().toLowerCase();
  return raw === "true" ||
    raw === "1" ||
    raw === "done" ||
    raw === "completed" ||
    raw === "yes" ||
    raw === "si" ||
    raw === "sí" ||
    raw === "y" ||
    raw === "t" ||
    raw === "verdadero";
}

/**
 * Groups changed rows into POST pages: maximal runs of CONSECUTIVE mirror
 * rows (singletons allowed), chunked to `batchSize`. Each page carries
 * desdeFila/hastaFila = its mirror bounds, so the server assigns
 * sort_order = mirror row number (positional stability — see WHY below).
 * Only changed rows are ever sent: runs are consecutive BY CONSTRUCTION
 * (no filler rows), so filas.length always matches the range.
 * Intra-page origin dupes (same mail|day|inicio|fin twice) keep the FIRST
 * only — the same "solo se trabaja con un solo id" gate the server applies
 * per request.
 */
function shipGroupPages_(changed, batchSize) {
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

  var cap = Math.min(Math.max(batchSize, 1), SHIP_DEFAULTS.MAX_BATCH_SIZE);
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
          pages.push(shipPageOf_(sub));
          sub = [];
        }
        sub.push(kept[s]);
      }
      if (sub.length > 0) pages.push(shipPageOf_(sub));
    }
  }
  return pages;
}

/** One POST page from a consecutive run: filas.length == range length. */
function shipPageOf_(run) {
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
 * Sin columna de resultados: todo lo que viaja es trabajado (`done` en el
 * server, que defaultea sin extras de resultado).
 * Returns { rows: [{n, key, gateKey, hash, body}], stats }.
 */
function shipBuildPushRows_(values) {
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
  var cUser = col("user_id", "user");
  var cCompleted = col("is_completed", "completado", "completed");
  var cFecha = col("fecha", "tim_day", "search_date", "date");
  var cStart = col("start_time", "timestamp_start", "timestamp_init");
  var cEnd = col("finish_time", "timestamp_end", "timestamp_finish");
  if (cUser === -1 || cCompleted === -1 || cFecha === -1 || cStart === -1 || cEnd === -1) {
    throw new Error("[shipping-push] mirror is missing a required column (need USER_ID, IS_COMPLETED, Fecha, START_TIME, FINISH_TIME).");
  }

  var rows = [];
  for (var r = 1; r < values.length; r += 1) {
    var line = values[r];
    var mailRaw = String(line[cUser] == null ? "" : line[cUser]).trim();
    var inicio = shipCombineTs_(line[cFecha], line[cStart]);
    var fin = shipCombineTs_(line[cFecha], line[cEnd]);
    if (!mailRaw || !inicio || !fin) {
      // Blank separator / partially written row from the copy — skip quietly.
      if (mailRaw || inicio || fin) stats.skippedIncomplete += 1;
      continue;
    }
    stats.total += 1;
    if (!shipIsCompletedTruthy_(line[cCompleted])) { stats.skippedStatus += 1; continue; }
    var day = inicio.slice(0, 10);
    if (fin.slice(0, 10) !== day) { stats.skippedSameDay += 1; continue; }
    if (day < SHIP_DEFAULTS.SYNC_FROM_DATE) { stats.skippedCutoff += 1; continue; }
    // Sin resultados: la clave es contenido (mail|día|inicio|fin). No incluye
    // TASK_ID a propósito (un ID regenerado provocaría un reenvío total) ni
    // TIME_PER_TASK (derivado del par; no aporta identidad).
    var key = mailRaw.toLowerCase() + "|" + day + "|" + inicio + "|" + fin;
    var body = { mail: mailRaw, inicio: inicio, fin: fin, extras: {} };
    var hash = shipHash_(mailRaw.toLowerCase() + "|" + inicio + "|" + fin);
    rows.push({ n: r + 1, key: key, gateKey: key, hash: hash, body: body });
    stats.kept += 1;
  }
  return { rows: rows, stats: stats };
}

/**
 * Combina Fecha + hora sola → "YYYY-MM-DD HH:MM:SS" (hora local de la hoja,
 * sin shift TZ). La hora acepta Date de Sheets o texto "H:MM:SS"/"H:MM".
 * Sin día parseable o sin hora parseable → "" (la fila cae en incomplete).
 */
function shipCombineTs_(fechaVal, timeVal) {
  var day = shipFmtDay_(fechaVal);
  if (!day) return "";
  var t = shipFmtTime_(timeVal);
  if (!t) return "";
  return day + " " + t;
}

/** Any Sheets/CSV day value -> "YYYY-MM-DD" (Date objects, ISO, dd/mm/yyyy). */
function shipFmtDay_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return shipPad_(value.getFullYear()) + "-" + shipPad_(value.getMonth() + 1) + "-" + shipPad_(value.getDate());
  }
  var s = String(value).trim();
  var iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return iso[1] + "-" + shipPad_(iso[2]) + "-" + shipPad_(iso[3]);
  var eu = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (eu) return eu[3] + "-" + shipPad_(eu[2]) + "-" + shipPad_(eu[1]);
  return "";
}

/** Hora de Sheets -> "HH:MM:SS" (Date o texto "H:MM[:SS]"). El resto → "". */
function shipFmtTime_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return shipPad_(value.getHours()) + ":" + shipPad_(value.getMinutes()) + ":" + shipPad_(value.getSeconds());
  }
  var s = String(value).trim();
  var m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return "";
  var hh = Number(m[1]);
  var mm = Number(m[2]);
  var ss = m[3] === undefined ? 0 : Number(m[3]);
  if (hh > 23 || mm > 59 || ss > 59) return "";
  return shipPad_(hh) + ":" + shipPad_(mm) + ":" + shipPad_(ss);
}

function shipPad_(n) {
  var s = String(n);
  return s.length >= 2 ? s : "0" + s;
}

function shipHash_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  var hex = "";
  for (var i = 0; i < bytes.length; i += 1) {
    var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (b < 16 ? "0" : "") + b.toString(16);
  }
  return hex;
}

/** Loads key->hash from the hidden state sheet (empty map when it has no rows yet). */
function shipLoadState_(ss, stateSheetName) {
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
function shipSaveState_(ss, stateSheetName, map) {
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

function shipPostBatch_(url, secret, payload) {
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
    console.log("[shipping-push] POST failed (network): " + (err && err.message ? err.message : err));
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
    console.log("[shipping-push] enqueued job " + String(parsed.id).slice(0, 8) + " (pending).");
    return { status: status, ok: true, insertadas: 0, jobId: parsed.id };
  }
  console.log("[shipping-push] POST rejected http=" + status + " body=" + String(text).slice(0, 300));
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
 *   ignore it (append-only, accepted).
 * - NEVER send sparse rows with a renumbered base (1..N): their slots would
 *   collide with unrelated old rows and new effective rows would be lost.
 */
