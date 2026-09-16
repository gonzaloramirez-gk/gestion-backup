/**
 * Break flexible (regla del usuario 2026-09-16): en dos franjas amplias
 * (mañana 11:00–13:00, tarde 16:00–17:00 ART), los primeros 15 min de
 * inactividad no cuentan, UNA sola vez por franja, por persona, por día y
 * por tarea.
 *
 * - 15 min (900 s) por ventana; baches <10 min no existen ni consumen.
 * - El PRIMER bache con neto ≥10 min que solape la ventana consume:
 *   auto = min(900, segundos-en-ventana-netos). 10–15 min van enteros a
 *   break; el resto parcial (11:30→12:00 = 15 break + 15 bache).
 * - Almuerzo 12:55–14:05 sin cambios (se resta primero).
 * - El permitido vive por-gap en `aggregateBachesOverview` (una vez por
 *   ventana); la detección queda lunch-only.
 *
 * Patrón node:test puro (sin BD): `aggregateBachesOverview` con rows
 * mínimas (`as never`, como tests/baches-canonical.test.ts) + helpers de
 * dominio directos.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  applyFlexBreaks,
  BACHE_MIN_SECONDS,
  FLEX_BREAK_ALLOWANCE_SEC,
  FLEX_BREAK_WINDOWS_SEC,
  flexWindowNetOverlapSec,
  parseBacheDaySeconds,
  type FlexBreakItem,
} from "@/lib/domain/baches"
import { buildNetGaps, toInterval } from "@/lib/domain/seguimiento"
import {
  aggregateBachesOverview,
  type BacheCelulaGroup,
} from "@/lib/services/baches-overview"
import { toTaskViews } from "@/components/feature/seguimiento/member-dialog"

const DATE = "2026-08-25"
const DATE2 = "2026-08-26"

type MiniRow = { memberId: string; date: string; timestampStart: string; timestampEnd: string }

const pad2 = (n: number): string => String(n).padStart(2, "0")
const stamp = (date: string, h: number, m: number): string => `${date} ${pad2(h)}:${pad2(m)}:00`

/**
 * Materializa EXACTAMENTE los gaps pedidos (from→to) como baches de planilla.
 * Cada gap sale de dos tareas cortas (5 min, sin intra ni self): una termina
 * en `from` y la siguiente empieza en `to`. Los pares consecutivos DEBEN estar
 * encadenados (from_{i+1} − to_i ≤ 10 min) para que el hueco intermedio no
 * llegue al piso de 600 s; para pares lejanos se intercala `fillerRows`.
 */
function taskGapRows(memberId: string, date: string, gaps: Array<[string, string]>): MiniRow[] {
  const rows: MiniRow[] = []
  for (const [from, to] of gaps) {
    const [fh, fm] = from.split(":").map(Number) as [number, number]
    const [th, tm] = to.split(":").map(Number) as [number, number]
    rows.push({ memberId, date, timestampStart: stamp(date, fh, fm - 5), timestampEnd: stamp(date, fh, fm) })
    rows.push({ memberId, date, timestampStart: stamp(date, th, tm), timestampEnd: stamp(date, th, tm + 5) })
  }
  return rows
}

/**
 * Tareas cortas (5 min) cada 12 min entre `from` y `to`: los huecos intermedios
 * quedan en 7 min (<10, filtrados) y las ventanas no se tocan (sin merge de
 * intra). Para unir pares de gaps lejanos sin crear baches fantasmas.
 */
function fillerRows(memberId: string, date: string, from: string, to: string): MiniRow[] {
  const [fh, fm] = from.split(":").map(Number) as [number, number]
  const [th, tm] = to.split(":").map(Number) as [number, number]
  const rows: MiniRow[] = []
  let cur = fh * 60 + fm
  const end = th * 60 + tm
  while (cur + 5 <= end) {
    rows.push({
      memberId,
      date,
      timestampStart: stamp(date, Math.floor(cur / 60), cur % 60),
      timestampEnd: stamp(date, Math.floor((cur + 5) / 60), (cur + 5) % 60),
    })
    cur += 12
  }
  return rows
}

