/**
 * IgnaWeb PUSH-ONLY (SIN espejo) — lee la hoja `Input` ORIGINAL y empuja las
 * tareas trabajadas a Tracker-Interno en UN solo archivo y UN solo trigger.
 *
 * POR QUÉ NO HAY COPA/ESPEJO (leer antes de "agregarle la copia" de M6):
 * - M6 y Shipping copian de un archivo origen a un archivo espejo y empujan
 *   DESDE el espejo. IgnaWeb es distinto: la hoja `Input` ES el insumo original
 *   y el script va container-bound a esa planilla (Extensiones → Apps Script).
 *   Sin copia, sin dos spreadsheet IDs, sin ventana de "leer a medio copiar".
 * - Precio de leer el original directo: si alguien limpia/reinicia `Input` entre
 *   ticks, las filas que no se alcanzaron a empujar se PIERDEN (la hoja de
 *   estado evita re-enviar, pero no recupera lo borrado). `Input` debe ser una
 *   hoja estable de uso interno; si se reinicia, volvé al modelo con espejo.
 *
 * FORMA DE LA HOJA `Input`:
 * - Columnas relevantes: `Users` (operador), `TIMESTAMP_INIT` (inicio),
 *   `TIMESTAMP_FINISH` (fin). `FECHA` es OPCIONAL (solo cross-check del día).
 *   Cualquier otra columna (p.ej. una "Start" vacía) se IGNORA. Los nombres son
 *   configurables por Script Properties.
 * - Cada fila = UNA tarea. Un usuario puede tener hasta 10 tareas por día (a
 *   veces menos); ~250 filas/día. No hay columna de resultado/estado.
 * - Fila trabajada: `Users` no vacío + inicio y fin válidos, MISMO día,
 *   fin > inicio. El resto se saltea en silencio (cuenta como skipped).
 * - Clave estable: LOWER(user)|día|inicio|fin + SHA-256 del contenido canónico.
 *
 * QUÉ NO CAMBIA (contrato HTTP idéntico a M6/Shipping):
 * - POST /api/ingest/sheets con header `x-ingest-secret`; `planilla` = task id
 *   o título exacto (case-insensitive). La tarea IgnaWeb debe EXISTIR en el
 *   tracker, si no el server responde 404.
 * - Sin columna de producto, el gate de duplicados del origen del server NO
 *   colapsa: las hasta-10 tareas del mismo usuario/día entran TODAS. Sin extras
 *   de resultado el server defaultea `done`; la fecha la deriva de `inicio`.
 * - `fila` = nº de fila REAL de `Input` (1-based, header = 1) → `sort_order`.
 * - ACK sólo cuando el server CONFIRMA el consumo (200 ok, o `done` en el
 *   status del intake con colisiones reasignadas). Reenvío byte-idéntico → 0.
 * - La ÚNICA escritura del script a la planilla es la hoja oculta de estado.
 *
 * PROPIEDADES (Project Settings → Script Properties; el secreto SOLO acá):
 *   IGNAWEB_PUSH_URL / IGNAWEB_PUSH_SECRET         (requeridas)
 *   IGNAWEB_PUSH_PLANILLA                          (default "IgnaWeb")
 *   IGNAWEB_SOURCE_SHEET                           (default "Input")
 *   IGNAWEB_STATE_SHEET                            (default "_push_state_ignaweb")
 *   IGNAWEB_BATCH_SIZE                             (default 1000, tope 2000)
 *   IGNAWEB_MAX_PAGES_PER_TICK                     (default 0 = unlimited)
 *   IGNAWEB_DRY_RUN                                (default false)
 *   IGNAWEB_WORK_HOURS_GATE                        (default true; lun-vie 09-17 ART)
 *   IGNAWEB_SYNC_FROM_DATE                         (default "2026-08-13")
 *   IGNAWEB_COL_USER / _COL_DATE / _COL_START / _COL_FINISH
 *   IGNAWEB_STATUS_POLL_ATTEMPTS                   (default 8)
 *   IGNAWEB_STATUS_POLL_INTERVAL_MS                (default 5000)
 *   IGNAWEB_STATUS_DRAIN_DEADLINE_MS               (default 120000)
 *
 * WORKER vs APP: apuntá IGNAWEB_PUSH_URL a uno u otro según quieras.
 * - WORKER (intake async, recomendado): https://<worker-host>/ingest/sheets
 *   responde 202 + id; el worker inserta y el tick CONFIRMA con GET /ingest/status.
 *   Necesita que la ventana de polling supere el drain (~15s) — de ahí los
 *   defaults de arriba.
 * - APP (directo): https://tracker-gk.vercel.app/api/ingest/sheets responde 200
 *   y ackea en el mismo tick, sin polling (útil para pruebas rápidas).
 */

