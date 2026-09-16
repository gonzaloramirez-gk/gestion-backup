/**
 * Auditoría READ-ONLY de phantoms A→B→A en baches de plataforma (Supabase).
 *
 * Replica la matemática del agregado de baches (`lib/services/baches-overview`):
 * por (persona, día) se corre `buildNetGaps` POR SCHEMA (comportamiento viejo,
 * sin cobertura) y después se descartan los gaps que pisan trabajo de OTRA
 * iniciativa de la misma persona+día (comportamiento nuevo, `isCoveredByWindows`).
 *
 * La diferencia son los phantoms: el tiempo que figuraba como bache en A
 * mientras la persona trabajaba en B (rotación entre iniciativas).
 *
 * Uso: node --import tsx scripts/audit-supabase-coverage.ts [ruta-db] [--top=20]
 *
 * Nunca escribe: solo SELECTs. Apuntalo a una COPIA de la base de prod.
 */
import { createClient } from "@libsql/client"

import { msToArtDaySeconds, buildNetGaps, isIdleSpan, toInterval } from "@/lib/domain/seguimiento"
import { BACHE_MIN_SECONDS } from "@/lib/domain/baches"
import { isCoveredByWindows, type CoverageWindowSec } from "@/lib/services/task-sheets"
import { toArgTime } from "@/lib/domain/date"

type Delivery = {
  rpc_username: string
  art_date: string
  schema_id: string
  submitted_at: string
  duration_seconds: number
}

type PhantomExample = {
  user: string
  date: string
  schema: string
  from: string
  to: string
  seconds: number
  coveredBy: string[]
  /** Fracción [0..1] del gap efectivamente pisada por trabajo de OTRA iniciativa. */
  ratio: number
}

/**
 * Segundos del gap [fromSec, toSec] cubiertos por la UNIÓN de las ventanas
 * (sin doble conteo de solapamientos entre ventanas).
 */
function coveredSecondsOf(fromSec: number, toSec: number, windows: CoverageWindowSec[]): number {
  const clipped = windows
    .map((w) => ({ start: Math.max(fromSec, w.startSec), end: Math.min(toSec, w.endSec) }))
    .filter((w) => w.end > w.start)
    .sort((a, b) => a.start - b.start)
  let total = 0
  let cursor = -Infinity
  for (const w of clipped) {
    const start = Math.max(w.start, cursor)
    if (w.end > start) {
      total += w.end - start
      cursor = w.end
    }
  }
  return total
}

function argOf(name: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : null
}

