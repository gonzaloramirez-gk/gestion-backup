/**
 * Cobertura unificada anti-phantoms (capas 1 y 2): si la persona trabajaba en
 * OTRA iniciativa durante la ventana (planilla o plataforma, cualquier
 * schema), es un cambio, no un bache. Sin la cobertura, rotar A→B→A genera un
 * bache fantasma en A durante el trabajo en B (y viceversa): el tiempo figura
 * como trabajo en B Y como bache en A (doble conteo).
 *
 * - Capa 1 (`aggregateBachesOverview`): el mapa `coverage` suma ventanas de
 *   trabajo Supabase (todas las schemas, `taskId: "supabase:<id>"`); los
 *   baches Supabase se chequean con la MISMA semántica exacta que planilla
 *   (`isCoveredByWindows` + `continue`: overlap estricto de interiores, el
 *   borde NO cubre, sin prorrateo — el gap entero se descarta). Los baches de
 *   planilla ganan cobertura cross-source con el mismo mapa/loop.
 * - Capa 2 (`getBacheWindowsCore` supabase): misma semántica en el
 *   click-through (carga los intervalos de otros schemas de la persona).
 *
 * Patrón mixto: agregación pura sin BD + e2e contra temp-file libsql
 * (harness de tests/baches-overview.test.ts) para el pipeline real
 * (`buildSupabaseBaches` + diálogos).
 */
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import {
  aggregateBachesOverview,
  type BacheCelulaGroup,
  type BacheItem,
  type BacheTaskEntry,
  type SupabaseBacheEntry,
} from "@/lib/services/baches-overview"
import { getPmBachesOverview } from "@/lib/services/baches-overview"
import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const DATE = "2026-08-25"

type MiniRow = { memberId: string; date: string; timestampStart: string; timestampEnd: string }

function bache(date: string, from: string, to: string, seconds: number): BacheItem {
  return { date, from, to, seconds, justified: false, justificationMotive: null }
}

function cov(date: string, fromH: number, fromM: number, toH: number, toM: number): { date: string; startSec: number; endSec: number } {
  return { date, startSec: fromH * 3600 + fromM * 60, endSec: toH * 3600 + toM * 60 }
}

function supaEntry(
  personKey: string,
  taskId: string,
  baches: BacheItem[],
  coverage: Array<{ date: string; startSec: number; endSec: number }>,
  /** Nombre display de la iniciativa (default: el taskId). */
  title?: string,
): SupabaseBacheEntry {
  return { personKey, displayName: personKey, celula: "Alfa", taskId, taskTitle: title ?? taskId, baches, coverage }
}

function pureOverview(
  supaEntries: SupabaseBacheEntry[],
  opts?: {
    members?: Array<{ id: string; personId: string | null }>;
    rowsByTask?: ReadonlyMap<string, MiniRow[]>;
    taskIds?: string[];
    /** Título display por taskId de planilla (default: el id). */
    taskTitles?: Record<string, string>;
  },
): BacheCelulaGroup[] {
  const members = (opts?.members ?? [{ id: "m1", personId: "p1" }]).map((m) => ({
    id: m.id,
    name: m.id,
    displayName: m.id,
    personId: m.personId,
    celula: "Alfa",
  }))
  const taskIds = opts?.taskIds ?? ["t1"]
  return aggregateBachesOverview({
    tasks: taskIds.map((id) => ({ id, title: opts?.taskTitles?.[id] ?? id, maxGapToleranceSeconds: 120 })),
    members,
    rowsByTask: (opts?.rowsByTask ?? new Map()) as never,
    busy: new Map(),
    scopeCelulas: ["Alfa"],
    supabaseBaches: supaEntries,
  })
}

function personOf(groups: BacheCelulaGroup[], key = "p1") {
  const person = groups.flatMap((g) => g.persons).find((p) => p.key === key)
  assert.ok(person, `persona ${key} ausente`)
  return person
}

function taskOf(person: { tasks: BacheTaskEntry[] }, taskId: string): BacheTaskEntry {
  const task = person.tasks.find((entry) => entry.taskId === taskId)
  assert.ok(task, `tarea ${taskId} ausente`)
  return task
}

