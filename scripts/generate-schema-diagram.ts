/**
 * Generates a graphical schema (ER diagrams + domain map) from a libsql/SQLite
 * database — the live Turso one or a local snapshot.
 *
 * WHY IT EXISTS
 * The tracker has ~96 tables. Reading `sqlite_master` is accurate but you cannot
 * see the shape; a hand-drawn diagram goes stale on the first migration. This
 * reads the database itself, groups tables by domain, and emits a static HTML
 * with Mermaid diagrams. Re-run it whenever the schema changes.
 *
 * USAGE
 *   npx tsx scripts/generate-schema-diagram.ts
 *   npx tsx scripts/generate-schema-diagram.ts --db=data/tracker-gk.db
 *   npx tsx scripts/generate-schema-diagram.ts --out=docs/turso-schema.html
 *   TURSO_AUTH_TOKEN=... npx tsx scripts/generate-schema-diagram.ts --db=libsql://<db>.turso.io
 *
 * It NEVER writes to the database: PRAGMA and SELECT COUNT only.
 */
import { createClient } from "@libsql/client";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

type Column = { name: string; type: string; notNull: boolean; pk: boolean };
type ForeignKey = { table: string; from: string; to: string; notNull: boolean };
type Table = { name: string; columns: Column[]; fks: ForeignKey[]; rows: number };

type Group = { key: string; title: string; description: string };

const GROUPS: Array<Group & { tables?: string[]; prefixes?: string[] }> = [
  {
    key: "auth",
    title: "Usuarios y acceso",
    description: "Login, sesiones, tokens y preferencias por usuario.",
    tables: [
      "users",
      "login_logs",
      "api_tokens",
      "api_feedback_requests",
      "notification_prefs",
      "seguimiento_prefs",
      "schema_migrations",
      "seed_runs",
    ],
  },
  {
    key: "people",
    title: "Personas y equipo",
    description: "El padrón, asistencia, licencias propias, apercibimientos y feriados.",
    tables: [
      "people",
      "members",
      "attendance",
      "attendance_justifications",
      "time_off",
      "reprimands",
      "employee_late_warning_logs",
      "employee_login_days",
      "employee_warning_meta",
      "task_groups",
      "task_group_members",
      "rpc_person_links",
      "slack_person_links",
      "slack_assign_greeted",
      "holidays",
      "holiday_removals",
      "holidays_cache_meta",
      "snippets",
      "check_ins",
    ],
  },
  {
    key: "vacations",
    title: "Vacaciones",
    description: "Solicitudes por miembro y por supervisor, con sus bloques de 7 días.",
    prefixes: ["vacation_"],
  },
  {
    key: "peopleforce",
    title: "PeopleForce",
    description: "Espejo de licencias externas y su sincronización.",
    prefixes: ["peopleforce_"],
  },
  {
    key: "meetings",
    title: "Reuniones",
    description: "Eventos de Google Calendar por persona y por día.",
    tables: ["person_meetings"],
  },
  {
    key: "tasks",
    title: "Tareas y planillas",
    description: "El núcleo del tracker: tareas, filas de planilla, agregados e ingesta.",
    tables: [
      "tasks",
      "task_bank",
      "task_assignments",
      "task_sheet_members",
      "task_sheet_rows",
      "task_sheet_derived",
      "task_goals",
      "task_daily_stats",
      "task_day_first_rows",
      "task_hourly_starts",
      "task_open_events",
      "task_progress",
      "task_recompute_queue",
      "ingest_jobs",
    ],
  },
  {
    key: "tracking",
    title: "Tracking y evaluaciones",
    description: "Registros de seguimiento y evaluaciones de desempeño.",
    prefixes: ["tracking_"],
  },
  {
    key: "platform",
    title: "Plataforma e iniciativas",
    description: "Entregas de la plataforma, baches y su proyección diaria.",
    tables: ["initiatives", "gap_justifications", "gap_excess_buckets"],
    prefixes: ["initiative_"],
  },
  {
    key: "captcha",
    title: "Captcha",
    description: "Tareas capturadas, estado del sync y el bot de Slack.",
    prefixes: ["captcha_"],
  },
  {
    key: "wordle",
    title: "Wordle",
    description: "Jugadores, partidas, intentos, palabras y liga.",
    tables: ["players", "plays", "attempts", "events", "daily_words", "league_meta", "hints"],
  },
  {
    key: "slack",
    title: "Slack y guardias",
    description: "Notificaciones, partes diarios y el circuito de guardias de fin de semana.",
    tables: ["notifications", "daily_guardia_posts", "daily_guardia_fun_facts"],
    prefixes: ["weekend_"],
  },
  {
    key: "manual",
    title: "Cargas manuales",
    description: "Perfiles y outbox de cargas de tareas hechas a mano.",
    prefixes: ["manual_"],
  },
];

