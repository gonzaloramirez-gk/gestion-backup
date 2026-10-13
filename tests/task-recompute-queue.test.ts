/**
 * Cola de recompute coalescida (migración 092) + drain del worker.
 *
 * Es el desacople INSERT → RECOMPUTE del incidente 2026-10-01: el push
 * inserta y encola; el drain corre UN `recomputeTaskSheetDates` por tarea con
 * la unión de las fechas pendientes.
 *
 * Casos que fija:
 * 1. `enqueueRecomputeDates` es idempotente (dos llamadas → una fila) y
 *    `clearRecomputeDates` borra SOLO lo pedido.
 * 2. El push NO recalcula (no toca `task_daily_stats` ni `task_sheet_derived`);
 *    el drain sí, y limpia lo que procesó.
 * 3. Varias fechas de la misma tarea → UN recompute con la unión.
 * 4. Si el recompute falla, las fechas QUEDAN en la cola (reintento).
 * 5. Tarea archivada/inexistente → se limpia (no hay nada que recalcular y
 *    mantenerla sería un error reintentado para siempre).
 *
 * Sólo DBs temporales (tests/helpers/db) — cero writes a prod.
 */
import assert from "node:assert/strict"
import { afterEach, before, beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTask, setTaskArchived } from "@/lib/db/repos/tasks"
import {
  clearRecomputeDates,
  countRecomputeDates,
  enqueueRecomputeDates,
  listRecomputeCountsByTask,
  listRecomputeDates,
  listRecomputeTaskIds,
  oldestRecomputeAgeSeconds,
} from "@/lib/db/repos/task-recompute-queue"
import { ingestSheetPush } from "@/lib/services/sheets-ingest"
import { drainRecomputeQueue } from "@/lib/services/ingest-intake"
import { addDays, todayISO } from "@/lib/domain/date"
import { query } from "@/lib/db/query"
import { resetDb, testDb } from "./helpers/db"

let db: Client
let sharedMemberId: string

/**
 * Una sola DB para todo el archivo (tests/helpers/db crea un archivo libsql
 * NUEVO por llamada).
 *
 * POR QUÉ no `beforeEach`: el binding nativo de libsql en Windows falla con
 * 0xC0000005 de forma intermitente cuando un proceso abre/cierra muchos
 * clientes en paralelo (ya crashing `ingest-jobs.test.ts` en la suite
 * completa). Cada `testDb()` extra es otro cliente que abrir y cerrar, así que
 * este archivo comparte UN cliente y cada test aísla por `taskId` — que es la
 * unidad real de la cola (`task_recompute_queue` no tiene FK ni cascadas).
 * Los dos tests que necesitan un trigger de falla piden su propia DB.
 */
before(async () => {
  process.env.SHEETS_INGEST_SECRET = "test-recompute-queue-secret"
  await resetDb()
  db = await testDb()
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES ('user-a', 'sup-a', 'hash', 'supervisor', NULL, ?)",
    args: [new Date().toISOString()],
  })
  const member = await insertMember("user-a", {
    name: "Juan Perez",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  sharedMemberId = member.id
})

/**
 * Tarea nueva con título único (cada test usa el suyo): el aislamiento es por
 * `task_id`, que es la clave de la cola.
 */
async function seedTaskWithMember(title: string): Promise<{ taskId: string; memberId: string }> {
  const task = await insertTask("user-a", { title })
  return { taskId: task.id, memberId: sharedMemberId }
}

/** Suelta la cola de una tarea: deja el archivo compartido sin filas nuestras. */
async function clearQueue(taskId: string): Promise<void> {
  await clearRecomputeDates(taskId, (await listRecomputeDates(taskId)))
}

async function statsCount(taskId: string): Promise<number> {
  const rows = await query<{ n: number }>("SELECT COUNT(*) AS n FROM task_daily_stats WHERE task_id = ?", [taskId])
  return Number(rows[0]?.n ?? 0)
}

async function derivedRows(taskId: string): Promise<number> {
  const rows = await query<{ n: number }>("SELECT COUNT(*) AS n FROM task_sheet_derived WHERE task_id = ?", [taskId])
  return Number(rows[0]?.n ?? 0)
}