function overview(
  rows: MiniRow[],
  opts?: { taskId?: string; memberId?: string; extraTasks?: Array<{ id: string; rows: MiniRow[] }> },
): BacheCelulaGroup[] {
  const memberId = opts?.memberId ?? "m1"
  const taskId = opts?.taskId ?? "t1"
  const tasks = [{ id: taskId, title: `Tarea ${taskId}`, gapThresholdSeconds: 120 }]
  const rowsByTask = new Map<string, MiniRow[]>([[taskId, rows]])
  for (const extra of opts?.extraTasks ?? []) {
    tasks.push({ id: extra.id, title: `Tarea ${extra.id}`, gapThresholdSeconds: 120 })
    rowsByTask.set(extra.id, extra.rows)
  }
  return aggregateBachesOverview({
    tasks,
    members: [{ id: memberId, name: "Ana", displayName: "Ana", personId: null, celula: "Alfa" }],
    rowsByTask: rowsByTask as never,
    busy: new Map(),
    scopeCelulas: ["Alfa"],
  })
}

function singleTask(groups: BacheCelulaGroup[], taskId = "t1") {
  const person = groups[0].persons[0]
  assert.ok(person)
  const task = person.tasks.find((entry) => entry.taskId === taskId)
  assert.ok(task)
  return { person, task }
}

describe("helpers de dominio (parse + overlap neto)", () => {
  it("parseBacheDaySeconds acepta HH:MM y YYYY-MM-DD HH:MM:SS", () => {
    assert.equal(parseBacheDaySeconds("11:30"), 11 * 3600 + 30 * 60)
    assert.equal(parseBacheDaySeconds("2026-08-25 11:30:00"), 11 * 3600 + 30 * 60)
    assert.equal(parseBacheDaySeconds("16:05"), 16 * 3600 + 5 * 60)
    assert.equal(parseBacheDaySeconds("no-fecha"), null)
  })

  it("flexWindowNetOverlapSec: overlap menos almuerzo dentro del tramo", () => {
    const morning = FLEX_BREAK_WINDOWS_SEC[0]
    assert.ok(morning)
    // 11:30→12:00 entero en la franja, sin almuerzo: 30 min.
    assert.equal(flexWindowNetOverlapSec(11 * 3600 + 1800, 12 * 3600, morning), 30 * 60)
    // 12:30→13:30: 30 min en franja menos 5 de almuerzo (12:55–13:00) = 25.
    assert.equal(flexWindowNetOverlapSec(12 * 3600 + 1800, 13 * 3600 + 1800, morning), 25 * 60)
    // Fuera de la franja: 0. Borde exacto: 0.
    assert.equal(flexWindowNetOverlapSec(9 * 3600, 10 * 3600, morning), 0)
    assert.equal(flexWindowNetOverlapSec(13 * 3600, 14 * 3600, morning), 0)
  })
})

describe("agregado — bache 10–15 min en ventana va entero a break", () => {
  it("gap 11:05→11:18 (13 min): autoBreak, neto 0, excluido de netCount", () => {
    const groups = overview(taskGapRows("m1", DATE, [["11:05", "11:18"]]))
    const { person, task } = singleTask(groups)
    assert.equal(task.totalSeconds, 13 * 60)
    assert.equal(task.bacheCount, 1)
    assert.equal(task.baches[0].autoBreak, true)
    assert.equal(task.baches[0].autoBreakSeconds, 13 * 60)
    assert.equal(task.autoBreakSeconds, 13 * 60)
    assert.equal(task.autoBreakCount, 1)
    assert.equal(task.netSeconds, 0)
    assert.equal(task.netCount, 0)
    assert.equal(person.netSeconds, 0)
    assert.equal(person.netCount, 0)
  })
})

describe("agregado — bache >15 min en ventana va parcial (ejemplo del usuario)", () => {
  it("gap 11:30→12:00 (30 min) = 15 break + 15 bache, netCount 1", () => {
    const groups = overview(taskGapRows("m1", DATE, [["11:30", "12:00"]]))
    const { task } = singleTask(groups)
    assert.equal(task.totalSeconds, 30 * 60)
    assert.equal(task.baches[0].autoBreak, true)
    assert.equal(task.baches[0].autoBreakSeconds, FLEX_BREAK_ALLOWANCE_SEC)
    assert.equal(task.autoBreakSeconds, 15 * 60)
    assert.equal(task.autoBreakCount, 1)
    assert.equal(task.netSeconds, 15 * 60)
    // Parcial: sigue siendo bache y cuenta 1.
    assert.equal(task.netCount, 1)
  })
})