describe("capa 1 pura — hopping A→B→A no genera phantoms", () => {
  it("gap en A durante trabajo en B se descarta; el self de B queda", () => {
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "09:05", "09:40", 35 * 60)], [cov(DATE, 9, 0, 9, 5), cov(DATE, 9, 40, 9, 45)]),
      supaEntry("p1", "supabase:b", [bache(DATE, "09:15", "09:35", 20 * 60)], [cov(DATE, 9, 15, 9, 35)]),
    ])
    const person = personOf(groups)
    // El gap de A (35′) solo pierde los 20′ realmente trabajados en B: quedan
    // 15′ de bache. El self de B (20′) sigue.
    assert.equal(person.totalSeconds, 35 * 60)
    assert.equal(person.netSeconds, 35 * 60)
    assert.equal(person.bacheCount, 2)
    const taskA = taskOf(person, "supabase:a")
    assert.equal(taskA.baches.length, 1)
    assert.equal(taskA.baches[0]?.seconds, 15 * 60)
    assert.deepEqual(taskA.switches, [
      { date: DATE, from: "09:15", to: "09:35", seconds: 20 * 60, coveredBy: ["supabase:b"] },
    ])
    assert.equal(person.switchCount, 1)
    assert.equal(person.switchSeconds, 20 * 60)
    const taskB = taskOf(person, "supabase:b")
    assert.equal(taskB.switches.length, 0)
  })

  it("anulación mutua (2 schemas): ambos gaps cubiertos → cero baches, dos switches", () => {
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "10:00", "10:30", 30 * 60)], [cov(DATE, 10, 40, 10, 50)]),
      supaEntry("p1", "supabase:b", [bache(DATE, "10:35", "11:00", 25 * 60)], [cov(DATE, 10, 10, 10, 20)]),
    ])
    // A conserva 20′ (10′ cubiertos por B) y B conserva 15′ (10′ por A):
    // métricas = remanentes reales, switches = tramos realmente cubiertos.
    const person = personOf(groups)
    assert.equal(person.totalSeconds, 35 * 60)
    assert.equal(person.bacheCount, 2)
    assert.equal(person.netSeconds, 35 * 60)
    assert.equal(person.netCount, 2)
    assert.equal(person.switchCount, 2)
    assert.equal(person.switchSeconds, 20 * 60)
    assert.deepEqual(taskOf(person, "supabase:a").switches.map((s) => s.coveredBy), [["supabase:b"]])
    assert.deepEqual(taskOf(person, "supabase:b").switches.map((s) => s.coveredBy), [["supabase:a"]])
  })

  it("3 schemas: C cubre a A, B intacto", () => {
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "10:00", "10:30", 30 * 60)], []),
      supaEntry("p1", "supabase:b", [bache(DATE, "14:00", "14:20", 20 * 60)], []),
      supaEntry("p1", "supabase:c", [], [cov(DATE, 10, 10, 10, 20)]),
    ])
    const person = personOf(groups)
    // Entrada sin baches igual aporta cobertura (diseño del pre-pass). A
    // conserva 20′ (10′ cubiertos por C); B queda intacto (20′).
    assert.equal(person.totalSeconds, 40 * 60)
    assert.equal(person.bacheCount, 2)
    const taskB = taskOf(person, "supabase:b")
    assert.equal(taskB.baches.length, 1)
    assert.equal(taskB.switches.length, 0)
    assert.deepEqual(taskOf(person, "supabase:a").switches.map((s) => s.coveredBy), [["supabase:c"]])
    // La entrada que solo aporta cobertura no se lista (sin baches ni switches).
    assert.equal(person.tasks.some((task) => task.taskId === "supabase:c"), false)
  })

  it("ociosidad real (sin trabajo en ningún schema) sigue siendo bache", () => {
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "10:00", "10:30", 30 * 60)], []),
      supaEntry("p1", "supabase:b", [], [cov(DATE, 14, 0, 14, 10)]),
    ])
    const person = personOf(groups)
    assert.equal(person.totalSeconds, 30 * 60)
    assert.equal(person.switchCount, 0)
    const taskA = taskOf(person, "supabase:a")
    assert.equal(taskA.baches.length, 1)
    assert.deepEqual(taskA.switches, [])
  })
})

