/**
 * Restore a SQLite .sql dump (Python sqlite3 iterdump format) into Turso Cloud
 * WITHOUT Turso CLI — uses only @libsql/client over Hrana HTTP.
 *
 * Usage (Windows PowerShell 5.1):
 *   # Count only, no writes, no credentials needed:
 *   node scripts/restore-turso-backup.mjs .\backup.sql --dry-run
 *
 *   # Print resolved parents-first table order only (no writes, no creds):
 *   node scripts/restore-turso-backup.mjs .\backup.sql --order-only
 *
 *   # Real restore (writes). Credentials ONLY via env vars, never hardcoded:
 *   $env:RESTORE_URL = "libsql://<db>.turso.io"
 *   $env:RESTORE_TOKEN = "<token>"
 *   node scripts/restore-turso-backup.mjs .\backup.sql
 *
 * Input format: Python `iterdump()` output — BEGIN TRANSACTION; + CREATE TABLE
 * + INSERT INTO ...; + COMMIT; — one statement terminated by `;\n`.
 * Comments (`-- ...`) and tx-control statements are skipped for execution
 * (libsql `batch()` is already atomic).
 */

import fs from "node:fs";
import readline from "node:readline";
import { createClient } from "@libsql/client";

const BATCH_SIZE = 50;
// DDL is executed one statement per batch so a failing CREATE reports its
// own table instead of failing an opaque 50-statement batch.
const DDL_BATCH_SIZE = 1;
// Bound the forward-FK retry loop for CREATE TABLE (child defined before
// parent in iterdump order, e.g. attendance REFERENCES members).
const MAX_SCHEMA_PASSES = 70;
const TX_CONTROL_RE = /^(BEGIN(\s+TRANSACTION)?|COMMIT|ROLLBACK|END)\s*;?\s*$/i;
const PRAGMA_RE = /^PRAGMA\s/i;
const CREATE_TABLE_RE = /^CREATE\s+TABLE\b/i;
const CREATE_INDEX_RE = /^CREATE\s+(UNIQUE\s+)?INDEX\b/i;

function parseArgs(argv) {
  const args = argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const orderOnly = args.includes("--order-only");
  const file = args.find((a) => a !== "--dry-run" && a !== "--order-only" && !a.startsWith("--"));
  return { dryRun, orderOnly, file: file ?? "backup.sql" };
}

function isCommentOrEmpty(statement) {
  const t = statement.trim();
  if (t === "") return true;
  if (t.startsWith("--")) return true;
  if (t.startsWith("/*")) return true;
  return false;
}

/**
 * True when `buffer` ends with a `;` terminator OUTSIDE string literals.
 * iterdump emits one statement per `;\n`, but TEXT values can embed newlines
 * and `;` (e.g. task_bank row at file lines ~113732-113736 splits across 5
 * lines with `...podes;` inside quotes). A naive `line.endsWith(";")` cuts
 * that INSERT in two (one truncated INSERT + one `1. Scrollear...` fragment).
 * Tracks `'...'` (with `''` escape) and `"..."` (with `""` escape); the final
 * `;` only terminates when outside both and followed by whitespace only.
 */