describe("agregado — solo UNA vez por franja", () => {
  it("segundo bache en la misma franja cuenta entero", () => {
    const groups = overview(
      taskGapRows("m1", DATE, [
        ["11:05", "11:18"], // 13 min: consume la mañana (entero a break).
        ["11:23", "11:43"], // 20 min: ya consumida → entero a bache.
      ]),
    )
    const { task } = singleTask(groups)
    assert.equal(task.bacheCount, 2)
    assert.equal(task.baches[0].autoBreak, true)
    assert.equal(task.baches[0].autoBreakSeconds, 13 * 60)
    assert.equal(task.baches[1].autoBreak, false)
    assert.equal(task.baches[1].autoBreakSeconds, undefined)
    assert.equal(task.autoBreakSeconds, 13 * 60)
    assert.equal(task.autoBreakCount, 1)
    // Solo el primero (100 % cubierto) sale del conteo; el segundo cuenta.
    assert.equal(task.netSeconds, 20 * 60)
    assert.equal(task.netCount, 1)
  })
})

describe("agregado — bache <10 min en ventana no consume el permitido", () => {
  it("gap de 7 min (bajo el umbral, ni siquiera es ítem) + gap de 30 min: el segundo sí lo usa", () => {
    const groups = overview(
      taskGapRows("m1", DATE, [
        ["11:05", "11:12"], // 7 min: filtrado por el piso de 600 s.
        ["11:17", "11:47"], // 30 min: primer ítem ≥10 → consume.
      ]),
    )
    const { task } = singleTask(groups)
    assert.equal(task.bacheCount, 1)
    assert.equal(task.baches[0].from, `${DATE} 11:17:00`)
    assert.equal(task.baches[0].autoBreak, true)
    assert.equal(task.baches[0].autoBreakSeconds, 15 * 60)
    assert.equal(task.netSeconds, 15 * 60)
    assert.equal(task.netCount, 1)
  })
})

describe("agregado — mañana y tarde independientes", () => {
  it("un bache en cada franja consume cada permitido", () => {
    const rows = [
      ...taskGapRows("m1", DATE, [["11:30", "12:00"]]), // 30 min mañana → 15 break.
      // Relleno 12:05→16:05 (huecos de 7 min, filtrados): une sin fantasmas.
      ...fillerRows("m1", DATE, "12:05", "16:05"),
      ...taskGapRows("m1", DATE, [["16:10", "16:40"]]), // 30 min tarde → 15 break.
    ]
    const groups = overview(rows)
    const { task } = singleTask(groups)
    assert.equal(task.bacheCount, 2)
    assert.ok(task.baches.every((bache) => bache.autoBreak))
    assert.deepEqual(
      task.baches.map((bache) => bache.autoBreakSeconds),
      [15 * 60, 15 * 60],
    )
    assert.equal(task.totalSeconds, 60 * 60)
    assert.equal(task.autoBreakSeconds, 30 * 60)
    assert.equal(task.autoBreakCount, 2)
    assert.equal(task.netSeconds, 30 * 60)
    assert.equal(task.netCount, 2)
  })
})

describe("agregado — días distintos independientes", () => {
  it("el mismo gap en dos fechas consume en cada día", () => {
    const rows = [
      ...taskGapRows("m1", DATE, [["11:30", "12:00"]]),
      ...taskGapRows("m1", DATE2, [["11:30", "12:00"]]),
    ]
    const groups = overview(rows)
    const { task } = singleTask(groups)
    assert.equal(task.bacheCount, 2)
    assert.ok(task.baches.every((bache) => bache.autoBreak))
    assert.equal(task.autoBreakCount, 2)
    assert.equal(task.autoBreakSeconds, 30 * 60)
    assert.equal(task.netSeconds, 30 * 60)
    assert.equal(task.netCount, 2)
  })
})

describe("agregado — tareas distintas independientes", () => {
  it("el mismo gap en dos tareas consume en cada una", () => {
    const groups = overview(taskGapRows("m1", DATE, [["11:30", "12:00"]]), {
      extraTasks: [{ id: "t2", rows: taskGapRows("m1", DATE, [["11:30", "12:00"]]) }],
    })
    const { person } = singleTask(groups, "t1")
    assert.equal(person.tasks.length, 2)
    for (const taskId of ["t1", "t2"]) {
      const task = person.tasks.find((entry) => entry.taskId === taskId)
      assert.ok(task)
      assert.equal(task.autoBreakCount, 1)
      assert.equal(task.autoBreakSeconds, 15 * 60)
      assert.equal(task.netSeconds, 15 * 60)
      assert.equal(task.netCount, 1)
    }
    assert.equal(person.autoBreakSeconds, 30 * 60)
    assert.equal(person.netSeconds, 30 * 60)
  })
})