describe("capa 1 pura — cross-source planilla↔Supabase", () => {
  function sheetsRows(): ReadonlyMap<string, MiniRow[]> {
    // Gap de planilla 09:05→09:30 (25 min).
    return new Map([
      ["t1", [
        { memberId: "m1", date: DATE, timestampStart: `${DATE} 09:00:00`, timestampEnd: `${DATE} 09:05:00` },
        { memberId: "m1", date: DATE, timestampStart: `${DATE} 09:30:00`, timestampEnd: `${DATE} 09:40:00` },
      ]],
    ])
  }

  it("trabajo Supabase cubre bache de planilla (el phantom desaparece)", () => {
    const groups = pureOverview(
      [supaEntry("p1", "supabase:s1", [], [cov(DATE, 9, 20, 9, 30)])],
      { rowsByTask: sheetsRows() },
    )
    // El gap 09:05→09:30 (25′) pierde los 10′ reales de 09:20–09:30: quedan
    // 15′ de bache + el remanente INTRA de la fila (600 − 120 = 480 s).
    const person = personOf(groups)
    assert.equal(person.totalSeconds, 15 * 60 + 8 * 60)
    assert.equal(person.netSeconds, 15 * 60 + 8 * 60)
    const task = taskOf(person, "t1")
    assert.equal(task.baches.length, 1)
    assert.equal(task.baches[0]?.seconds, 15 * 60)
    assert.equal(task.excessSeconds, 8 * 60)
    assert.deepEqual(task.switches, [
      { date: DATE, from: "09:20", to: "09:30", seconds: 10 * 60, coveredBy: ["supabase:s1"] },
    ])
  })

  it("trabajo de planilla cubre bache Supabase (dirección inversa)", () => {
    const groups = pureOverview(
      [supaEntry("p1", "supabase:s1", [bache(DATE, "09:05", "09:20", 15 * 60)], [cov(DATE, 9, 0, 9, 5), cov(DATE, 9, 20, 9, 25)])],
      { rowsByTask: sheetsRows() },
    )
    // Gap Supabase 09:05→09:20: el borde 09:20 NO cubre → se conserva entero.
    // El gap de planilla 09:05→09:30 pierde solo 09:20–09:25 (5′) → 20′ +
    // remanente intra de 8′. Total: 15 + 20 + 8 = 43′.
    const person = personOf(groups)
    assert.equal(person.totalSeconds, 15 * 60 + 20 * 60 + 8 * 60)
    const supaTask = taskOf(person, "supabase:s1")
    assert.equal(supaTask.baches.length, 1)
    assert.equal(supaTask.switches.length, 0)
    const t1 = taskOf(person, "t1")
    assert.equal(t1.baches.length, 1)
    assert.equal(t1.baches[0]?.seconds, 20 * 60)
    assert.equal(t1.excessSeconds, 8 * 60)
    assert.deepEqual(t1.switches.map((s) => s.coveredBy), [["supabase:s1"]])
  })
})

describe("capa 1 pura — bordes y semántica espejo de planilla", () => {
  it("tocarse justo en el borde NO cubre", () => {
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "10:00", "10:10", 10 * 60)], []),
      supaEntry("p1", "supabase:b", [], [cov(DATE, 10, 10, 10, 20)]),
    ])
    const person = personOf(groups)
    assert.equal(person.totalSeconds, 10 * 60)
    assert.equal(person.switchCount, 0)
  })

  it("overlap mínimo prorratea: 1′ cubierto deja 10′ de bache", () => {
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "10:00", "10:11", 11 * 60)], []),
      supaEntry("p1", "supabase:b", [], [cov(DATE, 10, 10, 10, 20)]),
    ])
    // 1 min de overlap sobre 11 → quedan 10′ (sigue siendo bache) y el switch
    // reporta solo el minuto real.
    const person = personOf(groups)
    assert.equal(person.totalSeconds, 10 * 60)
    assert.equal(person.netCount, 1)
    const task = taskOf(person, "supabase:a")
    assert.equal(task.baches[0]?.seconds, 10 * 60)
    assert.equal(task.switches.length, 1)
    assert.equal(task.switches[0]?.seconds, 60)
  })
})

