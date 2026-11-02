/**
 * M6 TODO-EN-UNO — copia pesada + push delta en UN solo archivo y UN solo trigger.
 *
 * POR QUÉ EXISTE ESTE ARCHIVO (leer antes de separarlo de nuevo):
 * - Antes la copia (`sincronizarPlanillasPesadas`) y el push (`m6MirrorPushTick`)
 *   corrían en triggers independientes. Si el push leía "Hoja 1" mientras la
 *   copia la estaba reescribiendo (clear + lotes de 5000), empujaba una foto
 *   parcial: poco o nada nuevo, y la app "no se actualizaba" aunque el log
 *   dijera que envió. El manual funcionaba porque se corría después, con la
 *   copia ya completa.
 * - Acá el orden es estructural, no por horarios: UN trigger cada 5 min sobre
 *   `m6SyncAndPush()` corre la copia y, SOLO si terminó OK, el push sobre lo
 *   recién copiado. Si la copia falla, el push NO corre (la ejecución queda en
 *   Failed, visible) — nunca se empuja sobre un mirror a medio escribir.
 * - Un lock de script evita que dos ticks se solapen (un backlog grande + un
 *   tick cada 5 min): si el anterior sigue corriendo, este tick se saltea con
 *   un log y el próximo retoma (el push ya checkpointa cada 25 páginas).
 *
 * REGLAS DE ESTE ARCHIVO:
 * - `m6SyncAndPush` es la ÚNICA función con trigger. Borrá los triggers viejos
 *   de `sincronizarPlanillasPesadas` y `m6MirrorPushTick`.
 * - `sincronizarPlanillasPesadas` y `m6MirrorPushTick` siguen existiendo para
 *   corridas manuales / backfill (se comportan igual que antes).
 * - Este archivo REEMPLAZA a `m6-mirror-push.gs` y a tu copia anterior: no los
 *   dejes conviviendo en el mismo proyecto (duplicarían funciones).
 * - La ÚNICA escritura a tu spreadsheet sigue siendo la hoja oculta
 *   `_push_state` (key|hash). La copia nunca la lee, el CSV nunca la exporta.
 *
 * PROPIEDADES (Project Settings → Script Properties; el secreto SOLO acá):
 *   M6_PUSH_URL / M6_PUSH_SECRET (requeridas, como antes),
 *   M6_PUSH_PLANILLA / M6_MIRROR_SHEET / M6_STATE_SHEET / M6_BATCH_SIZE /
 *   M6_MAX_PAGES_PER_TICK / M6_DRY_RUN / M6_SPREADSHEET_ID (opcionales, igual),
 *   M6_COPY_ORIGEN_ID / M6_COPY_DESTINO_ID (requeridas: IDs de los
 *   spreadsheets — sacalos de tu script de copia actual),
 *   M6_COPY_ORIGEN_HOJA (default: la pestaña de resultados actual),
 *   M6_COPY_DESTINO_HOJA (default: "Hoja 1").
 *
 * PRESUPUESTO DE TIEMPO (límite 6 min por ejecución con trigger):
 * copia ~40-60s + push (con tope/checkpoints). Si un backlog gigante acerca
 * el tick al límite, poné M6_MAX_PAGES_PER_TICK=200 y el resto converge en los
 * ticks siguientes. WORK HOURS: la copia corre siempre; el push mantiene su
 * gate actual (lun-vie 09:00-18:00, sáb-dom 09:00-13:00 ART).
 *
 * INCIDENTE 2026-10-01 (dos causas, las dos de este archivo):
 * 1. Paginación: el server derivaba el slot físico (`sort_order`) del OFFSET de
 *    página, así que las páginas debían ser tramos contiguos del espejo y las
 *    filas trabajadas dispersas salían en ~1.098 páginas de ~3.239 filas (muchas
 *    de 1 fila) = ~1.800 recomputes/día y 1h45m de latencia. Ahora cada fila
 *    lleva su `fila` real y las páginas se arman POR CANTIDAD: 4 páginas.
 * 2. ACK: la clave se guardaba apenas el POST devolvía 202 (encolado), sin
 *    confirmar que el server insertara. Una fila descartada quedaba marcada
 *    como enviada PARA SIEMPRE. Ahora la clave se guarda sólo con el estado
 *    terminal `done`, y una página con colisiones sin reasignar se reintenta.
 * Detalle de ambos al final del archivo ("WHY mirror-row slots").
 */