function endsWithTerminatorOutsideQuotes(buffer) {
  let inSingle = false;
  let inDouble = false;
  let lastTerminator = -1;
  for (let i = 0; i < buffer.length; i++) {
    const c = buffer[i];
    if (inSingle) {
      if (c === "'") {
        if (buffer[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (c === '"') {
        if (buffer[i + 1] === '"') i += 1;
        else inDouble = false;
      }
      continue;
    }
    if (c === "'") inSingle = true;
    else if (c === '"') inDouble = true;
    else if (c === ";") lastTerminator = i;
  }
  if (lastTerminator === -1) return false;
  return buffer.slice(lastTerminator + 1).trim() === "";
}

/**
 * Stream the dump, grouping lines into statements terminated by `;` outside
 * quotes. Returns { statements, skippedComments, skippedTx, skippedPragma }.
 * Never loads the whole file into memory.
 */
async function collectStatements(filePath) {
  const statements = [];
  let skippedComments = 0;
  let skippedTx = 0;
  let skippedPragma = 0;
  let buffer = "";

  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    const trimmedLine = line.trim();
    // Skip pure comment / empty lines ONLY between statements. Inside a
    // multiline statement (buffer non-empty) the line may be a TEXT
    // continuation, so preserve it verbatim instead of dropping it.
    if (trimmedLine === "" || trimmedLine.startsWith("--")) {
      if (buffer.trim() === "") {
        if (trimmedLine !== "") skippedComments += 1;
        continue;
      }
      buffer += line + "\n";
      continue;
    }
    buffer += line + "\n";
    // Statement boundary: terminator `;` outside quotes (covers `;\n`).
    if (endsWithTerminatorOutsideQuotes(buffer)) {
      const stmt = buffer.trim();
      buffer = "";
      if (isCommentOrEmpty(stmt)) {
        skippedComments += 1;
        continue;
      }
      if (TX_CONTROL_RE.test(stmt)) {
        skippedTx += 1;
        continue;
      }
      if (PRAGMA_RE.test(stmt)) {
        skippedPragma += 1;
        continue;
      }
      statements.push(stmt);
    }
  }

  const tail = buffer.trim();
  if (tail !== "") {
    if (isCommentOrEmpty(tail)) skippedComments += 1;
    else if (TX_CONTROL_RE.test(tail)) skippedTx += 1;
    else if (PRAGMA_RE.test(tail)) skippedPragma += 1;
    else statements.push(tail);
  }

  return { statements, skippedComments, skippedTx, skippedPragma };
}

function tableNameOfCreate(sql) {
  const m = sql.match(/^CREATE\s+TABLE\s+(?:TEMP(?:ORARY)?\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]+?)\s*\(/i);
  if (!m) return "(unknown table)";
  const parts = [...m[1].matchAll(/"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([\w-]+)/g)].map(
    (x) => x[1] ?? x[2] ?? x[3] ?? x[4]
  );
  if (parts.length === 0) return "(unknown table)";
  // Schema-qualified (main.members, "main"."members") → last part is the table.
  return parts[parts.length - 1];
}

/** Last identifier part of a possibly schema-qualified/quoted table ref. */
function normalizeTableRef(raw) {
  const parts = [...raw.matchAll(/"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([\w-]+)/g)].map(
    (x) => x[1] ?? x[2] ?? x[3] ?? x[4]
  );
  if (parts.length === 0) return null;
  return parts[parts.length - 1];
}

/** Remove '...' literals (with '' escape) so REFERENCES inside defaults is ignored. */
function stripSingleQuoted(sql) {
  return sql.replace(/'(?:''|[^'])*'/g, "''");
}

/**
 * Parent tables referenced by a CREATE TABLE via inline
 * `col ... REFERENCES parent [(cols)]` or table-level
 * `FOREIGN KEY (...) REFERENCES parent [(cols)]`.
 * Handles quoted ("members", [members], `members`) and
 * schema-qualified (main.members, "main"."members") refs.
 */
function parseCreateFkParents(sql) {
  const clean = stripSingleQuoted(sql);
  const parents = [];
  const re =
    /REFERENCES\s+((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w-]+)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w-]+))?)/gi;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const name = normalizeTableRef(m[1]);
    if (name) parents.push(name);
  }
  return [...new Set(parents)];
}

/** Target table of INSERT/REPLACE/UPDATE/DELETE (null when unparsable). */
function tableNameOfDml(sql) {
  const m = sql.match(
    /^(?:INSERT\s+(?:OR\s+(?:REPLACE|IGNORE|ABORT|FAIL|ROLLBACK)\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+/i
  );
  if (!m) return null;
  const rest = sql.slice(m[0].length).trim();
  const tm = rest.match(
    /^((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w-]+)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w-]+))?)/
  );
  if (!tm) return null;
  return normalizeTableRef(tm[1]);
}

/**
 * Kahn topological sort, parents-first. Deterministic: ties broken by file
 * order (index in createTables). Self-references and refs to unknown tables
 * are ignored. Cycles: remaining nodes appended in file order + warning.
 * Returns { order, warnings } where order holds display names.
 */
function resolveTableOrder(createTables) {
  const nodes = createTables.map((sql, idx) => ({
    display: tableNameOfCreate(sql),
    idx,
  }));
  const keyOf = (display) => display.toLowerCase();
  const byKey = new Map();
  for (const n of nodes) {
    const k = keyOf(n.display);
    if (!byKey.has(k)) byKey.set(k, { display: n.display, idx: n.idx, parents: new Set(), children: [] });
  }
  for (let i = 0; i < createTables.length; i++) {
    const childKey = keyOf(nodes[i].display);
    const child = byKey.get(childKey);
    for (const p of parseCreateFkParents(createTables[i])) {
      const pk = p.toLowerCase();
      if (pk === childKey) continue; // self-FK imposes no order
      if (!byKey.has(pk)) continue; // external/unknown table
      child.parents.add(pk);
    }
  }
  for (const [ck, node] of byKey) {
    for (const pk of node.parents) {
      byKey.get(pk).children.push(ck);
    }
  }
  const remaining = new Map([...byKey].map(([k, v]) => [k, v.parents.size]));
  let queue = [...byKey.entries()]
    .filter(([, v]) => v.parents.size === 0)
    .sort((a, b) => a[1].idx - b[1].idx)
    .map(([k]) => k);
  const orderKeys = [];
  while (queue.length > 0) {
    const k = queue.shift();
    orderKeys.push(k);
    for (const childKey of byKey.get(k).children) {
      const left = remaining.get(childKey) - 1;
      remaining.set(childKey, left);
      if (left === 0) queue.push(childKey);
    }
    queue.sort((a, b) => byKey.get(a).idx - byKey.get(b).idx);
  }
  const warnings = [];
  if (orderKeys.length < byKey.size) {
    const inOrder = new Set(orderKeys);
    const cyclic = [...byKey.entries()]
      .filter(([k]) => !inOrder.has(k))
      .sort((a, b) => a[1].idx - b[1].idx)
      .map(([k]) => byKey.get(k).display);
    warnings.push(
      `FK cycle detected among ${cyclic.length} table(s): ${cyclic.join(", ")} — appended in file order`
    );
    for (const name of cyclic) orderKeys.push(name.toLowerCase());
  }
  return { order: orderKeys.map((k) => byKey.get(k).display), warnings };
}