var IGNAWEB_DEFAULTS = {
  PLANILLA: "IgnaWeb",
  SOURCE_SHEET: "Input",
  STATE_SHEET: "_push_state_ignaweb",
  BATCH_SIZE: 1000,
  MAX_BATCH_SIZE: 2000,
  CHECKPOINT_PAGES: 25, // guardado de estado cada N páginas CONFIRMADAS (+ final)
  MAX_PAGES_PER_TICK: 0, // 0 = unlimited; override via IGNAWEB_MAX_PAGES_PER_TICK
  SYNC_FROM_DATE: "2026-08-13", // mismo corte de histórico sellado que el server
  COL_USER: "Users",
  COL_DATE: "FECHA",
  COL_START: "TIMESTAMP_INIT",
  COL_FINISH: "TIMESTAMP_FINISH",
  // IgnaWeb corre de lunes a viernes 09:00–17:00 ART (ver
  // `ignawebIsWorkTime_`). El gate viene ENCENDIDO por defecto: fuera de esa
  // ventana el tick no hace POST. Poné IGNAWEB_WORK_HOURS_GATE=false para
  // desactivarlo (p.ej. un backfill manual).
  WORK_HOURS_GATE: true,
  // Confirmación de páginas encoladas (modo intake/worker): 1 GET por job vivo
  // por ronda, con techo duro para no comerse el tick. Los defaults están
  // pensados para el WORKER, que procesa la cola cada ~15s (INGEST_POLL_MS):
  // hay que esperar MÁS que el drain o el tick nunca ackea y reenvía todo en
  // cada corrida (idempotente, pero sin cerrar). Configurables por IGNAWEB_STATUS_*.
  STATUS_POLL_ATTEMPTS: 8,
  STATUS_POLL_INTERVAL_MS: 5000,
  STATUS_DRAIN_DEADLINE_MS: 120000,
};

/**
 * ÚNICO entry point con trigger. Lee `Input` directo (sin espejo), filtra las
 * tareas trabajadas y empuja SOLO los cambios como delta idempotente. Un lock
 * de script evita que dos ticks se solapen (si el anterior sigue corriendo,
 * este tick se saltea con un log y el próximo retoma).
 */