const FALLBACK: Group = {
  key: "other",
  title: "Otros",
  description: "Tablas sueltas sin un dominio claro.",
};

/**
 * One or two plain sentences per table, shown in the `?` badge next to each
 * name. Written for a glance, not for a data dictionary: what it stores and
 * what it is for. A table without an entry falls back to "Sin descripción" and
 * is reported at the end of the run, so a new table cannot go silently
 * undocumented.
 */
const DESCRIPTIONS: Record<string, string> = {
  // Usuarios y acceso
  users: "Cuentas del tracker: email, rol y estado de acceso.",
  login_logs: "Cada inicio de sesión, con IP y datos del dispositivo.",
  api_tokens: "Tokens para que sistemas externos usen la API.",
  api_feedback_requests: "Pedidos de feedback que llegaron por la API.",
  notification_prefs: "Qué avisos quiere recibir cada usuario.",
  seguimiento_prefs: "Qué iniciativas sigue cada usuario en el tablero.",
  schema_migrations: "Registro de las migraciones aplicadas en Turso.",
  seed_runs: "Control de las cargas iniciales (seeds) que ya se corrieron.",

  // Personas y equipo
  people: "El padrón de personas, con su email y su calendario vinculado.",
  members: "Miembros del equipo con su célula, rol y supervisor.",
  attendance: "Asistencia diaria de cada miembro.",
  attendance_justifications: "Justificaciones de una falta o de una llegada tarde.",
  time_off: "Licencias y ausencias cargadas a mano.",
  reprimands: "Apercibimientos y sanciones.",
  employee_late_warning_logs: "Historial de avisos por llegadas tarde.",
  employee_login_days: "Días en que cada empleado se conectó.",
  employee_warning_meta: "Estado de los avisos por empleado (último enviado y similares).",
  task_groups: "Grupos de personas armados por un usuario.",
  task_group_members: "Qué personas integran cada grupo.",
  rpc_person_links: "Vínculo manual entre un usuario de la plataforma y una persona.",
  slack_person_links: "Vínculo entre un usuario de Slack y una persona.",
  slack_assign_greeted: "A quién ya se saludó por Slack en el día.",
  holidays: "Feriados del calendario argentino.",
  holiday_removals: "Feriados que se decidió no aplicar.",
  holidays_cache_meta: "Cuándo se actualizó el cache de feriados.",
  snippets: "Respuestas rápidas que usan los supervisores.",
  check_ins: "Check-ins viejos de miembros, conservados como legado.",

  // Vacaciones
  vacation_requests: "Solicitudes de vacaciones de cada miembro.",
  vacation_blocks: "Bloques de días que ocupa cada solicitud.",
  vacation_user_config: "Antigüedad y máximo de bloques por miembro.",
  vacation_supervisor_requests: "Solicitudes de vacaciones de supervisores.",
  vacation_supervisor_blocks: "Bloques de días de esas solicitudes.",
  vacation_supervisor_config: "Máximo de bloques para supervisores.",

  // PeopleForce
  peopleforce_leaves: "Licencias traídas de PeopleForce.",
  peopleforce_leave_cancellations: "Licencias que se cancelaron en PeopleForce.",
  peopleforce_unmatched: "Licencias que no se pudieron asociar a una persona.",
  peopleforce_sync_meta: "Cuándo se sincronizó PeopleForce por última vez.",

  // Reuniones
  person_meetings: "Reuniones del calendario de cada persona, por día.",

  // Tareas y planillas
  tasks: "Las tareas del tracker: título, estado, planilla y umbral de bache.",
  task_bank: "Catálogo de tareas reutilizables para asignar.",
  task_assignments: "Qué tarea se le asignó a qué persona y en qué día.",
  task_sheet_members: "Qué miembro corresponde a cada fila de la planilla.",
  task_sheet_rows: "Cada fila cruda traída de Google Sheets.",
  task_sheet_derived: "Resultado ya calculado de una planilla, para no recalcular.",
  task_goals: "Metas diarias por tarea.",
  task_daily_stats: "Totales por tarea y por día.",
  task_day_first_rows: "Primera fila de cada día, usada para calcular huecos.",
  task_hourly_starts: "Arranques por hora, para el mapa de actividad.",
  task_open_events: "Eventos de tarea abierta, todavía sin cierre.",
  task_progress: "Avance de una tarea en el día.",
  task_recompute_queue: "Cola de días que hay que recalcular.",
  ingest_jobs: "Cola de pushes de planillas que esperan procesarse.",

  // Tracking y evaluaciones
  tracking_records: "Registros de seguimiento de personas.",
  tracking_tasks: "Tareas de seguimiento.",
  tracking_evaluations: "Evaluaciones de desempeño.",

  // Plataforma e iniciativas
  initiatives: "Las iniciativas de la plataforma que se sincronizan.",
  initiative_deliveries: "Cada entrega traída de la plataforma: una por tarea completada.",
  initiative_delivery_daily: "Totales de entregas por día, iniciativa y usuario.",
  initiative_delivery_daily_meta: "Qué días ya se agregaron al total diario.",
  initiative_delivery_hourly: "Entregas agrupadas por hora.",
  initiative_delivery_projection: "Proyección que usa el tablero de seguimiento.",
  initiative_delivery_projection_dirty: "Días marcados para recalcular la proyección.",
  initiative_user_metrics: "Métricas por usuario y por iniciativa.",
  initiative_user_time_days: "Tiempo neto y efectivo por usuario y día.",
  initiative_daily_gap_stats: "Estadísticas de baches por iniciativa y día.",
  gap_justifications: "Justificaciones de los baches detectados.",
  gap_excess_buckets: "Excesos de bache agrupados en cubetas.",

  // Captcha
  captcha_tasks: "Captchas completados, traídos de la plataforma externa.",
  captcha_sync_state: "Cookies y estado del sync de captchas por día.",
  captcha_bot_config: "Configuración del bot de captcha.",
  captcha_bot_messages: "Mensajes que publica el bot.",
  captcha_bot_templates: "Plantillas de esos mensajes.",
  captcha_email_links: "Vínculos entre emails y captchas.",

  // Wordle
  players: "Jugadores del wordle.",
  plays: "Partidas jugadas.",
  attempts: "Intentos de cada partida.",
  events: "Eventos del juego que alimentan la liga.",
  daily_words: "La palabra del día.",
  league_meta: "Estado de la liga.",
  hints: "Pistas usadas o disponibles.",

  // Slack y guardias
  notifications: "Avisos enviados, para no repetirlos.",
  daily_guardia_posts: "Partes diarios de guardia publicados.",
  daily_guardia_fun_facts: "Datos curiosos que acompañan el parte.",
  weekend_polls: "Encuestas de guardia del fin de semana.",
  weekend_poll_reactions: "Reacciones a esas encuestas.",
  weekend_assignments: "Guardias asignadas.",
  weekend_board_state: "Estado del tablero de guardias.",
  weekend_channels: "Canales de Slack que se usan.",
  weekend_drafts: "Borradores del tablero.",
  weekend_manual_candidates: "Candidatos cargados a mano.",
  weekend_quotas: "Cupos por célula.",
  weekend_sync_requests: "Pedidos de sincronización de guardias.",

  // Cargas manuales
  manual_load_profiles: "Perfiles con los datos que se cargan a mano.",
  manual_task_loads: "Cargas manuales de tareas, con su estado de envío.",

  // Otros
  boards: "Pizarras de Excalidraw guardadas.",
  feedback: "Feedback viejo, ya migrado a tracking_records.",
};

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((entry) => entry.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

/** Mermaid ER attribute types are a single token. */
function sqlTypeToMermaid(type: string): string {
  const t = type.toUpperCase().replace(/\(.*/, "").trim();
  if (t.includes("INT")) return "int";
  if (t.includes("CHAR") || t.includes("TEXT") || t.includes("CLOB")) return "text";
  if (t.includes("REAL") || t.includes("FLOA") || t.includes("DOUB")) return "real";
  if (t.includes("BLOB")) return "blob";
  if (t.includes("BOOL")) return "bool";
  if (t.includes("DATE") || t.includes("TIME")) return "datetime";
  if (t.includes("NUM") || t.includes("DEC")) return "numeric";
  return "text";
}

function safeName(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, "_");
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function groupFor(table: string): Group {
  for (const group of GROUPS) {
    if (group.tables?.includes(table)) return group;
    if (group.prefixes?.some((prefix) => table.startsWith(prefix))) return group;
  }
  return FALLBACK;
}

async function loadTables(dbUrl: string): Promise<{ tables: Table[]; groups: Map<string, Group> }> {
  // A remote Turso URL needs the token; a local file ignores it.
  const client = createClient({ url: dbUrl, authToken: process.env.TURSO_AUTH_TOKEN });
  try {
    const listed = await client.execute(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    );
    const names = listed.rows
      .map((row) => String(row.name))
      .filter((name) => !/_bak_\d+$/.test(name));

    const tables: Table[] = [];
    const groups = new Map<string, Group>();
    for (const name of names) {
      const info = await client.execute(`PRAGMA table_info("${name}")`);
      const fkRows = await client.execute(`PRAGMA foreign_key_list("${name}")`);
      const counted = await client.execute(`SELECT COUNT(*) AS n FROM "${name}"`);
      const columns: Column[] = info.rows.map((row) => ({
        name: String(row.name),
        type: String(row.type ?? ""),
        notNull: Number(row.notnull ?? 0) === 1,
        pk: Number(row.pk ?? 0) > 0,
      }));
      const fkByName = new Map(columns.map((column) => [column.name, column]));
      const fks: ForeignKey[] = fkRows.rows.map((row) => {
        const from = String(row.from);
        return {
          table: String(row.table),
          from,
          to: String(row.to ?? "id"),
          notNull: fkByName.get(from)?.notNull ?? false,
        };
      });
      tables.push({
        name,
        columns,
        fks,
        rows: Number((counted.rows[0] as { n?: unknown } | undefined)?.n ?? 0),
      });
      groups.set(name, groupFor(name));
    }
    return { tables, groups };
  } finally {
    client.close();
  }
}

function renderEr(tables: Table[]): string {
  const names = new Set(tables.map((table) => table.name));
  const lines: string[] = ["erDiagram"];
  for (const table of tables) {
    lines.push(`  ${safeName(table.name)} {`);
    for (const column of table.columns) {
      const markers = [column.pk ? "PK" : null, table.fks.some((fk) => fk.from === column.name) ? "FK" : null]
        .filter(Boolean)
        .join(", ");
      lines.push(
        `    ${sqlTypeToMermaid(column.type)} ${safeName(column.name)}${markers ? ` ${markers}` : ""}`,
      );
    }
    lines.push("  }");
  }
  for (const table of tables) {
    for (const fk of table.fks) {
      if (!names.has(fk.table)) continue;
      const parent = fk.notNull ? "||" : "|o";
      lines.push(`  ${safeName(fk.table)} ${parent}--o{ ${safeName(table.name)} : "${safeName(fk.from)}"`);
    }
  }
  return lines.join("\n");
}

function formatNumber(value: number): string {
  return value.toLocaleString("es-AR");
}

async function main(): Promise<void> {
  const dbUrl = arg("db", `file:${resolve(process.cwd(), "data/tracker-gk.db")}`);
  const out = arg("out", resolve(process.cwd(), "docs/turso-schema.html"));
  const { tables, groups } = await loadTables(dbUrl);

  const byGroup = new Map<string, Table[]>();
  for (const table of tables) {
    const group = groups.get(table.name)!;
    const list = byGroup.get(group.key) ?? [];
    list.push(table);
    byGroup.set(group.key, list);
  }
  const orderedGroups = [...GROUPS, FALLBACK].filter((group) => (byGroup.get(group.key)?.length ?? 0) > 0);

  // Cross-domain edges, aggregated: how many FKs go from one domain to another.
  const groupByTable = new Map(tables.map((table) => [table.name, groups.get(table.name)!.key]));
  const edges = new Map<string, { from: string; to: string; count: number }>();
  for (const table of tables) {
    const fromKey = groupByTable.get(table.name)!;
    for (const fk of table.fks) {
      const toKey = groupByTable.get(fk.table);
      if (!toKey || toKey === fromKey) continue;
      const id = `${fromKey}->${toKey}`;
      const edge = edges.get(id) ?? { from: fromKey, to: toKey, count: 0 };
      edge.count += 1;
      edges.set(id, edge);
    }
  }

  const totalRows = tables.reduce((sum, table) => sum + table.rows, 0);
  const totalFks = tables.reduce((sum, table) => sum + table.fks.length, 0);
  const generatedAt = new Date().toISOString().slice(0, 10);

  const summaryRows = orderedGroups
    .map((group) => {
      const list = byGroup.get(group.key)!;
      const rows = list.reduce((sum, table) => sum + table.rows, 0);
      return `<tr><td><a href="#${group.key}">${escapeHtml(group.title)}</a></td><td>${list.length}</td><td>${formatNumber(rows)}</td></tr>`;
    })
    .join("\n          ");

  const overview = [
    "flowchart LR",
    ...orderedGroups.map(
      (group) =>
        `  ${group.key}["${escapeHtml(group.title)}<br/>${byGroup.get(group.key)!.length} tablas"]`,
    ),
    ...[...edges.values()].map(
      (edge) => `  ${edge.from} -->|"${edge.count} FK"| ${edge.to}`,
    ),
  ].join("\n");

  const sections = orderedGroups
    .map((group) => {
      const list = byGroup.get(group.key)!;
      const external = new Map<string, string[]>();
      for (const table of list) {
        for (const fk of table.fks) {
          if (groupByTable.get(fk.table) === group.key) continue;
          const list2 = external.get(table.name) ?? [];
          list2.push(`${fk.from} → ${fk.table}.${fk.to}`);
          external.set(table.name, list2);
        }
      }
      const externalNotes =
        external.size === 0
          ? `<p class="sub">Sin referencias fuera del grupo.</p>`
          : `<p class="sub">Referencias fuera del grupo: ${[...external.entries()]
              .map(([table, refs]) => `<code>${escapeHtml(table)}</code> (${refs.map(escapeHtml).join(", ")})`)
              .join(" · ")}</p>`;

      const tableRows = list
        .map((table) => {
          const description = DESCRIPTIONS[table.name] ?? "Sin descripción.";
          const tip = escapeHtml(description);
          return `<tr><td><code>${escapeHtml(table.name)}</code> <span class="help" tabindex="0" role="note" aria-label="${tip}" data-tip="${tip}">?</span></td><td>${table.columns.length}</td><td>${table.fks.length}</td><td>${formatNumber(table.rows)}</td></tr>`;
        })
        .join("\n              ");

      return `
      <h2 id="${group.key}">${escapeHtml(group.title)} <span class="pill">${list.length} tablas</span></h2>
      <p>${escapeHtml(group.description)}</p>
      <div class="diagram">
        <div class="tools">
          <button type="button" data-action="fit">Ajustar</button>
          <button type="button" data-action="fullscreen">Pantalla completa</button>
        </div>
        <pre class="mermaid">
${renderEr(list)}
        </pre>
      </div>
      ${externalNotes}
      <table>
        <thead><tr><th>Tabla</th><th>Columnas</th><th>FK</th><th>Filas</th></tr></thead>
        <tbody>
              ${tableRows}
        </tbody>
      </table>`;
    })
    .join("\n");

  const html = `<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Schema de Turso · ${tables.length} tablas</title>
    <style>
      :root { color-scheme: light; --ink:#111827; --muted:#6b7280; --line:#e5e7eb; --soft:#f9fafb; --accent:#0f766e; }
      * { box-sizing: border-box; }
      body { margin:0; background:#fff; color:var(--ink); font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif; }
      main { max-width:1180px; margin:0 auto; padding:48px 28px 96px; }
      header { border-bottom:1px solid var(--line); padding-bottom:22px; margin-bottom:28px; }
      h1 { font-size:28px; letter-spacing:-0.02em; margin:0 0 8px; }
      h2 { font-size:19px; margin:46px 0 6px; }
      p { margin:6px 0 14px; color:#374151; }
      .sub { color:var(--muted); font-size:13.5px; }
      .diagram { position:relative; border:1px solid var(--line); border-radius:12px; background:var(--soft); overflow:auto; height:72vh; min-height:420px; }
      .diagram.is-zoomable { overflow:hidden; }
      .diagram .tools { position:absolute; top:10px; right:10px; z-index:6; display:flex; gap:6px; }
      .diagram .tools button { font:600 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif; color:var(--ink); background:#fff; border:1px solid var(--line); border-radius:7px; padding:7px 10px; cursor:pointer; box-shadow:0 1px 2px rgba(15,23,42,0.06); }
      .diagram .tools button:hover { background:#f3f4f6; }
      .diagram svg { display:block; width:100%; height:100%; cursor:grab; touch-action:none; }
      .diagram.is-zoomable pre.mermaid { width:100%; height:100%; margin:0; padding:0; display:block; overflow:hidden; }
      .diagram svg:active { cursor:grabbing; }
      .diagram:fullscreen { height:100vh; max-height:none; border:0; border-radius:0; background:#fff; }
      .diagram:fullscreen .tools { top:14px; right:16px; }
      .hint { color:var(--muted); font-size:13px; margin:6px 0 18px; }
      code { font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; background:#f3f4f6; border:1px solid var(--line); border-radius:5px; padding:1px 5px; }
      pre.mermaid { margin:0; }
      table { width:100%; border-collapse:collapse; margin:10px 0 4px; font-size:14px; }
      th,td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); }
      th { color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:0.06em; }
      a { color:var(--accent); text-decoration:none; }
      a:hover { text-decoration:underline; }
      .pill { display:inline-block; font-size:11.5px; font-weight:600; border-radius:999px; padding:2px 9px; background:#ecfdf5; color:var(--accent); border:1px solid #99f6e4; vertical-align:middle; }
      .help {
        display:inline-flex; align-items:center; justify-content:center;
        width:17px; height:17px; border-radius:999px; margin-left:4px;
        background:#eef2f7; color:#475569; border:1px solid #dbe2ea;
        font:700 11px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif;
        cursor:help; position:relative; vertical-align:middle; outline:none;
      }
      .help:hover, .help:focus { background:#111827; color:#fff; border-color:#111827; }
      .help::after {
        content:attr(data-tip);
        position:absolute; left:50%; bottom:calc(100% + 8px); transform:translateX(-50%);
        width:250px; padding:8px 10px; border-radius:8px;
        background:#111827; color:#f9fafb;
        font:400 12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif;
        text-align:left; white-space:normal;
        opacity:0; visibility:hidden; pointer-events:none;
        transition:opacity .12s ease; z-index:30;
        box-shadow:0 8px 24px rgba(15,23,42,.18);
      }
      .help::before {
        content:""; position:absolute; left:50%; bottom:calc(100% + 3px); transform:translateX(-50%);
        border:5px solid transparent; border-top-color:#111827;
        opacity:0; visibility:hidden; pointer-events:none; transition:opacity .12s ease; z-index:30;
      }
      .help:hover::after, .help:focus::after, .help:hover::before, .help:focus::before { opacity:1; visibility:visible; }
      footer { margin-top:56px; padding-top:18px; border-top:1px solid var(--line); color:var(--muted); font-size:13px; }
    </style>
  </head>
  <body>
    <main>
      <header>
        <h1>Schema de Turso <span class="pill">libSQL</span></h1>
        <p class="sub">
          ${tables.length} tablas · ${totalFks} relaciones · ${formatNumber(totalRows)} filas ·
          generado el ${generatedAt}
        </p>
      </header>

      <p>
        Diagrama generado leyendo la base, no dibujado a mano. Cada sección es un dominio; las flechas del mapa general
        son claves foráneas que cruzan de un dominio a otro.
      </p>

      <p class="hint">
        Arrastrá para mover, rueda o doble clic para acercar, y usá <strong>Pantalla completa</strong> para verlo entero.
      </p>
      <div class="diagram">
        <div class="tools">
          <button type="button" data-action="fit">Ajustar</button>
          <button type="button" data-action="fullscreen">Pantalla completa</button>
        </div>
        <pre class="mermaid">
${overview}
        </pre>
      </div>

      <h2>Resumen por dominio</h2>
      <table>
        <thead><tr><th>Dominio</th><th>Tablas</th><th>Filas</th></tr></thead>
        <tbody>
          ${summaryRows}
        </tbody>
      </table>
${sections}

      <footer>
        Generado por <code>scripts/generate-schema-diagram.ts</code> desde <code>${escapeHtml(dbUrl)}</code>.
        Para actualizarlo: <code>npx tsx scripts/generate-schema-diagram.ts</code>.
        Los diagramas usan Mermaid desde CDN: necesitan internet la primera vez que se abre el archivo.
      </footer>
    </main>

    <script src="https://cdn.jsdelivr.net/npm/svg-pan-zoom@3.6.1/dist/svg-pan-zoom.min.js"></script>
    <script type="module">
      import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
      mermaid.initialize({
        startOnLoad: false,
        theme: "base",
        themeVariables: {
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif',
          fontSize: "12px",
          primaryColor: "#ffffff",
          primaryTextColor: "#111827",
          primaryBorderColor: "#94a3b8",
          lineColor: "#475569",
          secondaryColor: "#ecfdf5",
          tertiaryColor: "#f8fafc",
          clusterBkg: "#ffffff",
          clusterBorder: "#cbd5e1",
        },
        er: { useMaxWidth: true },
        flowchart: { curve: "basis", nodeSpacing: 30, rankSpacing: 46 },
      });

      await mermaid.run({ nodes: document.querySelectorAll("pre.mermaid") });

      // Zoom + pan per diagram. svg-pan-zoom is loaded as a UMD global; if the
      // CDN is blocked the diagrams still render, just without the controls.
      const panners = new Map();
      for (const container of document.querySelectorAll(".diagram")) {
        const svg = container.querySelector("svg");
        if (!svg) continue;
        svg.removeAttribute("style");
        // Explicit pixel size from the CONTAINER (not "100%"): the SVG's parent
        // is a <pre> with auto height, so a percentage resolves against the
        // diagram's natural height and gets clipped to the top half. With a
        // concrete viewport, fit() can scale the whole figure into the box.
        const width = Math.max(1, container.clientWidth);
        const height = Math.max(1, container.clientHeight);
        svg.setAttribute("width", String(width));
        svg.setAttribute("height", String(height));
        svg.style.width = "100%";
        svg.style.height = "100%";
        svg.style.maxWidth = "none";
        if (!window.svgPanZoom) continue;
        container.classList.add("is-zoomable");
        const panZoom = window.svgPanZoom(svg, {
          zoomEnabled: true,
          controlIconsEnabled: true,
          mouseWheelZoomEnabled: true,
          dblClickZoomEnabled: true,
          fit: true,
          center: true,
          minZoom: 0.15,
          maxZoom: 12,
        });
        const entry = {
          panZoom,
          fit: () => {
            const w = Math.max(1, container.clientWidth);
            const h = Math.max(1, container.clientHeight);
            svg.setAttribute("width", String(w));
            svg.setAttribute("height", String(h));
            panZoom.resize();
            panZoom.fit();
            panZoom.center();
          },
        };
        panners.set(container, entry);

        // Run fit/center once layout has settled: at init the container may not
        // have its final height yet (fullscreen, web font, viewport resize).
        requestAnimationFrame(() => entry.fit());

        container.querySelector('[data-action="fit"]')?.addEventListener("click", () => entry.fit());
        container.querySelector('[data-action="fullscreen"]')?.addEventListener("click", () => {
          if (document.fullscreenElement === container) {
            document.exitFullscreen?.().catch(() => {});
          } else {
            container.requestFullscreen?.().catch(() => {});
          }
        });
      }

      // Exposed for debugging and for automated checks.
      window.__schemaPanners = [...panners.values()].map((entry) => entry.panZoom);

      document.addEventListener("fullscreenchange", () => {
        const container = document.fullscreenElement;
        const entry = container ? panners.get(container) : undefined;
        if (!entry) return;
        requestAnimationFrame(() => entry.fit());
      });

      window.addEventListener("resize", () => {
        for (const entry of panners.values()) entry.panZoom.resize();
      });
    </script>
  </body>
</html>
`;

  writeFileSync(out, html, "utf8");
  const unmatched = tables.filter((table) => groups.get(table.name)!.key === FALLBACK.key).map((t) => t.name);
  const missingDescriptions = tables.filter((table) => !DESCRIPTIONS[table.name]).map((t) => t.name);
  console.log(`SCHEMA DIAGRAM - ${out}`);
  console.log(`tablas=${tables.length} grupos=${orderedGroups.length} fk=${totalFks} filas=${formatNumber(totalRows)}`);
  if (unmatched.length > 0) console.log(`sin grupo (Otros): ${unmatched.join(", ")}`);
  if (missingDescriptions.length > 0) console.log(`sin descripción: ${missingDescriptions.join(", ")}`);
}

main().catch((error) => {
  console.error("SCHEMA DIAGRAM FAILED -", error instanceof Error ? error.message : error);
  process.exit(1);
});