var M6_DEFAULTS = {
  PLANILLA: "M6",
  MIRROR_SHEET: "Hoja 1",
  STATE_SHEET: "_push_state",
  BATCH_SIZE: 1000,
  MAX_BATCH_SIZE: 2000,
  CHECKPOINT_PAGES: 25, // state save cadence (CONFIRMED pages only); + final save at end
  MAX_PAGES_PER_TICK: 0, // 0 = unlimited; override via M6_MAX_PAGES_PER_TICK
  SYNC_FROM_DATE: "2026-08-13", // same sealed-history cutoff as the server
  // Confirmación de páginas encoladas (modo intake). El drain corre AL FINAL
  // del tick, en rondas: 1 GET por job vivo por ronda. Ver "POR QUÉ el drain
  // va al final" abajo para el cálculo del presupuesto de 6 min.
  STATUS_POLL_ATTEMPTS: 4, // rondas máximas de GET /ingest/status
  STATUS_POLL_INTERVAL_MS: 1500, // pause entre rondas
  STATUS_DRAIN_DEADLINE_MS: 45000, // techo del drain: nunca más de 45s del tick
};

/**
 * ÚNICO entry point con trigger (cada 5 min). Copia primero; el push SOLO
 * corre si la copia terminó OK, leyendo EXACTAMENTE lo recién copiado.
 */
function m6SyncAndPush() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) {
    console.log("[m6] tick anterior en curso — skip (el próximo tick retoma).");
    return { ok: true, skipped: "locked" };
  }
  try {
    var copyCfg = m6CopyConfig_();
    var copia = m6CopiarPlanilla_(copyCfg);
    console.log("[m6-copy] OK: " + copia.filas + " filas x " + copia.columnas + " columnas en " + (Math.round(copia.ms / 100) / 10) + "s.");
    if (copia.vacio) {
      // Origen vacío = sospechoso (tab borrado o lectura fallida): no se
      // empuja sobre un mirror sin verificar.
      console.log("[m6] origen vacío — push omitido.");
      return { ok: true, copia: copia, push: { sent: 0, insertadas: 0, pages: 0, skipped: "origen-vacio" } };
    }
    // El push lee EXACTAMENTE lo que la copia acaba de escribir (mismo
    // spreadsheet + misma hoja): imposible leer a medio copiar.
    var push = m6MirrorPushTick({ spreadsheetId: copyCfg.idDestino, mirrorSheet: copyCfg.nombreHojaDestino });
    console.log("[m6] tick completo OK: copia " + copia.filas + " filas + push sent=" + push.sent + " insertadas=" + push.insertadas + ".");
    return { ok: true, copia: copia, push: push };
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

/** Compat manual/backfill: la copia sola, como antes (sin trigger propio). */
function sincronizarPlanillasPesadas() {
  return m6CopiarPlanilla_(m6CopyConfig_());
}

/** Config de la copia desde Script Properties (los IDs no van en código). */
function m6CopyConfig_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  function req(name) {
    var v = String(props[name] == null ? "" : props[name]).trim();
    if (!v) throw new Error("[m6-copy] falta la Script Property " + name + " (ver apps-script/README.md).");
    return v;
  }
  function opt(name, dflt) {
    var v = String(props[name] == null ? "" : props[name]).trim();
    return v || dflt;
  }
  return {
    idOrigen: req("M6_COPY_ORIGEN_ID"),
    idDestino: req("M6_COPY_DESTINO_ID"),
    nombreHojaOrigen: opt("M6_COPY_ORIGEN_HOJA", "results-20260512-102433"),
    nombreHojaDestino: opt("M6_COPY_DESTINO_HOJA", "Hoja 1"),
    lote: 5000,
  };
}

/**
 * Copia pesada full clear+copy (la lógica de siempre + errores claros y
 * reporte). Devuelve { filas, columnas, ms, vacio }. LANZA si algo falla —
 * el orquestador NO corre el push en ese caso.
 */