describe("agregado — el almuerzo se sigue restando del permitido", () => {
  it("gap 12:30→13:30 (neto 25 tras almuerzo): el tramo de almuerzo no alimenta el auto", () => {
    const groups = overview(taskGapRows("m1", DATE, [["12:30", "13:30"]]))
    const { task } = singleTask(groups)
    // Neto lunch-only: 60 − 35 (12:55–13:30) = 25 min.
    assert.equal(task.totalSeconds, 25 * 60)
    // En ventana neto: 12:30→13:00 (30) − almuerzo 12:55–13:00 (5) = 25.
    assert.equal(task.baches[0].autoBreak, true)
    assert.equal(task.baches[0].autoBreakSeconds, 15 * 60)
    assert.equal(task.netSeconds, 10 * 60)
    assert.equal(task.netCount, 1)
  })
})

describe("agregado — formato Supabase HH:MM", () => {
  it("from/to HH:MM consumen igual que el wall completo de planilla", () => {
    const groups = aggregateBachesOverview({
      tasks: [],
      members: [{ id: "m1", name: "Ana", displayName: "Ana", personId: "p1", celula: "Alfa" }],
      rowsByTask: new Map(),
      busy: new Map(),
      scopeCelulas: ["Alfa"],
      supabaseBaches: [
        {
          personKey: "p1",
          displayName: "Ana",
          celula: "Alfa",
          taskId: "supabase:s1",
          taskTitle: "Init 1",
          baches: [
            {
              date: DATE,
              from: "11:30",
              to: "12:00",
              seconds: 30 * 60,
              justified: false,
              justificationMotive: null,
              autoBreak: false,
              kind: "gap",
            },
          ],
        },
      ],
    })
    const { task } = singleTask(groups, "supabase:s1")
    assert.equal(task.baches[0].autoBreak, true)
    assert.equal(task.baches[0].autoBreakSeconds, 15 * 60)
    assert.equal(task.netSeconds, 15 * 60)
    assert.equal(task.netCount, 1)
  })
})

describe("agregado — piso del sistema intacto", () => {
  it("el umbral de bache sigue en ≥10 min neto", () => {
    assert.equal(BACHE_MIN_SECONDS, 600)
  })
})

/**
 * Drill-down `toTaskViews` (decisión 2026-09-16): re-finaliza por pieza
 * contada ANTES del merge en `gapAfter` con la fuente única
 * (`applyFlexBreaks`): mismos netos que el overview para los mismos gaps.
 * Neto del diálogo = Σ filas (duration − auto) + Σ gapAfter (gapAfter −
 * gapAuto), sin justificados en estos casos.
 */