function ignawebPushTick() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) {
    console.log("[ignaweb] tick anterior en curso — skip (el próximo tick retoma).");
    return { ok: true, skipped: "locked" };
  }
  try {
    var cfg = ignawebLoadConfig_();
    if (cfg.workHoursGate && !cfg.dryRun && !ignawebIsWorkTime_()) {
      console.log("[ignaweb] outside work hours (America/Argentina/Buenos_Aires) — no POST this tick.");
      return { sent: 0, insertadas: 0, pages: 0, skipped: "off-hours" };
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) {
      throw new Error("[ignaweb] el script debe ir container-bound a la planilla de IgnaWeb (Extensiones → Apps Script).");
    }
    var source = ss.getSheetByName(cfg.sourceSheet);
    if (!source) {
      throw new Error('[ignaweb] no existe la hoja "' + cfg.sourceSheet + '" (revisá IGNAWEB_SOURCE_SHEET).');
    }

    var values = source.getDataRange().getValues();
    var built = ignawebBuildPushRows_(values, cfg);
    console.log(
      "[ignaweb] rows=" + built.stats.total +
        " kept=" + built.stats.kept +
        " skipped(incomplete)=" + built.stats.skippedIncomplete +
        " skipped(sameday)=" + built.stats.skippedSameDay +
        " skipped(elapsed)=" + built.stats.skippedElapsed +
        " skipped(fecha)=" + built.stats.skippedFecha +
        " skipped(cutoff)=" + built.stats.skippedCutoff,
    );

    var state = ignawebLoadState_(ss, cfg.stateSheet);
    var changed = [];
    for (var i = 0; i < built.rows.length; i += 1) {
      var row = built.rows[i];
      if (state.map[row.key] !== row.hash) changed.push(row);
    }
    console.log("[ignaweb] changed=" + changed.length + " (state keys=" + state.count + ")");

    if (changed.length === 0) {
      console.log("[ignaweb] nothing to send — no POST, state sheet untouched.");
      return { sent: 0, insertadas: 0, pages: 0 };
    }

    var pagesAll = ignawebGroupPages_(changed, cfg.batchSize);
    var pages = pagesAll;
    var capped = cfg.maxPagesPerTick > 0 && pagesAll.length > cfg.maxPagesPerTick;
    if (capped) pages = pagesAll.slice(0, cfg.maxPagesPerTick);
    if (cfg.dryRun) {
      console.log(
        "[ignaweb] DRY RUN — no POST, state sheet untouched. Pages=" + pages.length +
          (capped ? " (total " + pagesAll.length + ")" : "") + " first key: " + changed[0].key,
      );
      return { sent: changed.length, insertadas: 0, pages: pages.length, dryRun: true };
    }

    var totalInsertadas = 0;
    var failedPages = 0;
    var acked = 0;
    var ackedPages = 0;
    var pendingJobs = [];
    // ACK de una página CONFIRMADA: las claves entran al mapa en memoria y se
    // persisten con la cadencia de checkpoint (cada 25 páginas confirmadas), así
    // un timeout a mitad de camino conserva lo ya confirmado.
    function ackPage(page, insertadas) {
      for (var k = 0; k < page.rows.length; k += 1) state.map[page.rows[k].key] = page.rows[k].hash;
      acked += page.rows.length;
      ackedPages += 1;
      totalInsertadas += insertadas || 0;
      if (ackedPages % IGNAWEB_DEFAULTS.CHECKPOINT_PAGES === 0) {
        ignawebSaveState_(ss, cfg.stateSheet, state.map);
        console.log("[ignaweb] checkpoint saved (" + acked + " keys, " + ackedPages + "/" + pages.length + " pages).");
      }
    }

    for (var p = 0; p < pages.length; p += 1) {
      var page = pages[p];
      var res = ignawebPostBatch_(cfg.url, cfg.secret, {
        planilla: cfg.planilla,
        desdeFila: page.desdeFila,
        hastaFila: page.hastaFila,
        filas: page.filas,
      });
      console.log(
        "[ignaweb] page " + (p + 1) + "/" + pages.length +
          (capped ? " (total " + pagesAll.length + ")" : "") +
          " rows=" + page.desdeFila + "-" + page.hastaFila +
          " n=" + page.rows.length + " http=" + res.status +
          " enqueued=" + (res.enqueued ? "yes" : "no") +
          " insertadas=" + res.insertadas,
      );
      if (res.enqueued) {
        // 202 = ENCOLADO, todavía NO consumido: la clave NO se guarda acá. Se
        // guarda recién cuando GET /ingest/status dice `done` (drain de abajo).
        pendingJobs.push({ page: page, jobId: res.jobId });
        continue;
      }
      if (ignawebDirectAcked_(res)) ackPage(page, res.insertadas);
      else failedPages += 1;
    }

    // Drain de confirmación (sólo modo intake) — AL FINAL del tick: serializar
    // por página mediría la latencia del server y estiraría el tick.
    var remaining = pendingJobs;
    var drainStart = Date.now();
    var roundsLeft = cfg.statusPollAttempts;
    while (remaining.length > 0 && roundsLeft > 0 && Date.now() - drainStart < cfg.statusDrainDeadlineMs) {
      var stillPending = [];
      for (var q = 0; q < remaining.length; q += 1) {
        var item = remaining[q];
        var job = ignawebJobStatus_(cfg, item.jobId);
        if (!job.known) {
          // Estado ilegible (404 tras purga, red caída) = NO confirmado. Nada se
          // pierde: la página se reintenta el próximo tick.
          stillPending.push(item);
          continue;
        }
        if (job.status === "pending" || job.status === "running") {
          stillPending.push(item);
          continue;
        }
        // Terminal: `done` consume, `error` no. Colisiones sin reasignar
        // tampoco consumen (sin slot libre la fila no entró).
        if (ignawebPageAcked_(job)) {
          ackPage(item.page, 0);
        } else {
          failedPages += 1;
          console.log(
            "[ignaweb] page job " + String(item.jobId).slice(0, 8) +
              " status=" + job.status + " — NO ack, se reintenta el próximo tick.",
          );
        }
      }
      remaining = stillPending;
      if (remaining.length === 0) break;
      roundsLeft -= 1;
      if (roundsLeft > 0 && Date.now() - drainStart < cfg.statusDrainDeadlineMs) {
        Utilities.sleep(cfg.statusPollIntervalMs);
      }
    }
    if (remaining.length > 0) {
      console.log(
        "[ignaweb] " + remaining.length + "/" + pendingJobs.length +
          " page(s) encoladas siguen sin estado terminal — claves SIN guardar, se reintentan el próximo tick.",
      );
    }

    // Guardado final con las claves YA CONFIRMADAS. Las encoladas sin estado
    // terminal (o con colisiones sin reasignar) dejan sus claves fuera a
    // propósito: el próximo tick las reintenta byte-idénticas y el server dedupea.
    if (acked > 0 && ackedPages % IGNAWEB_DEFAULTS.CHECKPOINT_PAGES !== 0) {
      ignawebSaveState_(ss, cfg.stateSheet, state.map);
      console.log("[ignaweb] state sheet updated (" + acked + " keys).");
    }
    if (capped) {
      console.log("[ignaweb] tick capped at " + pages.length + "/" + pagesAll.length + " pages — remainder retries next tick.");
    }
    if (failedPages > 0) {
      throw new Error("[ignaweb] " + failedPages + "/" + pages.length + " pages failed — state kept for retry next tick.");
    }
    console.log(
      "[ignaweb] done: sent=" + changed.length + " pages=" + pages.length +
        (capped ? " (total " + pagesAll.length + ")" : "") + " insertadas=" + totalInsertadas,
    );
    return { sent: changed.length, insertadas: totalInsertadas, pages: pages.length };
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

/** Lee la config de Script Properties. URL + secret NUNCA se loguean. */
function ignawebLoadConfig_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  function req(name) {
    var v = String(props[name] == null ? "" : props[name]).trim();
    if (!v) throw new Error("[ignaweb] falta la Script Property " + name + " (ver apps-script/README.md).");
    return v;
  }
  function opt(name, dflt) {
    var v = String(props[name] == null ? "" : props[name]).trim();
    return v || dflt;
  }
  var url = req("IGNAWEB_PUSH_URL");
  var batchRaw = parseInt(props.IGNAWEB_BATCH_SIZE || "", 10);
  var maxPagesRaw = parseInt(props.IGNAWEB_MAX_PAGES_PER_TICK || "", 10);
  var pollAttemptsRaw = parseInt(props.IGNAWEB_STATUS_POLL_ATTEMPTS || "", 10);
  var pollIntervalRaw = parseInt(props.IGNAWEB_STATUS_POLL_INTERVAL_MS || "", 10);
  var drainDeadlineRaw = parseInt(props.IGNAWEB_STATUS_DRAIN_DEADLINE_MS || "", 10);
  return {
    url: url,
    secret: req("IGNAWEB_PUSH_SECRET"),
    // URL base del intake (sin /status?id=): el 202 trae el id del job y el ACK
    // condicional lo consulta acá. El server expone GET <base>/status?id=<jobId>.
    statusBase: ignawebStatusBase_(url),
    planilla: opt("IGNAWEB_PUSH_PLANILLA", IGNAWEB_DEFAULTS.PLANILLA),
    sourceSheet: opt("IGNAWEB_SOURCE_SHEET", IGNAWEB_DEFAULTS.SOURCE_SHEET),
    stateSheet: opt("IGNAWEB_STATE_SHEET", IGNAWEB_DEFAULTS.STATE_SHEET),
    batchSize: isNaN(batchRaw) || batchRaw < 1 ? IGNAWEB_DEFAULTS.BATCH_SIZE : Math.min(batchRaw, IGNAWEB_DEFAULTS.MAX_BATCH_SIZE),
    maxPagesPerTick: isNaN(maxPagesRaw) || maxPagesRaw < 0 ? IGNAWEB_DEFAULTS.MAX_PAGES_PER_TICK : maxPagesRaw,
    dryRun: String(props.IGNAWEB_DRY_RUN || "").trim().toLowerCase() === "true",
    workHoursGate: opt("IGNAWEB_WORK_HOURS_GATE", IGNAWEB_DEFAULTS.WORK_HOURS_GATE ? "true" : "false").toLowerCase() === "true",
    syncFromDate: opt("IGNAWEB_SYNC_FROM_DATE", IGNAWEB_DEFAULTS.SYNC_FROM_DATE),
    statusPollAttempts: isNaN(pollAttemptsRaw) || pollAttemptsRaw < 1 ? IGNAWEB_DEFAULTS.STATUS_POLL_ATTEMPTS : pollAttemptsRaw,
    statusPollIntervalMs: isNaN(pollIntervalRaw) || pollIntervalRaw < 0 ? IGNAWEB_DEFAULTS.STATUS_POLL_INTERVAL_MS : pollIntervalRaw,
    statusDrainDeadlineMs: isNaN(drainDeadlineRaw) || drainDeadlineRaw < 0 ? IGNAWEB_DEFAULTS.STATUS_DRAIN_DEADLINE_MS : drainDeadlineRaw,
    colUser: opt("IGNAWEB_COL_USER", IGNAWEB_DEFAULTS.COL_USER),
    colDate: opt("IGNAWEB_COL_DATE", IGNAWEB_DEFAULTS.COL_DATE),
    colStart: opt("IGNAWEB_COL_START", IGNAWEB_DEFAULTS.COL_START),
    colFinish: opt("IGNAWEB_COL_FINISH", IGNAWEB_DEFAULTS.COL_FINISH),
  };
}