describe("switches visibles (front) — nombres y multi-fuente", () => {
  it("caso CBT: bache en 'CBT TIK TOK MEXICO' cubierto por 'CBT T01 - legacy'", () => {
    const groups = pureOverview([
      supaEntry(
        "p1",
        "supabase:tiktok",
        [bache(DATE, "11:05", "11:55", 50 * 60)],
        [cov(DATE, 10, 0, 10, 5), cov(DATE, 12, 0, 12, 5)],
        "CBT TIK TOK MEXICO",
      ),
      supaEntry(
        "p1",
        "supabase:legacy",
        [bache(DATE, "11:05", "11:35", 30 * 60)],
        [cov(DATE, 11, 5, 11, 35)],
        "CBT T01 - legacy",
      ),
    ])
    const person = personOf(groups)
    // El hueco de TikTok pierde los 30′ reales del legacy: quedan 20′ de bache
    // y el switch con el nombre visible.
    const tiktok = taskOf(person, "supabase:tiktok")
    assert.equal(tiktok.baches.length, 1)
    assert.equal(tiktok.baches[0]?.seconds, 20 * 60)
    assert.deepEqual(tiktok.switches, [
      { date: DATE, from: "11:05", to: "11:35", seconds: 30 * 60, coveredBy: ["CBT T01 - legacy"] },
    ])
    // Y el self del legacy sigue siendo bache (con su permitido flexible).
    const legacy = taskOf(person, "supabase:legacy")
    assert.equal(legacy.baches.length, 1)
    assert.equal(legacy.switches.length, 0)
  })

  it("gap cubierto por DOS fuentes → coveredBy con ambos nombres, sin duplicados", () => {
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "14:00", "14:40", 40 * 60)], [], "Iniciativa A"),
      // B cubre 14:00–14:10 con DOS ventanas propias (mismo nombre: dedupe) y C
      // cubre 14:15–14:25: el gap lo cubren B y C.
      supaEntry("p1", "supabase:b", [], [cov(DATE, 14, 0, 14, 5), cov(DATE, 14, 5, 14, 10)], "Iniciativa B"),
      supaEntry("p1", "supabase:c", [], [cov(DATE, 14, 15, 14, 25)], "Iniciativa C"),
    ])
    const person = personOf(groups)
    const task = taskOf(person, "supabase:a")
    assert.equal(task.baches[0]?.seconds, 20 * 60)
    assert.deepEqual(task.switches, [
      { date: DATE, from: "14:00", to: "14:25", seconds: 20 * 60, coveredBy: ["Iniciativa B", "Iniciativa C"] },
    ])
    assert.equal(person.switchCount, 1)
  })

  it("criterio de aceptación: los totales valen lo mismo que antes de exponer switches", () => {
    // Un gap cubierto + uno ocioso. Valores esperados ANTES de este cambio
    // (los mismos que ya fijaba la suite de cobertura): 1 bache de 30 min.
    const groups = pureOverview([
      supaEntry(
        "p1",
        "supabase:a",
        [bache(DATE, "09:00", "09:30", 30 * 60), bache(DATE, "10:00", "10:40", 40 * 60)],
        [],
        "Iniciativa A",
      ),
      supaEntry("p1", "supabase:b", [], [cov(DATE, 10, 10, 10, 20)], "Iniciativa B"),
    ])
    const person = personOf(groups)
    const task = taskOf(person, "supabase:a")
    // Literales: 2 gaps (30′ ocioso + 30′ remanente del parcial), 10′ cubiertos.
    assert.equal(task.bacheCount, 2)
    assert.equal(task.totalSeconds, 60 * 60)
    assert.equal(task.netCount, 2)
    assert.equal(task.netSeconds, 60 * 60)
    assert.equal(task.justifiedSeconds, 0)
    assert.equal(person.bacheCount, 2)
    assert.equal(person.totalSeconds, 60 * 60)
    assert.equal(person.netCount, 2)
    assert.equal(person.netSeconds, 60 * 60)
    assert.equal(person.switchCount, 1)
    assert.equal(person.switchSeconds, 10 * 60)
    const [group] = groups
    assert.ok(group)
    assert.equal(group.bacheCount, 2)
    assert.equal(group.totalSeconds, 60 * 60)
    assert.equal(group.netCount, 2)
    assert.equal(group.netSeconds, 60 * 60)
    assert.equal(group.switchCount, 1)
    assert.equal(group.switchSeconds, 10 * 60)
  })

  it("gap NO cubierto sigue siendo bache normal y no aparece en switches", () => {
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "14:00", "14:30", 30 * 60)], [], "Iniciativa A"),
      supaEntry("p1", "supabase:b", [], [cov(DATE, 16, 0, 16, 10)], "Iniciativa B"),
    ])
    const person = personOf(groups)
    const task = taskOf(person, "supabase:a")
    assert.equal(task.baches.length, 1)
    assert.deepEqual(task.switches, [])
    assert.equal(task.switchCount, 0)
    assert.equal(person.switchCount, 0)
  })

  it("cobertura parcial (63%) → prorrateo: 11′ siguen siendo bache", () => {
    // Gap 30 min cubierto por 19 min (63 %): quedan 11′ de bache.
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "14:00", "14:30", 30 * 60)], [], "Iniciativa A"),
      supaEntry("p1", "supabase:b", [], [cov(DATE, 14, 5, 14, 24)], "Iniciativa B"),
    ])
    const person = personOf(groups)
    const task = taskOf(person, "supabase:a")
    assert.equal(task.baches.length, 1)
    assert.equal(task.baches[0]?.seconds, 11 * 60)
    assert.equal(task.switches.length, 1)
    assert.equal(task.switches[0]?.seconds, 19 * 60)
    assert.equal(person.totalSeconds, 11 * 60)
    assert.equal(person.switchSeconds, 19 * 60)
  })

  it("trabajo de PLANILLA cubre hueco Supabase: el nombre visible es el título de la tarea", () => {
    const rowsByTask = new Map([
      ["t1", [
        // Trabajo de planilla 10:10–10:20 (cubre el hueco de la iniciativa).
        { memberId: "m1", date: DATE, timestampStart: `${DATE} 10:10:00`, timestampEnd: `${DATE} 10:20:00` },
      ]],
    ])
    const groups = pureOverview([supaEntry("p1", "supabase:a", [bache(DATE, "10:00", "10:40", 40 * 60)], [], "Iniciativa A")], {
      rowsByTask,
      taskTitles: { t1: "Planilla Legacy" },
    })
    const person = personOf(groups)
    const task = taskOf(person, "supabase:a")
    assert.equal(task.baches[0]?.seconds, 30 * 60)
    assert.deepEqual(task.switches, [
      { date: DATE, from: "10:10", to: "10:20", seconds: 10 * 60, coveredBy: ["Planilla Legacy"] },
    ])
    // La tarea de planilla no tiene baches ni switches propios (ese día solo
    // aporta cobertura), pero su fila 10:10→10:20 (600 s) deja un remanente
    // intra de 8 min (600 − 120) — el modelo overtime lo vuelve visible.
    const legacy = taskOf(person, "t1")
    assert.equal(legacy.baches.length, 0)
    assert.equal(legacy.switches.length, 0)
    assert.equal(legacy.excessSeconds, 8 * 60)
  })
})