/**
 * Group data statements per target table (file order preserved inside each
 * bucket) and emit buckets in parents-first table order. Statements with no
 * parsable target (or targeting an unknown table like sqlite_sequence) keep
 * file order at the front — they carry no FK dependency.
 */
function orderDataByFk(data, tableOrder) {
  const rank = new Map(tableOrder.map((t, i) => [t.toLowerCase(), i]));
  const buckets = new Map(); // key -> stmt[]
  const unattributed = [];
  for (const sql of data) {
    const t = tableNameOfDml(sql);
    const k = t ? t.toLowerCase() : null;
    if (!k || !rank.has(k)) {
      unattributed.push(sql);
      continue;
    }
    if (!buckets.has(k)) {
      buckets.set(k, []);
    }
    buckets.get(k).push(sql);
  }
  const orderedData = [...unattributed];
  for (const t of tableOrder) {
    const stmts = buckets.get(t.toLowerCase());
    // NOTE: never push(...stmts) — a single table can hold 100k+ INSERTs
    // (e.g. task_sheet_rows: 145k) and spreading that many call args blows
    // V8's stack ("Maximum call stack size exceeded"). Iterative push is safe.
    if (stmts) for (const s of stmts) orderedData.push(s);
  }
  return { orderedData, unattributedCount: unattributed.length };
}

/**
 * Minimal fix for iterdump order + splitter: the dump interleaves schema and
 * data per table (CREATE attendance + its INSERTs at lines 2-1713, CREATE
 * members only at line ~101076, CREATE users at ~250508), while child tables
 * hold forward FKs (attendance REFERENCES members, * REFERENCES users/people).
 * Executing in file order makes the first Hrana batch fail with
 * `no such table: main.members` on the child CREATE. Additionally one
 * task_bank INSERT spans file lines ~113732-113736 with `;` inside its TEXT
 * value, which a naive `line.endsWith(";")` split cuts in two. Fixes:
 *   grouping: terminator `;` only outside `'...'`/`"..."` quotes.
 *   execution order:
 *   phase 1: all CREATE TABLE (file order, retried for forward FKs)
 *   phase 2: data (INSERTs + other DML like DELETE FROM sqlite_sequence,
 *     topologically sorted parents-first via FK graph from CREATE TABLE;
 *     cycles appended in file order + warning, file order kept per table)
 *   phase 3: all CREATE INDEX (file order, tables already exist)
 */
function orderPhases(statements) {
  const createTables = statements.filter((s) => CREATE_TABLE_RE.test(s));
  const createIndexes = statements.filter((s) => CREATE_INDEX_RE.test(s));
  const dataFileOrder = statements.filter((s) => !CREATE_TABLE_RE.test(s) && !CREATE_INDEX_RE.test(s));
  const { order: tableOrder, warnings: orderWarnings } = resolveTableOrder(createTables);
  const { orderedData: data, unattributedCount } = orderDataByFk(dataFileOrder, tableOrder);
  return { createTables, data, createIndexes, tableOrder, orderWarnings, unattributedCount, ordered: [...createTables, ...data, ...createIndexes] };
}