describe("drill-down toTaskViews — mismos netos que el overview", () => {
  const DDAY = "2026-09-14"

  /** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
  function artIso(hour: number, minute: number, second = 0): string {
    return new Date(Date.UTC(2026, 8, 14, hour + 3, minute, second)).toISOString()
  }

  function dialogRow(taskId: string, endH: number, endM: number, durationSeconds: number) {
    return { task_id: taskId, submitted_at: artIso(endH, endM, 0), duration_seconds: durationSeconds, attempt_number: 1 }
  }

  /** Neto canónico del overview (vía Supabase: mismos builders) para comparar. */
  function overviewNet(rows: Array<{ submitted_at: string; duration_seconds: number }>): number {
    const intervals = rows
      .map((r) => toInterval(r.submitted_at, r.duration_seconds))
      .filter((iv): iv is { startMs: number; endMs: number } => iv !== null)
      .sort((a, b) => a.startMs - b.startMs)
    const net = buildNetGaps(intervals, { thresholdSeconds: BACHE_MIN_SECONDS })
    const items: FlexBreakItem[] = net.counted.map((gap) => ({
      date: DDAY,
      from: gap.fromMs.toString(),
      to: gap.toMs.toString(),
      seconds: gap.seconds,
      autoBreak: false,
    }))
    // from/to en ms no parsean a segundos-del-día: se reescriben a HH:MM ART.
    const hhmm = (ms: number): string => {
      const sec = Math.floor(((ms - Date.UTC(2026, 8, 14, 3, 0, 0)) / 1000) % 86400)
      const h = Math.floor(sec / 3600)
      const m = Math.floor((sec % 3600) / 60)
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
    }
    for (let i = 0; i < net.counted.length; i++) {
      const gap = net.counted[i]
      const item = items[i]
      if (gap && item) {
        item.from = hhmm(gap.fromMs)
        item.to = hhmm(gap.toMs)
      }
    }
    applyFlexBreaks(items)
    return net.counted.reduce(
      (sum, gap, i) => sum + gap.seconds - Math.min(gap.seconds, items[i]?.autoBreakSeconds ?? 0),
      0,
    )
  }

  /** Neto del diálogo (misma fórmula que el header "pendientes", sin justificados). */
  function dialogNet(views: Array<{ durationSeconds: number; autoBreakSeconds: number; gapAfterSeconds: number; gapAfterAutoBreakSeconds: number }>): number {
    return views.reduce(
      (sum, view) =>
        sum +
        Math.max(0, view.durationSeconds - Math.min(view.durationSeconds, view.autoBreakSeconds ?? 0)) +
        (view.gapAfterSeconds >= BACHE_MIN_SECONDS
          ? Math.max(0, view.gapAfterSeconds - Math.min(view.gapAfterSeconds, view.gapAfterAutoBreakSeconds ?? 0))
          : 0),
      0,
    )
  }

  it("11:30→12:00 entre tareas largas: fila 15 auto + gap intacto, neto 71 = overview", () => {
    const rows = [
      dialogRow("t-a", 11, 30, 36 * 60), // 10:54–11:30 self 36.
      dialogRow("t-b", 12, 20, 20 * 60), // 12:00–12:20 self 20.
    ]
    const views = toTaskViews(rows as never, DDAY)
    assert.equal(views.length, 2)
    const rowA = views.find((v) => v.taskId === "t-a")
    const rowB = views.find((v) => v.taskId === "t-b")
    assert.ok(rowA && rowB)
    // La self consume la mañana (30 min en ventana → 15 auto); el gap posterior
    // ya la encuentra consumida.
    assert.equal(rowA.autoBreakSeconds, 15 * 60)
    assert.equal(rowA.gapAfterSeconds, 30 * 60)
    assert.equal(rowA.gapAfterAutoBreakSeconds, 0)
    assert.equal(rowB.autoBreakSeconds, 0)
    assert.equal(rowB.gapAfterSeconds, 0)
    // Neto diálogo (21 + 30 + 20 = 71) = neto overview.
    assert.equal(dialogNet(views), 71 * 60)
    assert.equal(overviewNet(rows), 71 * 60)
    assert.equal(dialogNet(views), overviewNet(rows))
  })

  it("12:50→16:05 entre tareas largas: fila 15 auto + gap 5 auto, neto = overview", () => {
    const rows = [
      dialogRow("t-a", 12, 50, 36 * 60), // 12:14–12:50 self 36.
      dialogRow("t-b", 16, 25, 20 * 60), // 16:05–16:25 self 20.
    ]
    const views = toTaskViews(rows as never, DDAY)
    assert.equal(views.length, 2)
    const rowA = views.find((v) => v.taskId === "t-a")
    const rowB = views.find((v) => v.taskId === "t-b")
    assert.ok(rowA && rowB)
    // gapAfter fusionado 12:50→16:05 pero consumo por pieza: la mañana la
    // consume la self (41−5 = 36 en ventana → 15 auto); la tarde la consume el
    // tramo 14:05→16:05 (5 en ventana → 5 auto).
    assert.equal(rowA.autoBreakSeconds, 15 * 60)
    assert.equal(rowA.gapAfterSeconds, 120 * 60)
    assert.deepEqual([rowA.gapAfterFromHM, rowA.gapAfterToHM], ["12:50", "16:05"])
    assert.equal(rowA.gapAfterAutoBreakSeconds, 5 * 60)
    assert.equal(rowB.autoBreakSeconds, 0)
    // Neto diálogo (21 + 115 + 20 = 156) = neto overview.
    assert.equal(dialogNet(views), 156 * 60)
    assert.equal(overviewNet(rows), 156 * 60)
    assert.equal(dialogNet(views), overviewNet(rows))
  })

  it("12:50→16:05 entre tareas CORTAS: por pieza no consume mañana (discrimina del merge fusionado)", () => {
    const rows = [
      dialogRow("t-s1", 12, 50, 5 * 60), // 12:45–12:50 (corta, oculta).
      dialogRow("t-l", 16, 45, 40 * 60), // 16:05–16:45 self 40 (visible).
    ]
    const views = toTaskViews(rows as never, DDAY)
    // Solo la larga se muestra; su auto es 0: la tarde la consumió el tramo
    // 14:05→16:05 (5 auto, atribuido a la fila corta oculta) y la mañana
    // nadie la tocó (el tramo 12:50→12:55 va bajo el piso). Con merge
    // fusionado la ventana [12:50→16:05] habría consumido 300s de mañana y la
    // self visible tendría 900 auto: este assert lo distingue.
    assert.equal(views.length, 1)
    assert.equal(views[0].taskId, "t-l")
    assert.equal(views[0].autoBreakSeconds, 0)
    assert.equal(views[0].gapAfterSeconds, 0)
  })
})