describe("capa 1 pura — flex-break sobre sobrevivientes (orden: cobertura antes que flex)", () => {
  it("el gap cubierto no consume el permitido; el sobreviviente sí", () => {
    const groups = pureOverview([
      supaEntry(
        "p1",
        "supabase:a",
        [bache(DATE, "11:05", "11:18", 13 * 60), bache(DATE, "11:30", "12:00", 30 * 60)],
        [],
      ),
      supaEntry("p1", "supabase:b", [], [cov(DATE, 11, 5, 11, 18)]),
    ])
    const person = personOf(groups)
    const task = person.tasks.find((t) => t.taskId === "supabase:a")
    assert.ok(task)
    // El primero (13 min) cayó por cobertura; el segundo (30 min) queda neto
    // (breaks fijos: 11:30-12:00 no pisa pausas).
    assert.equal(task.baches.length, 1)
    assert.equal(task.baches[0].from, "11:30")
    assert.equal(task.netSeconds, 30 * 60)
    assert.equal(task.netCount, 1)
  })
})

describe("capa 1 pura — identidad solo por personId", () => {
  it("miembro planilla sin link (member:x) no recibe cobertura Supabase", () => {
    const rowsByTask = new Map([
      ["t1", [
        { memberId: "m2", date: DATE, timestampStart: `${DATE} 09:00:00`, timestampEnd: `${DATE} 09:05:00` },
        { memberId: "m2", date: DATE, timestampStart: `${DATE} 09:30:00`, timestampEnd: `${DATE} 09:40:00` },
      ]],
    ])
    const groups = pureOverview(
      [supaEntry("p1", "supabase:s1", [], [cov(DATE, 9, 20, 9, 30)])],
      {
        members: [
          { id: "m1", personId: "p1" },
          { id: "m2", personId: null },
        ],
        rowsByTask,
      },
    )
    // member:m2 nunca matchea el personId p1: su gap 09:05→09:30 queda intacto
    // (sub-cobertura segura documentada, sin matchs forzados) MÁS el remanente
    // intra de la fila 09:30→09:40 (600 − 120 = 480).
    const person = personOf(groups, "member:m2")
    assert.equal(person.totalSeconds, 25 * 60 + 8 * 60)
    assert.equal(person.tasks.length, 1)
  })
})

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedMember(userId: string, name: string): Promise<string> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