describe("task_recompute_queue repo — semántica de la cola", () => {
  it("enqueue es idempotente, deduplica en la llamada y filtra vacíos", async () => {
    const { taskId } = await seedTaskWithMember("Idem")
    await enqueueRecomputeDates(taskId, ["2026-09-01"])
    await enqueueRecomputeDates(taskId, ["2026-09-01"])
    assert.equal(await countRecomputeDates(taskId), 1, "dos llamadas dejan UNA fila")
    assert.deepEqual(await listRecomputeDates(taskId), ["2026-09-01"])

    // Dedup dentro de la MISMA llamada + entradas vacías.
    await enqueueRecomputeDates(taskId, ["2026-09-02", "2026-09-02", "2026-09-02", "", "   "])
    assert.deepEqual(await listRecomputeDates(taskId), ["2026-09-01", "2026-09-02"])

    // Sin taskId no encola nada (ni explota).
    await enqueueRecomputeDates("", ["2026-09-03"])
    assert.deepEqual(await listRecomputeDates(taskId), ["2026-09-01", "2026-09-02"])
  })

  it("la reenqueue refresca requested_at (señal de antigüedad para /health)", async () => {
    const { taskId } = await seedTaskWithMember("Refresh")
    await enqueueRecomputeDates(taskId, ["2026-09-01"])
    const read = async (): Promise<string | undefined> =>
      (
        await query<{ requested_at: string }>(
          "SELECT requested_at FROM task_recompute_queue WHERE task_id = ? AND date = ?",
          [taskId, "2026-09-01"],
        )
      )[0]?.requested_at
    const before = await read()
    await new Promise((r) => setTimeout(r, 5))
    await enqueueRecomputeDates(taskId, ["2026-09-01"])
    const after = await read()
    assert.ok(before && after && after > before, "requested_at avanzó")
  })

  it("clear borra SOLO las fechas pedidas y es scope por tarea", async () => {
    const a = await seedTaskWithMember("TareaA")
    const b = await seedTaskWithMember("TareaB")
    await enqueueRecomputeDates(a.taskId, ["2026-09-01", "2026-09-02", "2026-09-03"])
    await enqueueRecomputeDates(b.taskId, ["2026-09-01"])

    await clearRecomputeDates(a.taskId, ["2026-09-02"])
    assert.deepEqual(await listRecomputeDates(a.taskId), ["2026-09-01", "2026-09-03"])
    assert.equal(await countRecomputeDates(a.taskId), 2)

    await clearRecomputeDates(a.taskId, ["2026-09-01", "2026-09-03"])
    assert.equal(await countRecomputeDates(a.taskId), 0)
    assert.equal(await countRecomputeDates(b.taskId), 1, "la otra tarea conserva su fecha")

    // clear con lista vacía es no-op.
    await clearRecomputeDates(b.taskId, [])
    assert.equal(await countRecomputeDates(b.taskId), 1)
  })

  it("listRecomputeTaskIds devuelve las tareas distintas, sin duplicar", async () => {
    const a = await seedTaskWithMember("MultiA")
    await enqueueRecomputeDates(a.taskId, ["2026-09-01", "2026-09-02", "2026-09-03"])
    try {
      // Otras tareas del archivo pueden tener filas suyas: lo que se prueba es
      // que esta tarea aparezca UNA vez con sus 3 fechas.
      const ids = await listRecomputeTaskIds()
      assert.equal(ids.filter((id) => id === a.taskId).length, 1, "3 fechas, 1 entrada")
      const counts = await listRecomputeCountsByTask()
      assert.equal(counts.get(a.taskId), 3)
      assert.equal(await countRecomputeDates(a.taskId), 3)
    } finally {
      await clearQueue(a.taskId)
    }
  })

  it("oldestRecomputeAgeSeconds es null con la cola vacía y número con fecha", async () => {
    const { taskId } = await seedTaskWithMember("AgeVacia")
    assert.equal(await oldestRecomputeAgeSeconds(taskId), null)
    await enqueueRecomputeDates(taskId, ["2026-09-01"])
    const age = await oldestRecomputeAgeSeconds(taskId)
    assert.ok(age !== null && age >= 0)
  })
})