/**
 * Gate de horario de IgnaWeb: America/Argentina/Buenos_Aires — **lunes a
 * viernes 09:00–17:00**. Fin de semana NO corre. Usa TZ explícita en
 * Utilities.formatDate ("u" = ISO 1=lunes..7=domingo, "H" = 0-23), así no
 * depende del timezone del proyecto Apps Script. Sólo se aplica si
 * IGNAWEB_WORK_HOURS_GATE=true (default, ver README).
 */
function ignawebIsWorkTime_() {
  var tz = "America/Argentina/Buenos_Aires";
  var now = new Date();
  var dow = Number(Utilities.formatDate(now, tz, "u")); // 1=lunes .. 7=domingo
  var hour = Number(Utilities.formatDate(now, tz, "H"));
  return dow <= 5 && hour >= 9 && hour < 17;
}

/**
 * Mapea los valores crudos de `Input` a filas de push deterministas.
 * Cada fila conserva `n` = su nº de fila REAL (1-based, header = 1): es el
 * `fila` que el server guarda como `sort_order`.
 * Devuelve { rows: [{n, key, gateKey, hash, body}], stats }.
 */
function ignawebBuildPushRows_(values, cfg) {
  var stats = {
    total: 0, kept: 0, skippedIncomplete: 0, skippedSameDay: 0,
    skippedElapsed: 0, skippedFecha: 0, skippedCutoff: 0,
  };
  if (!values || values.length < 2) return { rows: [], stats: stats };
  var header = values[0].map(function (h) { return String(h == null ? "" : h).trim().toLowerCase(); });
  function col(names) {
    for (var n = 0; n < names.length; n += 1) {
      var idx = header.indexOf(String(names[n]).trim().toLowerCase());
      if (idx !== -1) return idx;
    }
    return -1;
  }
  // El nombre configurado gana; detrás van los alias estándar del server para
  // no romper si el header real difiere del esperado.
  var cUser = col([cfg.colUser, "user", "user_id", "users"]);
  var cStart = col([cfg.colStart, "timestamp_start", "timestamp_init", "start_time"]);
  var cFinish = col([cfg.colFinish, "timestamp_end", "timestamp_finish", "finish_time"]);
  var cFecha = col([cfg.colDate, "fecha", "tim_day", "search_date", "date", "update date"]);
  if (cUser === -1 || cStart === -1 || cFinish === -1) {
    throw new Error(
      "[ignaweb] a la hoja le falta una columna requerida (necesita usuario, inicio y fin; revisá " +
        "IGNAWEB_COL_USER / IGNAWEB_COL_START / IGNAWEB_COL_FINISH).",
    );
  }

  var rows = [];
  for (var r = 1; r < values.length; r += 1) {
    var line = values[r];
    var mailRaw = String(line[cUser] == null ? "" : line[cUser]).trim();
    var inicio = ignawebFmtTs_(line[cStart]);
    var fin = ignawebFmtTs_(line[cFinish]);
    if (!mailRaw || !inicio || !fin) {
      // Slot vacío del límite de 10 o fila a medio escribir: skip silencioso.
      if (mailRaw || inicio || fin) stats.skippedIncomplete += 1;
      continue;
    }
    stats.total += 1;
    var day = inicio.slice(0, 10);
    if (fin.slice(0, 10) !== day) { stats.skippedSameDay += 1; continue; }
    // Formato fixed-width "YYYY-MM-DD HH:MM:SS": el compare lexicográfico es
    // cronológico. Exige fin > inicio (elapsed positivo, igual que el server).
    if (fin <= inicio) { stats.skippedElapsed += 1; continue; }
    if (cFecha !== -1) {
      var fechaDay = ignawebFmtDay_(line[cFecha]);
      // FECHA es opcional: si viene y no coincide con el día del inicio, es una
      // fila inconsistente — se saltea y queda contada como anomalía.
      if (fechaDay && fechaDay !== day) { stats.skippedFecha += 1; continue; }
    }
    if (day < cfg.syncFromDate) { stats.skippedCutoff += 1; continue; }

    // mail en minúsculas en la clave (el server resuelve members
    // case-insensitive: un cambio de mayúsculas NO es fila nueva).
    var key = mailRaw.toLowerCase() + "|" + day + "|" + inicio + "|" + fin;
    var body = {
      mail: mailRaw,
      inicio: inicio,
      fin: fin,
      // `fila` = nº de fila REAL de `Input` (1-based, header incluido). El server
      // lo usa como `sort_order`, así que páginas NO contiguas conservan el slot.
      fila: r + 1,
    };
    var hash = ignawebHash_(mailRaw.toLowerCase() + "|" + inicio + "|" + fin);
    rows.push({ n: r + 1, key: key, gateKey: key, hash: hash, body: body });
    stats.kept += 1;
  }
  return { rows: rows, stats: stats };
}