async function main(): Promise<void> {
  const dbPath = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "data/tracker.db"
  const top = Number(argOf("top") ?? 20)
  const db = createClient({ url: `file:${dbPath}` })

  const names = new Map<string, string>()
  for (const row of (await db.execute("SELECT schema_id, name FROM initiatives")).rows) {
    names.set(String(row.schema_id), String(row.name))
  }

  // Modo SQL: --sql="SELECT ..." corre una consulta read-only suelta y la
  // imprime (para inspecciones puntuales de la base).
  const sql = argOf("sql")
  if (sql) {
    if (!/^\s*(select|with)\b/i.test(sql)) {
      console.error("Solo se permiten consultas SELECT/WITH (script read-only).")
      db.close()
      process.exit(1)
    }
    const res = await db.execute(sql)
    console.log(JSON.stringify(res.rows, null, 2))
    db.close()
    return
  }

  // Modo tablas: --tables muestra el tamaño de las tablas relevantes.
  if (process.argv.includes("--tables")) {
    const tables = await db.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    console.log("Tabla                              filas")
    const counts: Array<[string, number]> = []
    for (const row of tables.rows) {
      const name = String(row.name)
      try {
        const c = await db.execute(`SELECT COUNT(*) AS n FROM "${name}"`)
        counts.push([name, Number((c.rows[0] as unknown as { n: number }).n)])
      } catch {
        counts.push([name, -1])
      }
    }
    for (const [name, n] of counts.sort((a, b) => b[1] - a[1])) {
      console.log(`${name.padEnd(34)} ${n}`)
    }
    db.close()
    return
  }

  // Modo timeline: --timeline=usuario|YYYY-MM-DD imprime las entregas del día
  // en hora ART (para auditar a mano un caso puntual). Read-only.
  const timeline = argOf("timeline")
  if (timeline) {
    const [user, date] = timeline.split("|")
    const q = await db.execute({
      sql: `SELECT i.name, datetime(d.submitted_at, '-3 hours') AS t, ROUND(d.duration_seconds) AS dur
            FROM initiative_deliveries d JOIN initiatives i ON i.schema_id = d.schema_id
            WHERE lower(trim(d.rpc_username)) = ? AND d.art_date = ?
            ORDER BY d.submitted_at`,
      args: [String(user).trim().toLowerCase(), String(date)],
    })
    console.log(`Timeline ART de ${user} el ${date} (${q.rows.length} entregas)\n`)
    console.log("fin (ART)            iniciativa              dur")
    for (const row of q.rows) {
      console.log(`${String(row.t).slice(11)}  ${String(row.name).padEnd(22)}  ${String(row.dur)}s`)
    }
    db.close()
    return
  }

  const rows = (
    await db.execute(
      "SELECT rpc_username, art_date, schema_id, submitted_at, duration_seconds FROM initiative_deliveries ORDER BY art_date, rpc_username, submitted_at",
    )
  ).rows as unknown as Delivery[]

  // Filtro opcional por día ART: --date=YYYY-MM-DD (día parcial = número
  // parcial, la jornada todavía no terminó).
  const onlyDate = argOf("date")
  const filtered = onlyDate ? rows.filter((r) => r.art_date === onlyDate) : rows

  console.log(`DB: ${dbPath}`)
  console.log(`Entregas: ${filtered.length}${onlyDate ? ` (filtrado a ${onlyDate})` : ""} · iniciativas: ${names.size}\n`)

  // (usuario, día) → entregas
  const byUserDay = new Map<string, Delivery[]>()
  for (const row of filtered) {
    const key = `${row.rpc_username.trim().toLowerCase()}|${row.art_date}`
    const list = byUserDay.get(key)
    if (list) list.push(row)
    else byUserDay.set(key, [row])
  }

  let oldGaps = 0
  let newGaps = 0
  let oldSeconds = 0
  let newSeconds = 0
  let userDaysWithPhantoms = 0
  const phantoms: PhantomExample[] = []
  // Baches que SOBREVIVEN a la cobertura: los que la regla considera reales.
  const survivors: PhantomExample[] = []
  // Rotación real: días donde la persona tocó 2+ schemas.
  let hoppingUserDays = 0

  for (const [key, deliveries] of byUserDay) {
    const [user, date] = key.split("|")
    const schemas = new Set(deliveries.map((d) => d.schema_id))
    if (schemas.size > 1) hoppingUserDays++

    // Contexto del día: intervalos de TODAS las schemas (idle detection igual
    // que el agregado: un idle NO cubre).
    const dayItems = deliveries
      .map((d) => {
        const iv = toInterval(d.submitted_at, d.duration_seconds)
        return iv ? { ...iv, schemaId: d.schema_id } : null
      })
      .filter((x): x is { startMs: number; endMs: number; schemaId: string } => x !== null)
    const idle = new Set(dayItems.filter((item) => isIdleSpan(item, dayItems)))

    // Cobertura por schema (segundos ART, no-idle).
    const coverageBySchema = new Map<string, CoverageWindowSec[]>()
    for (const item of dayItems) {
      if (idle.has(item)) continue
      const startSec = msToArtDaySeconds(item.startMs)
      const endSec = msToArtDaySeconds(item.endMs)
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue
      const list = coverageBySchema.get(item.schemaId)
      const cov = { startSec, endSec }
      if (list) list.push(cov)
      else coverageBySchema.set(item.schemaId, [cov])
    }

    // Por schema: gaps (viejo) y supervivientes (nuevo).
    // Solo startMs/endMs: los valores los consume `buildNetGaps` (el `seconds`
    // sale de `net.counted`, no del mapa). Tipo `TaskInterval`.
    const bySchema = new Map<string, Array<{ startMs: number; endMs: number }>>()
    for (const d of deliveries) {
      const iv = toInterval(d.submitted_at, d.duration_seconds)
      if (!iv) continue
      const list = bySchema.get(d.schema_id)
      if (list) list.push(iv)
      else bySchema.set(d.schema_id, [iv])
    }

    for (const [schemaId, intervals] of bySchema) {
      const net = buildNetGaps(intervals, { thresholdSeconds: BACHE_MIN_SECONDS })
      const others: CoverageWindowSec[] = []
      for (const [otherSchema, windows] of coverageBySchema) {
        if (otherSchema === schemaId) continue
        others.push(...windows)
      }
      for (const gap of net.counted) {
        oldGaps++
        oldSeconds += gap.seconds
        const fromSec = msToArtDaySeconds(gap.fromMs)
        const toSec = msToArtDaySeconds(gap.toMs)
        const covered = others.length > 0 && isCoveredByWindows(fromSec, toSec, others)
        if (covered) {
          const coveredSec = coveredSecondsOf(fromSec, toSec, others)
          if (phantoms.length < 5000) {
            phantoms.push({
              user,
              date,
              schema: names.get(schemaId) ?? schemaId,
              from: toArgTime(new Date(gap.fromMs)),
              to: toArgTime(new Date(gap.toMs)),
              seconds: gap.seconds,
              coveredBy: [...bySchema.keys()].filter((s) => s !== schemaId).map((s) => names.get(s) ?? s),
              ratio: gap.seconds > 0 ? Math.min(1, coveredSec / gap.seconds) : 0,
            })
          }
          continue
        }
        newGaps++
        newSeconds += gap.seconds
        if (survivors.length < 5000) {
          survivors.push({
            user,
            date,
            schema: names.get(schemaId) ?? schemaId,
            from: toArgTime(new Date(gap.fromMs)),
            to: toArgTime(new Date(gap.toMs)),
            seconds: gap.seconds,
            coveredBy: [],
            ratio: 0,
          })
        }
      }
    }
    if (phantoms.length > 0 && phantoms[phantoms.length - 1]?.user === user && phantoms[phantoms.length - 1]?.date === date) {
      userDaysWithPhantoms++
    }
  }

  const pct = oldGaps > 0 ? ((phantoms.length / oldGaps) * 100).toFixed(1) : "0"
  console.log("=== RESULTADO ===")
  console.log(`Personas-día con rotación entre iniciativas: ${hoppingUserDays}`)
  console.log(`Baches ANTES (por schema, sin cobertura): ${oldGaps} · ${Math.round(oldSeconds / 60)} min`)
  console.log(`Baches DESPUÉS (con cobertura cross-iniciativa): ${newGaps} · ${Math.round(newSeconds / 60)} min`)
  console.log(`PHANTOMS eliminados: ${phantoms.length} (${pct}% del total) · ${Math.round((oldSeconds - newSeconds) / 60)} min`)
  console.log(`Personas-día afectadas: ${userDaysWithPhantoms}\n`)

  console.log(`=== EJEMPLOS (top ${top} por duración) ===`)
  for (const p of [...phantoms].sort((a, b) => b.seconds - a.seconds).slice(0, top)) {
    console.log(
      `${p.user} ${p.date} ${p.from}→${p.to} (${Math.round(p.seconds / 60)}min) en "${p.schema}" · cubierto por ${p.coveredBy.join(", ")} · pisado ${(p.ratio * 100).toFixed(0)}%`,
    )
  }

  // Distribución de cuánto del gap pisa realmente el trabajo de otra iniciativa:
  // si casi todos son ~100%, la supresión es correcta; si hay muchos con poca
  // cobertura, la regla está escondiendo inactividad real.
  const buckets = [
    { label: "<10% (sospechoso)", test: (r: number) => r < 0.1 },
    { label: "10-50% (sospechoso)", test: (r: number) => r >= 0.1 && r < 0.5 },
    { label: "50-90%", test: (r: number) => r >= 0.5 && r < 0.9 },
    { label: "90-99%", test: (r: number) => r >= 0.9 && r < 0.999 },
    { label: "~100%", test: (r: number) => r >= 0.999 },
  ]
  console.log(`\n=== COBERTURA REAL DEL GAP (${phantoms.length} phantoms) ===`)
  for (const bucket of buckets) {
    const hits = phantoms.filter((p) => bucket.test(p.ratio))
    const mins = Math.round(hits.reduce((sum, p) => sum + p.seconds, 0) / 60)
    console.log(`${bucket.label}: ${hits.length} (${mins} min)`)
  }

  // Sobrevivientes: lo que la regla nueva sigue contando como bache real.
  console.log(`\n=== SOBREVIVIENTES (top ${top} por duración; ${survivors.length} en total) ===`)
  for (const s of [...survivors].sort((a, b) => b.seconds - a.seconds).slice(0, top)) {
    console.log(
      `${s.user} ${s.date} ${s.from}→${s.to} (${Math.round(s.seconds / 60)}min) en "${s.schema}"`,
    )
  }

  db.close()
}

main().catch((error) => {
  console.error("FATAL:", error instanceof Error ? error.message : error)
  process.exit(1)
})