async function seedPerson(id: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString(), email],
  })
}

/** Hopping Legacy→TikTok→Legacy del mismo usuario y día (caso CBT). */
async function seedHopping(): Promise<void> {
  await seedUser("u-alfa", "alfa", "Alfa")
  await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
  await seedMember("u-alfa", "Juan Muñoz")
  await upsertInitiative({ schemaId: "s-a", name: "Legacy" })
  await upsertInitiative({ schemaId: "s-b", name: "TikTok Mexico" })
  // Schema A: trabajo 11:00–11:05 y 11:55–12:00 → gap 11:05–11:55 (50 min).
  await upsertDelivery({
    eventId: 1, schemaId: "s-a", taskId: "t1",
    rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz",
    submittedAt: "2026-08-25T14:05:00.000Z", // 11:05 ART
    durationSeconds: 300,
  })
  await upsertDelivery({
    eventId: 2, schemaId: "s-a", taskId: "t2",
    rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz",
    submittedAt: "2026-08-25T15:00:00.000Z", // 12:00 ART → inicio 11:55 ART
    durationSeconds: 300,
  })
  // Schema B: tarea abierta 11:05–11:35 (self 30, con flex de mañana) en el
  // medio del gap de A.
  await upsertDelivery({
    eventId: 3, schemaId: "s-b", taskId: "t3",
    rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz",
    submittedAt: "2026-08-25T14:35:00.000Z", // 11:35 ART
    durationSeconds: 1800,
  })
}

describe("e2e hopping — overview sin phantoms (capas 1)", () => {
  it("A→B→A: el gap de A cubierto por B desaparece; el self de B queda neto fijo", async () => {
    await seedHopping()
    const groups = await getPmBachesOverview(DATE, DATE)
    assert.equal(groups.length, 1)
    const [first] = groups[0].persons
    assert.equal(first?.displayName, "Juan Muñoz")
    // B cubre 11:15–11:35 de A (20′): A conserva 20′ de bache. El self de B es
    // su remanente neto (20′ netos − M=2′ = 18′). A t2 (11:55–12:00) aporta
    // 180 s de cortito; A t1 cae dentro del break fijo (neto 0).
    const person = personOf(groups, "juan.munoz")
    assert.equal(person.totalSeconds, 1200 + 1080 + 180)
    assert.equal(person.netSeconds, 1200 + 1080 + 180)
    assert.equal(person.netCount, 2)
    const taskB = taskOf(person, "supabase:s-b")
    assert.equal(taskB.baches.length, 1)
    assert.equal(taskB.switches.length, 0)
    const taskA = taskOf(person, "supabase:s-a")
    assert.equal(taskA.baches.length, 1)
    assert.equal(taskA.baches[0]?.seconds, 20 * 60)
    assert.deepEqual(taskA.switches, [
      { date: DATE, from: "11:15", to: "11:35", seconds: 20 * 60, coveredBy: ["TikTok Mexico"] },
    ])
    assert.equal(person.switchCount, 1)
    assert.equal(person.switchSeconds, 20 * 60)
  })
})