function m6CopiarPlanilla_(cfg) {
  var t0 = Date.now();
  var libroOrigen;
  try {
    libroOrigen = SpreadsheetApp.openById(cfg.idOrigen);
  } catch (err) {
    throw new Error("[m6-copy] no se pudo abrir el spreadsheet origen (" + (err && err.message ? err.message : err) + ").");
  }
  var libroDestino;
  try {
    libroDestino = SpreadsheetApp.openById(cfg.idDestino);
  } catch (err) {
    throw new Error("[m6-copy] no se pudo abrir el spreadsheet destino (" + (err && err.message ? err.message : err) + ").");
  }
  var origen = libroOrigen.getSheetByName(cfg.nombreHojaOrigen);
  if (!origen) throw new Error('[m6-copy] no existe la hoja origen "' + cfg.nombreHojaOrigen + '". Si rotó el nombre del tab de resultados, actualizá M6_COPY_ORIGEN_HOJA.');
  var destino = libroDestino.getSheetByName(cfg.nombreHojaDestino);
  if (!destino) throw new Error('[m6-copy] no existe la hoja destino "' + cfg.nombreHojaDestino + '". Revisá M6_COPY_DESTINO_HOJA.');

  var ultimaFila = origen.getLastRow();
  var ultimaCol = origen.getLastColumn();

  if (ultimaFila === 0 || ultimaCol === 0) {
    console.log("[m6-copy] origen vacío (0 filas/columnas) — no se tocó el destino.");
    return { filas: 0, columnas: 0, ms: Date.now() - t0, vacio: true };
  }

  // Limpiar datos y formatos previos en el destino (CORREGIDO)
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

    // Extraer datos y formatos de número/fecha
    var datos = rangoOrigen.getValues();
    var formatos = rangoOrigen.getNumberFormats();

    var rangoDestino = destino.getRange(inicio, 1, cantidadFilas, ultimaCol);

    // Pegar datos y aplicar la máscara de formato exacta
    rangoDestino.setValues(datos);
    rangoDestino.setNumberFormats(formatos);

    Utilities.sleep(500);
  }
  return { filas: ultimaFila, columnas: ultimaCol, ms: Date.now() - t0, vacio: false };
}

/**
 * Push delta del mirror a Tracker-Interno (lógica intacta).
 *
 * Normalmente lo invoca `m6SyncAndPush` con { spreadsheetId, mirrorSheet }
 * para leer EXACTAMENTE lo recién copiado. Sin argumentos se comporta igual
 * que antes (config/active + trigger/manual propio) para backfill.
 *
 * (Resto del contrato original: lee "Hoja 1", filtra done/completed +
 *  FECHA == día de inicio + par same-day, clave estable + SHA-256 vs hoja
 *  oculta `_push_state` — ÚNICA escritura — y POSTea SOLO cambios en páginas
 *  de filas consecutivas. Slots posicionales: sort_order == nº de fila del
 *  mirror, ver explicación larga abajo en "WHY mirror-row slots".)
 */