/**
 * Agrupa las filas cambiadas en páginas POR CANTIDAD (chunk a `batchSize`),
 * ordenadas por nº de fila pero SIN exigir contigüidad. Cada fila lleva su
 * `fila` real, así que `desdeFila`/`hastaFila` son sólo min/max informativos.
 * Dupes intra-página del mismo gateKey (misma fila física repetida) conservan
 * la PRIMERA — el mismo gate que el server aplica por request.
 */
function ignawebGroupPages_(changed, batchSize) {
  var ordered = changed.slice().sort(function (a, b) { return a.n - b.n; });
  var cap = Math.min(Math.max(batchSize, 1), IGNAWEB_DEFAULTS.MAX_BATCH_SIZE);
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
    if (kept.length > 0) pages.push(ignawebPageOf_(kept));
  }
  return pages;
}

/** Una página POST desde un chunk por cantidad (puede ser NO contigua). */
function ignawebPageOf_(rows) {
  return {
    desdeFila: rows[0].n,
    hastaFila: rows[rows.length - 1].n,
    rows: rows,
    filas: rows.map(function (r) { return r.body; }),
  };
}

/**
 * URL base del status, derivada de la URL de push:
 * https://host/ingest/sheets -> https://host/ingest/status
 * Mantiene el ACK en lockstep con el POST (mismo host + mismo secreto).
 */