describe("render (lista) — días con baches y cambios de iniciativa", () => {
  // `taskDays` vive en un componente client (importa UI + actions): se carga por
  // require (mismo patrón que `toTaskViews` en tests/baches-canonical.test.ts)
  // para ejercitar la unión de días del render sin montar React. Desde WU2
  // (seguimiento-baches-consistency) vive en `excess-by-period.tsx`, compartido
  // con el detalle de /seguimiento.
  const req = createRequire(import.meta.url)
  const { taskDays } = req("../components/feature/baches/excess-by-period.tsx") as {
    taskDays: (task: {
      taskId: string
      taskTitle: string
      baches: BacheItem[]
      switches: Array<{ date: string; from: string; to: string; seconds: number; coveredBy: string[] }>
    }) => Array<{ date: string; totalSeconds: number; baches: BacheItem[]; switches: Array<{ date: string }> }>
  }

  function taskWith(dates: { bacheDates?: string[]; switchDates?: string[] }) {
    return {
      taskId: "t1",
      taskTitle: "Tarea",
      baches: (dates.bacheDates ?? []).map((date) => bache(date, "09:00", "09:30", 30 * 60)),
      switches: (dates.switchDates ?? []).map((date) => ({
        date,
        from: "11:00",
        to: "11:50",
        seconds: 50 * 60,
        coveredBy: ["Otra iniciativa"],
      })),
    }
  }

  it("un día con SOLO cambios de iniciativa se lista (caso 'no hay bache, ¿por qué?')", () => {
    const days = taskDays(taskWith({ switchDates: ["2026-08-25"] }))
    assert.equal(days.length, 1)
    assert.equal(days[0]?.date, "2026-08-25")
    assert.equal(days[0]?.baches.length, 0)
    assert.equal(days[0]?.totalSeconds, 0)
    assert.equal(days[0]?.switches.length, 1)
  })

  it("días con baches y cambios se fusionan por fecha, en orden cronológico", () => {
    const days = taskDays(
      taskWith({
        bacheDates: ["2026-08-25", "2026-08-27"],
        switchDates: ["2026-08-25", "2026-08-26"],
      }),
    )
    assert.deepEqual(
      days.map((day) => day.date),
      ["2026-08-25", "2026-08-26", "2026-08-27"],
    )
    // El día mixto lleva ambas listas; el de solo-cambios y el de solo-baches, una.
    assert.equal(days[0]?.baches.length, 1)
    assert.equal(days[0]?.switches.length, 1)
    assert.equal(days[1]?.baches.length, 0)
    assert.equal(days[1]?.switches.length, 1)
    assert.equal(days[2]?.baches.length, 1)
    assert.equal(days[2]?.switches.length, 0)
  })

  it("sin baches ni cambios no hay días que renderizar", () => {
    assert.deepEqual(taskDays(taskWith({})), [])
  })
})