function m6MirrorPushTick(optOverride) {
  var cfg = m6LoadConfig_();
  // Override del orquestador (misma data recién copiada); sin override vale
  // la config standalone de siempre.
  if (optOverride && optOverride.spreadsheetId) cfg.spreadsheetId = String(optOverride.spreadsheetId);
  if (optOverride && optOverride.mirrorSheet) cfg.mirrorSheet = String(optOverride.mirrorSheet);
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
  // El clear+copy completo del espejo es el costo dominante del tick (ver
  // "COSTO DEL TICK" al final). NO se pasa a delta incremental a propósito:
  // el origen (results-20260512-102433) es una pestaña POR CORRIDA que rota, no
  // es append-only. Copiar sólo "las filas nuevas" dejaría en el espejo la
  // foto de la corrida anterior: si el origen reordena o rota, el delta produce
  // corrupción silenciosa (slots equivocados) sin ningún error visible. La
  // integridad del espejo vale más que unos segundos de tick.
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
  var pendingJobs = [];
  // ACK de una página CONFIRMADA. Las claves entran al mapa en memoria y se
  // persisten con la cadencia de checkpoint (cada 25 páginas confirmadas), así
  // un timeout a mitad de camino conserva lo ya confirmado.
  function ackPage(page, insertadas) {
    for (var k = 0; k < page.rows.length; k += 1) state.map[page.rows[k].key] = page.rows[k].hash;
    acked += page.rows.length;
    ackedPages += 1;
    totalInsertadas += insertadas || 0;
    if (ackedPages % M6_DEFAULTS.CHECKPOINT_PAGES === 0) {
      m6SaveState_(ss, cfg.stateSheet, state.map);
      console.log("[m6-push] checkpoint saved (" + acked + " keys, " + ackedPages + "/" + pages.length + " pages).");
    }
  }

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
        " enqueued=" + (res.enqueued ? "yes" : "no") +
        " insertadas=" + res.insertadas,
    );
    if (res.enqueued) {
      // 202 = encolado, NO consumido. La clave NO se guarda acá: se guarda
      // recién cuando GET /ingest/status dice `done` (ver el drain de más
      // abajo). Antes se ACKeyaba en el 202 y una fila descartada por el
      // server quedaba marcada como enviada para siempre.
      pendingJobs.push({ page: page, jobId: res.jobId });
      continue;
    }
    if (m6DirectAcked_(res)) ackPage(page, res.insertadas);
    else failedPages += 1;
  }

  // Drain de confirmación (sólo modo intake). Ver "POR QUÉ el drain va al
  // final del tick y no por página".
  var remaining = pendingJobs;
  var drainStart = Date.now();
  var roundsLeft = M6_DEFAULTS.STATUS_POLL_ATTEMPTS;
  while (remaining.length > 0 && roundsLeft > 0 && Date.now() - drainStart < M6_DEFAULTS.STATUS_DRAIN_DEADLINE_MS) {
    var stillPending = [];
    for (var q = 0; q < remaining.length; q += 1) {
      var item = remaining[q];
      var job = m6JobStatus_(cfg, item.jobId);
      if (!job.known) {
        // No se pudo leer el estado (404 después de una purga, red caída): se
        // trata como NO confirmado. Nada se pierde — la página se reintenta.
        stillPending.push(item);
        continue;
      }
      if (job.status === "pending" || job.status === "running") {
        stillPending.push(item);
        continue;
      }
      // Estado terminal: `done` consume, `error` no. Las colisiones sin
      // reasignar tampoco consumed: sin slot libre la fila no entró.
      if (m6PageAcked_(job)) {
        ackPage(item.page, 0);
      } else {
        failedPages += 1;
        console.log(
          "[m6-push] page job " + String(item.jobId).slice(0, 8) +
            " status=" + job.status + " — NO ack, se reintenta el próximo tick.",
        );
      }
    }
    remaining = stillPending;
    if (remaining.length === 0) break;
    roundsLeft -= 1;
    if (roundsLeft > 0 && Date.now() - drainStart < M6_DEFAULTS.STATUS_DRAIN_DEADLINE_MS) {
      Utilities.sleep(M6_DEFAULTS.STATUS_POLL_INTERVAL_MS);
    }
  }
  if (remaining.length > 0) {
    console.log(
      "[m6-push] " + remaining.length + "/" + pendingJobs.length +
        " page(s) encoladas siguen sin estado terminal tras " + M6_DEFAULTS.STATUS_POLL_ATTEMPTS +
        " rondas — claves SIN guardar, se reintentan el próximo tick.",
    );
  }

  // Guardado final con las claves YA CONFIRMADAS. Las páginas encoladas sin
  // estado terminal (o con colisiones sin reasignar) dejan sus claves fuera a
  // propósito: el próximo tick las reintenta byte-idénticas y el server dedupea.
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
    // URL base del intake (sin /status?id=): la respuesta 202 trae el id del
    // job y el ACK condicional lo consulta acá. El server expone
    // GET <base>/status?id=<jobId> en el mismo host que acepta el POST.
    statusBase: m6StatusBase_(url),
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
 * Groups changed rows into POST pages BY COUNT (chunked to `batchSize`),
 * ordered by mirror row number but WITHOUT requiring contiguity.
 *
 * POR QUÉ (el incidente del 2026-10-01): el server derivaba el slot físico
 * (`sort_order`) del OFFSET de página (`desdeFila + index`), así que las
 * páginas tenían que ser tramos CONTIGUOS del espejo. Con las filas trabajadas
 * dispersas entre 10k (muchas separadas por `omitted` o por filtradas), 3.239
 * filas salían en ~1.098 páginas — muchas de una sola fila — y cada página era
 * un job en la cola: ~1.800 recomputes/día y 1h45m entre el trabajo real y lo
 * que la UI veía.
 *
 * Ahora cada fila viaja con `fila` = su número real del espejo, y el server lo
 * usa como `sort_order`. Con la identidad POR FILA el rango de la página deja
 * de ser una restricción: `desdeFila`/`hastaFila` quedan como min/max
 * informativos. Con el mismo fixture el número de páginas cae de ~1.098 a 4.
 *
 * Intra-page origin dupes (same mail|day|product|site|result twice, i.e. the
 * origin exported the same physical row twice) keep the FIRST only — the same
 * "solo se trabaja con un solo id" gate the server applies per request. Ya no
 * hace falta re-partir la página al partir la contigüidad: el `fila` explícito
 * habilita páginas deliberadamente dispersas.
 */