function ignawebStatusBase_(pushUrl) {
  var trimmed = String(pushUrl == null ? "" : pushUrl).trim();
  var cut = trimmed.lastIndexOf("/");
  if (cut <= 0) return trimmed;
  return trimmed.slice(0, cut);
}

/**
 * Lee el estado terminal/no-terminal de un job encolado.
 * Nunca lanza: un status ilegible significa "no confirmado" (se reintenta).
 */
function ignawebJobStatus_(cfg, jobId) {
  var response;
  try {
    response = UrlFetchApp.fetch(cfg.statusBase + "/status?id=" + encodeURIComponent(jobId), {
      method: "get",
      headers: { "x-ingest-secret": cfg.secret, "ngrok-skip-browser-warning": "true" },
      muteHttpExceptions: true,
    });
  } catch (err) {
    console.log("[ignaweb] status GET failed (network): " + (err && err.message ? err.message : err));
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
 * - Intake (202 + id): confirmación = estado TERMINAL `done`. Un `error` NO ack.
 * - Colisiones sin reasignar: alguna fila NO entró → NO ack, se reintenta.
 */
function ignawebPageAcked_(job) {
  if (!job.known || job.status !== "done") return false;
  var text = String(job.result == null ? "" : job.result);
  var colMatch = text.match(/(\d+)\s*colisiones/);
  if (!colMatch) return true;
  var colisiones = Number(colMatch[1]) || 0;
  if (colisiones === 0) return true;
  var reasMatch = text.match(/\+\s*(\d+)\s*reasignad/);
  var reasignados = reasMatch ? Number(reasMatch[1]) || 0 : 0;
  if (reasignados < colisiones) {
    console.log(
      "[ignaweb] job consumió la página con " + colisiones +
        " colisiones y sólo " + reasignados + " reasignadas — NO ack (se reintenta).",
    );
    return false;
  }
  return true;
}

/** El server reportó todo el lote como consumido (modo directo, 200 + ok). */
function ignawebDirectAcked_(res) {
  if (!res || !res.ok) return false;
  var colisiones = Number(res.colisiones) || 0;
  if (colisiones === 0) return true;
  var reasignados = Number(res.slotsReasignados) || 0;
  if (reasignados < colisiones) {
    console.log(
      "[ignaweb] página con " + colisiones + " colisiones y sólo " + reasignados +
        " reasignadas — NO ack (se reintenta).",
    );
    return false;
  }
  return true;
}

/** Any Sheets/CSV day value -> "YYYY-MM-DD" (Date objects, ISO, dd/mm/yyyy). */
function ignawebFmtDay_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return ignawebPad_(value.getFullYear()) + "-" + ignawebPad_(value.getMonth() + 1) + "-" + ignawebPad_(value.getDate());
  }
  var s = String(value).trim();
  var iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return iso[1] + "-" + ignawebPad_(iso[2]) + "-" + ignawebPad_(iso[3]);
  var eu = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (eu) return eu[3] + "-" + ignawebPad_(eu[2]) + "-" + ignawebPad_(eu[1]);
  return "";
}