describe("día denso de plataforma (sin baches propios) — la cobertura no se cae", () => {
  /**
   * Regresión 2026-09-16 (parity sobre copia de prod): `buildSupabaseBaches`
   * descartaba las entradas sin baches, así que un día de trabajo DENSO en la
   * iniciativa (sin baches propios ≥10 min) no aportaba su cobertura y el hueco
   * de planilla volvía como phantom en el overview (mientras el writer de stats
   * ya lo había descartado). Acá: Supabase trabajando continuo 09:00→09:45 y un
   * hueco de planilla 09:05→09:30 en el medio.
   */
  it("trabajo continuo en la iniciativa cubre el hueco de planilla (switch, sin phantom)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("ana.perez", "Ana Perez", "ana.perez@grupokelsoft.com")
    const memberId = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla Densa" })
    await insertSheetRows(task.id, [
      { memberId, date: DATE, result: "done", timestampStart: `${DATE} 09:00:00`, timestampEnd: `${DATE} 09:05:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId, date: DATE, result: "done", timestampStart: `${DATE} 09:30:00`, timestampEnd: `${DATE} 09:40:00`, elapsedSeconds: 60, sortOrder: 2 },
    ])
    await upsertInitiative({ schemaId: "s-densa", name: "Legacy" })
    // Tiling 09:00→09:45 ART (12:00→12:45 UTC) sin huecos: cada entrega de 5'
    // cierra exactamente donde empieza la siguiente ⇒ cero baches propios.
    for (let tick = 0; tick < 9; tick += 1) {
      await upsertDelivery({
        eventId: 100 + tick,
        schemaId: "s-densa",
        taskId: `t${tick}`,
        rpcUsername: "ana.perez",
        rpcFullName: "Ana Perez",
        submittedAt: new Date(Date.UTC(2026, 7, 25, 12, 5 + tick * 5)).toISOString(),
        durationSeconds: 300,
      })
    }

    const groups = await getPmBachesOverview(DATE, DATE)
    const person = personOf(groups, "ana.perez")
    // Modelo intra (2026-11-13): el día denso ya no es 0 — las tareas de 5 min
    // aportan su remanente `300 − 120 = 180 s` (las que no pisan la planilla).
    // La cobertura sigue viva: el hueco de planilla es un switch, no inactividad.
    assert.equal(person.totalSeconds, 720)
    assert.equal(person.bacheCount, 0)
    assert.equal(person.switchCount, 1)
    const planilla = taskOf(person, task.id)
    assert.equal(planilla.baches.length, 0)
    assert.deepEqual(planilla.switches, [
      { date: DATE, from: "09:05", to: "09:30", seconds: 25 * 60, coveredBy: ["Legacy"] },
    ])
    // La iniciativa ahora se lista por su remanente intra (antes era cobertura pura).
    const densa = taskOf(person, "supabase:s-densa")
    assert.equal(densa.excessSeconds, 720)
  })
})

describe("capa 2 — diálogo Supabase coverage-aware + switches visibles", () => {  it("diálogo de A: gap cubierto por B → cero ventanas y el switch con el nombre de B", async () => {
    await seedHopping()
    const dialogA = await getBacheWindowsCore("supabase:s-a", "", DATE, DATE, null, "juan.munoz")
    assert.equal(dialogA.ok, true)
    if (!dialogA.ok) return
    // El gap neto fijo 11:15–11:55 pierde los 20′ reales de s-b: quedan 20′ de
    // bache y el switch con el nombre display del catálogo. (`fromMs`/`toMs`
    // exactos viajan aparte para la cobertura del diálogo: se comparan solo los
    // campos de display, como en la ventana de abajo.)
    assert.equal(dialogA.data.windows.length, 1)
    assert.equal(dialogA.data.windows[0]?.minutes, 20)
    assert.deepEqual(
      dialogA.data.switches.map(({ date, from, to, seconds, coveredBy }) => ({ date, from, to, seconds, coveredBy })),
      [{ date: DATE, from: "11:15", to: "11:35", seconds: 20 * 60, coveredBy: ["TikTok Mexico"] }],
    )
    assert.equal(dialogA.data.totalMinutes, 20)

    const dialogB = await getBacheWindowsCore("supabase:s-b", "", DATE, DATE, null, "juan.munoz")
    assert.equal(dialogB.ok, true)
    if (!dialogB.ok) return
    // El self de B es su remanente (20′ netos por el break 11:00-11:15 − M=2′).
    assert.equal(dialogB.data.windows.length, 1)
    assert.deepEqual(
      { from: dialogB.data.windows[0].from, to: dialogB.data.windows[0].to, minutes: dialogB.data.windows[0].minutes },
      { from: "11:05", to: "11:35", minutes: 18 },
    )
    assert.equal(dialogB.data.totalMinutes, 18)
    // Nada cubierto en B: sin switches.
    assert.deepEqual(dialogB.data.switches, [])
  })

  it("sin cobertura: el hueco sigue siendo ventana de bache y no hay switches", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("ana.sola", "Ana Sola", "ana.sola@grupokelsoft.com")
    await seedMember("u-alfa", "Ana Sola")
    await upsertInitiative({ schemaId: "s-solo", name: "Iniciativa Sola" })
    await upsertDelivery({
      eventId: 11, schemaId: "s-solo", taskId: "t1",
      rpcUsername: "ana.sola", rpcFullName: "Ana Sola",
      submittedAt: "2026-08-25T13:05:00.000Z", // 10:05 ART
      durationSeconds: 300,
    })
    await upsertDelivery({
      eventId: 12, schemaId: "s-solo", taskId: "t2",
      rpcUsername: "ana.sola", rpcFullName: "Ana Sola",
      submittedAt: "2026-08-25T13:40:00.000Z", // 10:40 ART → inicio 10:35 ART
      durationSeconds: 300,
    })

    const dialog = await getBacheWindowsCore("supabase:s-solo", "", DATE, DATE, null, "ana.sola")
    assert.equal(dialog.ok, true)
    if (!dialog.ok) return
    assert.equal(dialog.data.windows.length, 1)
    assert.equal(dialog.data.windows[0].minutes, 30)
    assert.deepEqual(dialog.data.switches, [])
  })

  it("path planilla del diálogo: sin switches (no filtra cobertura por diseño)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const memberId = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    await insertSheetRows(task.id, [
      { memberId, date: DATE, result: "done", timestampStart: `${DATE} 09:00:00`, timestampEnd: `${DATE} 09:05:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId, date: DATE, result: "done", timestampStart: `${DATE} 09:30:00`, timestampEnd: `${DATE} 09:40:00`, elapsedSeconds: 60, sortOrder: 2 },
    ])
    const dialog = await getBacheWindowsCore(task.id, memberId, DATE, DATE)
    assert.equal(dialog.ok, true)
    if (!dialog.ok) return
    assert.equal(dialog.data.windows.length, 1)
    assert.deepEqual(dialog.data.switches, [])
  })
})