function m6GroupPages_(changed, batchSize) {
  var ordered = changed.slice().sort(function (a, b) { return a.n - b.n; });
  var cap = Math.min(Math.max(batchSize, 1), M6_DEFAULTS.MAX_BATCH_SIZE);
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
    if (kept.length > 0) pages.push(m6PageOf_(kept));
  }
  return pages;
}

/**
 * One POST page from a COUNT-based chunk (may be non-contiguous).
 * desdeFila/hastaFila = min/max of the `fila` values: informative only now
 * that every row carries its own `fila`.
 */
function m6PageOf_(rows) {
  return {
    desdeFila: rows[0].n,
    hastaFila: rows[rows.length - 1].n,
    rows: rows,
    filas: rows.map(function (r) { return r.body; }),
  };
}

/**
 * Status endpoint of the intake, derived from the push URL:
 * https://host/ingest/sheets -> https://host/ingest/status
 * Keeps the ACK path in lockstep with the POST URL (same host + same secret),
 * so a 202 can always be resolved to its terminal status.
 */
function m6StatusBase_(pushUrl) {
  var trimmed = String(pushUrl == null ? "" : pushUrl).trim();
  var cut = trimmed.lastIndexOf("/");
  if (cut <= 0) return trimmed;
  return trimmed.slice(0, cut);
}

/**
 * Reads the terminal/non-terminal state of one enqueued job.
 * Never throws: an unreadable status means "not confirmed", so the page retries.
 */