describe("ingestSheetPush encola; drainRecomputeQueue recalcula", () => {
  const date = todayISO()

  // El drain recorre TODAS las tareas con fechas pendientes, así que este
  // describe vacía la cola entera antes de cada test (un DELETE: la DB es
  // compartida, ver el `before` de arriba) y dropea los triggers de falla al
  // terminar, para no dejar el esquema sucio.
  beforeEach(async () => {
    await db.execute("DELETE FROM task_recompute_queue", [])
  })
  afterEach(async () => {
    await db.execute("DROP TRIGGER IF EXISTS boom_stats", []).catch(() => 0)
    await db.execute("DROP TRIGGER IF EXISTS boom3", []).catch(() => 0)
  })

  it("el push inserta y encola pero NO escribe stats ni payload derivado", async () => {
    const { taskId, memberId } = await seedTaskWithMember("Desacople")

    const result = await ingestSheetPush({
      planilla: taskId,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` },
        { mail: "Juan Perez", inicio: `${date} 09:20:00`, fin: `${date} 09:25:00` },
      ],
    })
    assert.equal(result.insertadas, 2)
    assert.deepEqual(result.fechasRecalculadas, [date])

    // Lo que el push NO debe hacer (era lo que lo hacía lento):
    assert.equal(await statsCount(taskId), 0, "task_daily_stats intacto tras el push")
    assert.equal(await derivedRows(taskId), 0, "task_sheet_derived intacto tras el push")
    assert.deepEqual(await listRecomputeDates(taskId), [date], "la fecha queda encolada")
    void memberId
  })

  it("el drain recalcula y limpia lo procesado", async () => {
    const { taskId } = await seedTaskWithMember("Drain")
    await ingestSheetPush({
      planilla: taskId,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` },
        { mail: "Juan Perez", inicio: `${date} 09:20:00`, fin: `${date} 09:25:00` },
      ],
    })

    const drained = await drainRecomputeQueue()
    assert.deepEqual(drained, { tasks: 1, dates: 1, failed: 0 })
    assert.ok((await statsCount(taskId)) > 0, "el drain escribió los stats")
    assert.equal(await countRecomputeDates(taskId), 0, "la cola quedó limpia")
  })

  it("el payload derivado NO se escribe en el push (lo escribe el drain)", async () => {
    // El push deja el derivado como estaba; que el drain lo refresque es
    // cobertura del writer (`task-sheets-derived-payload.test.ts`), y en una
    // tarea sin links no hay nada que persistir. Lo que importa acá es la
    // garantía de que el push no adelanta ese trabajo.
    const { taskId } = await seedTaskWithMember("Derived")
    await ingestSheetPush({
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` }],
    })
    assert.equal(await derivedRows(taskId), 0, "el push no toca el payload derivado")
    assert.ok((await statsCount(taskId)) === 0, "ni los stats")

    await drainRecomputeQueue()
    assert.ok((await statsCount(taskId)) > 0, "el drain los escribió")
  })

  it("varias fechas encoladas para la misma tarea → UN drain las cubre todas", async () => {
    const { taskId } = await seedTaskWithMember("Coalesce")
    const d0 = addDays(date, -2)
    const d1 = addDays(date, -1)

    await ingestSheetPush({
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${d0} 09:00:00`, fin: `${d0} 09:05:00` }],
    })
    await ingestSheetPush({
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${d1} 09:00:00`, fin: `${d1} 09:05:00` }],
    })
    // Ambas fechas repetidas muchas veces (un día real trae cientos de pushes
    // sobre la misma fecha): la PK (task, date) las colapsa en dos filas.
    await enqueueRecomputeDates(taskId, [d0, d1, d0, d1])
    assert.deepEqual(await listRecomputeDates(taskId), [d0, d1])

    const drained = await drainRecomputeQueue()
    // `tasks: 1` es la prueba de la coalescencia: una sola tarea, un solo
    // summary, con la UNIÓN de las dos fechas.
    assert.deepEqual(drained, { tasks: 1, dates: 2, failed: 0 })
    assert.equal(await countRecomputeDates(taskId), 0)

    const dates = await query<{ date: string }>(
      "SELECT DISTINCT date FROM task_daily_stats WHERE task_id = ? ORDER BY date",
      [taskId],
    )
    assert.deepEqual(dates.map((r) => r.date), [d0, d1])
  })

  it("tareas distintas → un drain por tarea", async () => {
    const a = await seedTaskWithMember("DrainA")
    const b = await seedTaskWithMember("DrainB")

    await enqueueRecomputeDates(a.taskId, [date])
    await enqueueRecomputeDates(b.taskId, [date])

    const drained = await drainRecomputeQueue()
    assert.equal(drained.tasks, 2)
    assert.equal(drained.dates, 2)
    assert.equal(await countRecomputeDates(), 0)
  })

  it("drain con cola vacía es un no-op barato", async () => {
    await seedTaskWithMember("Noop")
    assert.deepEqual(await drainRecomputeQueue(), { tasks: 0, dates: 0, failed: 0 })
  })

  it("si el recompute falla, las fechas QUEDAN en la cola (y nunca lanza)", async () => {
    const { taskId } = await seedTaskWithMember("Fallo")
    await ingestSheetPush({
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` }],
    })
    assert.deepEqual(await listRecomputeDates(taskId), [date])

    // Trigger que aborta la escritura de stats: `recomputeTaskSheetDates`
    // lanza a mitad de camino (después de leer todo). El drain tiene que
    // reportar `failed` SIN borrar la fecha — y sin propagar el throw (no hay
    // try/catch alrededor de la llamada en este test).
    await db.execute({
      sql: `CREATE TRIGGER boom_stats BEFORE INSERT ON task_daily_stats
            BEGIN SELECT RAISE(ABORT, 'boom'); END`,
      args: [],
    })

    const drained = await drainRecomputeQueue()
    assert.equal(drained.failed, 1, "reporta el fallo sin lanzar")
    assert.equal(drained.tasks, 0, "no cuenta como tarea recomputada")
    assert.equal(drained.dates, 0)

    // La clave del contrato: la fecha SIGUE en la cola para el próximo tick.
    assert.deepEqual(await listRecomputeDates(taskId), [date])
    assert.equal(await countRecomputeDates(taskId), 1)
  })

  it("una tarea que falla no impide que las demás se recomputen", async () => {
    const buena = await seedTaskWithMember("Buena")
    const mala = await seedTaskWithMember("Mala")

    await ingestSheetPush({
      planilla: buena.taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` }],
    })
    await ingestSheetPush({
      planilla: mala.taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` }],
    })
    await db.execute({
      sql: `CREATE TRIGGER boom3 BEFORE INSERT ON task_daily_stats
            WHEN NEW.task_id = '${mala.taskId}'
            BEGIN SELECT RAISE(ABORT, 'boom3'); END`,
      args: [],
    })

    const drained = await drainRecomputeQueue()
    assert.equal(drained.failed, 1)
    assert.equal(drained.tasks, 1, "la tarea sana se recomputó igual")
    assert.equal(await countRecomputeDates(buena.taskId), 0, "y su cola se limpió")
    assert.equal(await countRecomputeDates(mala.taskId), 1, "la que falló reintenta")
  })

  it("tarea archivada → sus fechas se limpian (no hay nada que recalcular)", async () => {
    const { taskId } = await seedTaskWithMember("Archivada")
    await enqueueRecomputeDates(taskId, [date])
    await setTaskArchived(taskId, new Date().toISOString())

    const drained = await drainRecomputeQueue()
    assert.deepEqual(drained, { tasks: 0, dates: 0, failed: 0 })
    assert.equal(await countRecomputeDates(taskId), 0, "no se reintenta para siempre")
  })

  it("el drain es idempotente: correrlo dos veces no cambia nada", async () => {
    const { taskId } = await seedTaskWithMember("Idempotente")
    await ingestSheetPush({
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` }],
    })

    assert.deepEqual(await drainRecomputeQueue(), { tasks: 1, dates: 1, failed: 0 })
    assert.deepEqual(await drainRecomputeQueue(), { tasks: 0, dates: 0, failed: 0 })
  })

  it("un push duplicado reencola igual (durabilidad del corte)", async () => {
    // U3a-1: el encolado pasó de condicional ("si nada cambió, no recalcules")
    // a INCONDICIONAL por página. El trade: cuesta un recompute extra en cada
    // reenvío de una página 100% duplicada, y se acepta a cambio de que un
    // corte entre el INSERT y el encolado no deje una fecha sin recalcular
    // nunca; el reenvío es el camino de RECUPERACIÓN, no el normal.
    //
    // El arreglo ideal sería la atomicidad del insert+encolado, hoy no
    // alcanzable: `insertSheetRowsDrizzle` no es una sola transacción
    // (SELECT + INSERT por fila + backfill por chunk) y los repos no comparten
    // handle de transacción (el enqueue vive en otro repo del switch).
    // El ACK no cambia: `fechasRecalculadas` sigue significando "el push trajo
    // trabajo nuevo", así que un reenvío duplicado devuelve [].
    const { taskId } = await seedTaskWithMember("Dup")
    const body = {
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` }],
    }
    await ingestSheetPush(body)
    await drainRecomputeQueue()

    const second = await ingestSheetPush(body)
    assert.equal(second.insertadas, 0)
    assert.deepEqual(second.fechasRecalculadas, [], "el ACK no cambia: sin trabajo nuevo")
    // Invariante nueva: la fecha vuelve a quedar encolada y el drain la cubre,
    // aunque todas las filas ya existían.
    assert.equal(await countRecomputeDates(taskId), 1, "el reenvío duplicado reencola la fecha")
    assert.deepEqual(await drainRecomputeQueue(), { tasks: 1, dates: 1, failed: 0 })
    assert.equal(await countRecomputeDates(taskId), 0, "el drain limpió la fecha reencolada")
  })
})