/** Any Sheets/CSV timestamp -> "YYYY-MM-DD HH:MM:SS" (local sheet time, sin TZ shift). */
function ignawebFmtTs_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return ignawebFmtDay_(value) + " " + ignawebPad_(value.getHours()) + ":" + ignawebPad_(value.getMinutes()) + ":" + ignawebPad_(value.getSeconds());
  }
  var s = String(value).trim();
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})/);
  if (m) {
    return m[1] + "-" + ignawebPad_(m[2]) + "-" + ignawebPad_(m[3]) + " " + ignawebPad_(m[4]) + ":" + m[5] + ":" + m[6];
  }
  return "";
}

function ignawebPad_(n) {
  var s = String(n);
  return s.length >= 2 ? s : "0" + s;
}

function ignawebHash_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  var hex = "";
  for (var i = 0; i < bytes.length; i += 1) {
    var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (b < 16 ? "0" : "") + b.toString(16);
  }
  return hex;
}

/** Carga key->hash de la hoja oculta de estado (map vacío si no tiene filas). */
function ignawebLoadState_(ss, stateSheetName) {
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
 * Persiste key->hash (crea + oculta la hoja en la primera corrida). Escritura
 * única y batcheada. Es la ÚNICA escritura que hace este script a la planilla.
 */
function ignawebSaveState_(ss, stateSheetName, map) {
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

function ignawebPostBatch_(url, secret, payload) {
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
    console.log("[ignaweb] POST failed (network): " + (err && err.message ? err.message : err));
    return { status: 0, ok: false, enqueued: false, insertadas: 0 };
  }
  var status = response.getResponseCode();
  var text = "";
  try { text = response.getContentText(); } catch (err) { text = ""; }
  var parsed = null;
  try { parsed = JSON.parse(text); } catch (err) { parsed = null; }
  // Nunca se loguea el secreto ni el body completo — sólo cuentas.
  // Modo intake: 202 {ok, id, status:"pending"} = ENCOLADO, todavía NO consumido.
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
  console.log("[ignaweb] POST rejected http=" + status + " body=" + String(text).slice(0, 300));
  return { status: status, ok: false, enqueued: false, insertadas: 0 };
}