function m6JobStatus_(cfg, jobId) {
  var response;
  try {
    response = UrlFetchApp.fetch(cfg.statusBase + "/status?id=" + encodeURIComponent(jobId), {
      method: "get",
      headers: { "x-ingest-secret": cfg.secret, "ngrok-skip-browser-warning": "true" },
      muteHttpExceptions: true,
    });
  } catch (err) {
    console.log("[m6-push] status GET failed (network): " + (err && err.message ? err.message : err));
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
 * ¿El servidor consumió la página? Sólo entonces se guarda la clave.
 *
 * - Modo intake (202 + id): la confirmación es el estado TERMINAL `done`. Un
 *   `error` NO ack: la página se reintenta el próximo tick.
 * - Colisiones: si el `result` reporta `colisiones` sin `slotsReasignados`
 *   suficiente, alguna fila NO entró (el servidor no encontró slot libre) y no
 *   se puede dar por consumida → NO ack, se reintenta.
 * - Modo directo (200 + ok): idem con las contadoras del body.
 */
function m6PageAcked_(job) {
  if (!job.known || job.status !== "done") return false;
  var text = String(job.result == null ? "" : job.result);
  var colMatch = text.match(/(\d+)\s*colisiones/);
  if (!colMatch) return true;
  var colisiones = Number(colMatch[1]) || 0;
  if (colisiones === 0) return true;
  // El log del server arma el texto como "N colisiones (+M reasignadas)".
  var reasMatch = text.match(/\+\s*(\d+)\s*reasignad/);
  var reasignados = reasMatch ? Number(reasMatch[1]) || 0 : 0;
  if (reasignados < colisiones) {
    console.log(
      "[m6-push] job consumió la página con " + colisiones +
        " colisiones y sólo " + reasignados + " reasignadas — NO ack (se reintenta).",
    );
    return false;
  }
  return true;
}

/** The server reported the whole batch as consumed (modo directo, 200 + ok). */
function m6DirectAcked_(res) {
  if (!res || !res.ok) return false;
  var colisiones = Number(res.colisiones) || 0;
  if (colisiones === 0) return true;
  var reasignados = Number(res.slotsReasignados) || 0;
  if (reasignados < colisiones) {
    console.log(
      "[m6-push] página con " + colisiones + " colisiones y sólo " + reasignados +
        " reasignadas — NO ack (se reintenta).",
    );
    return false;
  }
  return true;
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
    var body = {
      mail: mailRaw,
      inicio: inicio,
      fin: fin,
      // `fila` = número real de fila del espejo (1-based, encabezado incluido).
      // El server lo usa como `sort_order`, así que páginas NO contiguas
      // conservan el slot correcto. Es el campo que desbloquea el paging por
      // cantidad en `m6GroupPages_` (ver WHY mirror-row slots al final).
      fila: r + 1,
      extras: extras,
    };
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

/** Sheets serial (days since 1899-12-30, may carry a time fraction) -> wall parts, or null. */
function m6SerialParts_(value) {
  var s = typeof value === "number" ? String(value) : String(value == null ? "" : value).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  var num = parseFloat(s);
  if (!isFinite(num) || num <= 0) return null;
  var days = Math.floor(num);
  var secs = Math.round((num - days) * 86400);
  if (secs >= 86400) { days += 1; secs = 0; }
  var d = new Date(Date.UTC(1899, 11, 30) + days * 86400 * 1000);
  return {
    y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(),
    h: Math.floor(secs / 3600), mi: Math.floor((secs % 3600) / 60), s: secs % 60,
  };
}

/** Any Sheets/CSV day value -> "YYYY-MM-DD" (Date objects, serials, ISO, dd/mm/yyyy). */
function m6FmtDay_(value) {
  if (value == null || value === "") return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return "";
    return m6Pad_(value.getFullYear()) + "-" + m6Pad_(value.getMonth() + 1) + "-" + m6Pad_(value.getDate());
  }
  var serial = m6SerialParts_(value);
  if (serial) {
    return serial.y + "-" + m6Pad_(serial.mo) + "-" + m6Pad_(serial.d);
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
  var serial = m6SerialParts_(value);
  if (serial) {
    return serial.y + "-" + m6Pad_(serial.mo) + "-" + m6Pad_(serial.d) + " " + m6Pad_(serial.h) + ":" + m6Pad_(serial.mi) + ":" + m6Pad_(serial.s);
  }
  var s = String(value).trim();
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})/);
  if (m) {
    return m[1] + "-" + m6Pad_(m[2]) + "-" + m6Pad_(m[3]) + " " + m6Pad_(m[4]) + ":" + m[5] + ":" + m[6];
  }
  var eu = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2}):(\d{2})/);
  if (eu) {
    return eu[3] + "-" + m6Pad_(eu[2]) + "-" + m6Pad_(eu[1]) + " " + m6Pad_(eu[4]) + ":" + eu[5] + ":" + eu[6];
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
 * write. This is the ONLY write this script ever does besides the mirror copy
 * itself (which only this file's copy step performs).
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
    return { status: 0, ok: false, enqueued: false, insertadas: 0 };
  }
  var status = response.getResponseCode();
  var text = "";
  try { text = response.getContentText(); } catch (err) { text = ""; }
  var parsed = null;
  try { parsed = JSON.parse(text); } catch (err) { parsed = null; }
  // Never log the payload secret or full bodies — counts only.
  //
  // Modo intake: 202 {ok, id, status:"pending"} = ENCOLADO, todavía NO
  // consumido. Se devuelve `enqueued` con el id y la página queda pendiente
  // de confirmación: las claves NO se guardan hasta ver `done` en
  // /status (ver `m6JobStatus_` + `m6PageAcked_`). Antes el 202 ackeyaba la
  // página y una fila descartada en el server quedaba marcada como enviada
  // para siempre — la pérdida silenciosa del incidente.
  if (status === 202 && parsed && parsed.ok === true && parsed.id) {
    return {
      status: status,
      ok: false, // aún no consumido
      enqueued: true,
      jobId: String(parsed.id),
      insertadas: 0,
    };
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
  console.log("[m6-push] POST rejected http=" + status + " body=" + String(text).slice(0, 300));
  return { status: status, ok: false, enqueued: false, insertadas: 0 };
}

/**
 * WHY mirror-row slots (read before "simplifying" el `fila`):
 * - `task_sheet_rows` tiene UNIQUEs posicionales (migraciones 030 sin result,
 *   041 con result): el slot físico de la fila es (member, date, sort_order) y
 *   antes un slot ocupado se perdía en silencio (INSERT OR IGNORE). La vía CSV
 *   deriva ese slot de la POSICIÓN de la fila, así que el push tiene que hacer
 *   lo mismo: slot = nº de fila del espejo (header = 1, primera fila = 2).
 * - CÓMO viaja hoy: cada fila lleva su `fila` explícita y el server la usa como
 *   `sort_order`. Eso es lo que habilita páginas NO contiguas (el rango de la
 *   página dejó de ser la fuente del slot). Sin `fila` el server mantiene el
 *   legacy `desdeFila + index`, que sólo es correcto en páginas contiguas.
 * - Determinismo: la identidad de una fila es (fila real + contenido), no su
 *   posición en la página. Reenviar las MISMAS filas produce el mismo `fila` y
 *   el mismo contenido → mismo insert (idempotente). Editar una fila en su
 *   lugar sigue siendo append-only: la fila vieja no se actualiza ni se borra.
 * - SÍ se pueden mandar filas dispersas: la identidad pasa a ser la fila real
 *   del espejo. Si el servidor detecta el slot ocupado con OTRO contenido, lo
 *   REASIGNA y lo reporta en `colisiones`/`slotsReasignados` (ya no se pierde
 *   nada). Cuando esa reasignación no alcanza, el script NO ackea la página y
 *   la reintenta — antes esas filas quedaban marcadas como enviadas para
 *   siempre, que es la pérdida silenciosa del incidente del 2026-10-01.
 * - Lo que sigue PROHIBIDO: mandar una fila sin `fila` en una página no
 *   contigua. Sin `fila` el slot cae al offset (`desdeFila + index`) y dos
 *   páginas dispersas calcularían slots que no son los del espejo.
 *
 * POR QUÉ el drain de confirmación va AL FINAL del tick y no por página:
 * - Serializar (esperar `done` de la página N antes de POSTear la N+1) mide el
 *   peor caso: Σ(espera por página). Con el worker drainando FIFO por planilla,
 *   la página N+1 ni siquiera está encolada mientras esperamos la N.
 * - Con el drain al final, los POST salen seguidos y el worker procesa toda la
 *   tanda; cuando empezamos a preguntar, la mayoría ya está terminal y cada
 *   ronda resuelve varias páginas con 1 GET cada una.
 * - Coste medido con el fixture de 10k: 4 páginas → 4 POSTs + 1 ronda de 4 GETs
 *   (~1-2s). Contra el viejo modelo fragmentado (1.098 páginas) esto además es
 *   la diferencia entre 1 job y 1.098 por tick.
 * - Lo que NO se pierde por esperar: la clave nunca se guarda antes del `done`,
 *   y un reenvío es byte-idéntico (mismo `fila`, mismo contenido) → 0 inserts.
 *
 * COSTO DEL TICK (medido con el fixture de 10k que usan los tests):
 * - El clear+copy completo del espejo es lo dominante: ~200k celdas leídas
 *   (getDataRange) + ~200k escritas en lotes de 5000, más los `sleep(500)`.
 * - El diff es barato: 10k comparaciones de clave en memoria (~10 ms).
 * - El SHA-256 de las 10k filas NO se optimiza: la clave de contenido ya es el
 *   gate previo (sólo se hashea lo que sobrevivió a todos los filtros), y
 *   hashear menos exigiría cambiar el esquema de `_push_state`, que es lo que
 *   garantiza el diff byte-idéntico. No se toca.
 */