async function main() {
  const { dryRun, orderOnly, file } = parseArgs(process.argv);

  if (!fs.existsSync(file)) {
    console.error(`[restore] backup file not found: ${file}`);
    console.error(`[restore] place the dump at .\\backup.sql or pass its path explicitly.`);
    process.exitCode = 2;
    return;
  }

  const { statements, skippedComments, skippedTx, skippedPragma } =
    await collectStatements(file);

  const { createTables, data, createIndexes, tableOrder, orderWarnings, unattributedCount, ordered } = orderPhases(statements);
  const creates = createTables.length + createIndexes.length;
  const inserts = statements.filter((s) => /^INSERT\s/i.test(s)).length;
  const others = statements.length - creates - inserts;

  console.log(`[restore] file: ${file}`);
  console.log(`[restore] executable statements: ${statements.length} (CREATE: ${creates}, INSERT: ${inserts}, other: ${others})`);
  console.log(`[restore] phases — schema (CREATE TABLE): ${createTables.length} stmts x batch ${DDL_BATCH_SIZE}, data: ${data.length} stmts x batch ${BATCH_SIZE}, indexes: ${createIndexes.length} stmts x batch ${BATCH_SIZE}`);
  console.log(`[restore] phased batches: ${Math.ceil(createTables.length / DDL_BATCH_SIZE) + Math.ceil(data.length / BATCH_SIZE) + Math.ceil(createIndexes.length / BATCH_SIZE)} (file-order batches would be ${Math.ceil(statements.length / BATCH_SIZE)})`);
  console.log(`[restore] skipped — comments: ${skippedComments}, tx-control: ${skippedTx}, pragma: ${skippedPragma}`);
  console.log(`[restore] execution order: schema-first, then data (FK parents-first topological), then indexes (forward-FK retry on schema)`);
  console.log(`[restore] data table order (${tableOrder.length} tables, unattributed front: ${unattributedCount}): ${tableOrder.join(" -> ")}`);
  for (const w of orderWarnings) console.log(`[restore] warning: ${w}`);

  if (orderOnly) {
    console.log("[restore] order-only: resolved table order printed above, no writes performed.");
    tableOrder.forEach((t, i) => console.log(`[restore] ${String(i + 1).padStart(3, " ")}. ${t}`));
    return;
  }

  if (dryRun) {
    console.log("[restore] dry-run: no writes performed.");
    return;
  }

  // Credentials ONLY from env vars. Never log values.
  const url = process.env.RESTORE_URL;
  const token = process.env.RESTORE_TOKEN;
  if (!url || !token) {
    console.error("[restore] missing RESTORE_URL and/or RESTORE_TOKEN env vars.");
    console.error('[restore] PowerShell: $env:RESTORE_URL = "libsql://<db>.turso.io"; $env:RESTORE_TOKEN = "<token>"');
    process.exitCode = 2;
    return;
  }
  console.log("[restore] credentials present: RESTORE_URL=yes RESTORE_TOKEN=yes");

  const client = createClient({ url, authToken: token });
  try {
    let executed = 0;
    const total = ordered.length;
    // Phase 1: schema with forward-FK retry (child CREATE before parent CREATE
    // in iterdump order defers via `no such table` instead of aborting).
    let pending = [...createTables];
    let pass = 0;
    while (pending.length > 0) {
      pass += 1;
      if (pass > MAX_SCHEMA_PASSES) {
        throw new Error(`unresolved schema dependencies after ${MAX_SCHEMA_PASSES} passes: ${pending.length} CREATE TABLE remaining (e.g. ${tableNameOfCreate(pending[0])})`);
      }
      const deferred = [];
      for (const sql of pending) {
        try {
          await client.batch([{ sql, args: [] }]);
          executed += 1;
        } catch (err) {
          if (/no such table/i.test(err?.message ?? "")) {
            deferred.push(sql);
            continue;
          }
          throw new Error(`schema failed on ${tableNameOfCreate(sql)}: ${err?.message ?? err}`);
        }
      }
      if (deferred.length === pending.length) {
        throw new Error(`schema dependency deadlock on pass ${pass}: ${deferred.length} CREATE TABLE failed with no such table (e.g. ${tableNameOfCreate(deferred[0])})`);
      }
      if (deferred.length > 0) {
        console.log(`[restore] schema pass ${pass}: ${pending.length - deferred.length} created, ${deferred.length} deferred (forward FK)`);
      }
      pending = deferred;
    }
    console.log(`[restore] progress: ${executed}/${total} (schema done)`);
    // Phase 2 + 3: data then indexes, file order, batched.
    for (const [label, stmts] of [["data", data], ["indexes", createIndexes]]) {
      for (let i = 0; i < stmts.length; i += BATCH_SIZE) {
        const slice = stmts.slice(i, i + BATCH_SIZE);
        await client.batch(slice.map((sql) => ({ sql, args: [] })));
        executed += slice.length;
        console.log(`[restore] progress: ${executed}/${total} (${label})`);
      }
    }
    console.log(`[restore] done: ${executed} statements executed.`);
  } finally {
    client.close();
  }
}

main().catch((err) => {
  console.error(`[restore] failed: ${err?.message ?? err}`);
  process.exitCode = 1;
});
