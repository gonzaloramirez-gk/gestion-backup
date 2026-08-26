/**
 * Seed demo completo — datos de prueba para todo el flujo:
 *
 *   Supervisores/PM:
 *     demosuper / demosuper   (supervisor, célula "Demo")
 *     demopm    / demopm      (PM)
 *
 *   Contenido (1 célula "Demo", 8 usuarios):
 *     - Tareas con planilla (M6 y Shipping) con registros del 1 al 12 ago
 *       (task_sheet_rows + task_daily_stats + cobertura de jornada)
 *     - Asistencias simuladas (marcas de presencia por día)
 *     - login_logs simulados como si entraron por Google (hora + IP)
 *     - Banco de tareas diarias (3 tareas) asignadas a los 12 días,
 *       con eventos de apertura simulados (primera apertura + hora)
 *
 * Requiere BD local vacía (o corre encima — todo es upsert/idempotente
 * salvo los logs de apertura que se recrean por fecha).
 *
 * Run: npx tsx scripts/seed-demo.ts
 */
import { randomUUID } from "node:crypto"

import { getDb } from "../lib/db/connection"
import { hashPassword } from "../lib/auth-password"
import { insertUser, updateCelula } from "../lib/db/repos/users"
import { insertMember } from "../lib/db/repos/members"
import { markAttendance } from "../lib/db/repos/attendance"
import { insertLog } from "../lib/db/repos/login-logs"
import { createBankTask } from "../lib/db/repos/task-bank"
import { assignMany } from "../lib/db/repos/task-assignments"
import { recordOpen } from "../lib/db/repos/task-open-events"
import { insertTask } from "../lib/db/repos/tasks"
import { insertSheetRows, replaceTaskSheetMembers, upsertDayStat } from "../lib/db/repos/task-sheets"
import { mutate, queryOne } from "../lib/db/query"
import { todayISO } from "../lib/domain/date"
import { normalizePersonName } from "../lib/domain/person"
import { gapBetweenRows } from "../lib/services/task-sheets"
import { BACHE_MIN_SECONDS } from "../lib/domain/baches"

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CELULA = "Demo"

const USERS = [
  { id: "user-demo1", name: "Ana Videla", role: "M6", email: "ana.videla@grupokelsoft.com", color: "#0ea5e9" },
  { id: "user-demo2", name: "Martín Costa", role: "M6", email: "martin.costa@grupokelsoft.com", color: "#22c55e" },
  { id: "user-demo3", name: "Eliana Loza", role: "M6", email: "eliana.loza@grupokelsoft.com", color: "#eab308" },
  { id: "user-demo4", name: "Sofía López", role: "M6", email: "sofia.lopez@grupokelsoft.com", color: "#f97316" },
  { id: "user-demo5", name: "Diego Ortino", role: "Shipping", email: "diego.ortino@grupokelsoft.com", color: "#8b5cf6" },
  { id: "user-demo6", name: "Antonella Rossi", role: "Shipping", email: "antonella.rossi@grupokelsoft.com", color: "#ec4899" },
  { id: "user-demo7", name: "Iara Aguilar", role: "Shipping", email: "iara.aguilar@grupokelsoft.com", color: "#ef4444" },
  { id: "user-demo8", name: "Gonzalo Ramirez", role: "M6", email: "gonzalo.ramirez@grupokelsoft.com", color: "#6366f1" },
] as const

/** Días hábiles del 1 al 12 de agosto de 2026 (L-V). */
const DAYS = ["2026-08-03", "2026-08-04", "2026-08-05", "2026-08-06", "2026-08-07", "2026-08-10", "2026-08-11", "2026-08-12"]

const SHEET_TASKS = [
  { id: "task-m6", title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/demo-m6/export?format=csv" },
  { id: "task-shipping", title: "Shipping", sheetUrl: "https://docs.google.com/spreadsheets/d/demo-shipping/export?format=csv" },
]

const BANK_TASKS = [
  { title: "Revisar bandeja de correos", link: "https://script.google.com/macros/s/demo-1/exec", description: "Revisá los correos pendientes y respondé los que tengan más de 24h." },
  { title: "Actualizar planilla de seguimiento", link: "https://script.google.com/macros/s/demo-2/exec", description: "Cargá el avance de las tareas de la semana en la planilla compartida." },
  { title: "Revisar pendientes del día", link: "https://script.google.com/macros/s/demo-3/exec", description: "Repasá la lista de pendientes y marcá los resueltos." },
]

const RESULTS = ["hard_match", "not_found", "soft_match", "other"] as const

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

function stamp(date: string, seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  return `${date} ${pad2(h)}:${pad2(m)}:${pad2(s)}`
}

function rand(min: number, max: number): number {
  return Math.floor(min + Math.random() * (max - min))
}

function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const db = await getDb()

  // 1. Usuarios: demosuper, demopm y la célula Demo.
  const ensureUser = async (id: string, username: string, password: string, role: "supervisor" | "pm", celula: string | null) => {
    const existing = await queryOne<{ id: string }>("SELECT id FROM users WHERE username = ?", [username])
    if (!existing) {
      await insertUser({ id, username, passwordHash: hashPassword(password) })
      // insertUser no setea role — forzamos el rol correcto (pm/supervisor).
      await mutate("UPDATE users SET role = ? WHERE id = ?", [role, id])
      if (celula) await updateCelula(id, celula)
      console.log(`  usuario ${username}/${password} (${role})${celula ? ` · célula "${celula}"` : ""}`)
    } else {
      // Ya existe (re-run): garantizar rol y célula correctos.
      await mutate("UPDATE users SET role = ? WHERE id = ?", [role, id])
      if (celula) await updateCelula(id, celula)
    }
  }
  console.log("1. Usuarios")
  await ensureUser("user-demosuper", "demosuper", "demosuper", "supervisor", CELULA)
  await ensureUser("user-demopm", "demopm", "demopm", "pm", null)

  const memberIds: Record<string, string> = {}
  for (const u of USERS) {
    const existing = await queryOne<{ id: string }>("SELECT id FROM members WHERE user_id = 'user-demosuper' AND name = ?", [u.name])
    if (!existing) {
      const member = await insertMember("user-demosuper", {
        name: u.name,
        role: u.role,
        status: "active",
        joinedAt: "2026-01-05",
        displayColor: u.color,
      })
      memberIds[u.id] = member.id
      console.log(`  miembro ${u.name} (${u.role})`)
    } else {
      memberIds[u.id] = existing.id
    }
    // Email corporativo → persona (match de login por email).
    const canonical = normalizePersonName(u.name)
    if (canonical) {
      await mutate("INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING", [canonical, canonical, u.name, new Date().toISOString()])
      await mutate("UPDATE people SET google_email = ? WHERE id = ?", [u.email, canonical])
      await mutate("UPDATE members SET person_id = ? WHERE id = ?", [canonical, memberIds[u.id]])
    }
  }

  // 2. Tareas con planilla + registros del 1 al 12 ago.
  console.log("2. Tareas con planilla (registros 1–12 ago)")
  for (const task of SHEET_TASKS) {
    const existingTask = await queryOne<{ id: string }>("SELECT id FROM tasks WHERE title = ?", [task.title])
    const taskId = existingTask?.id ?? (await insertTask("user-demosuper", { title: task.title, sheetUrl: task.sheetUrl })).id

    // Miembros de la planilla (todos los de la célula Demo).
    await replaceTaskSheetMembers(
      taskId,
      USERS.map((u) => ({ memberId: memberIds[u.id], sheetUser: u.name })),
    )

    // Filas por día y por miembro (5-12 filas por día, timestamps 9-17 con almuerzo).
    const rows: Array<{
      memberId: string
      date: string
      result: "hard_match" | "not_found" | "soft_match" | "other"
      timestampStart: string
      timestampEnd: string
      elapsedSeconds: number
      sortOrder: number
    }> = []
    const dayTotals = new Map<string, Map<string, number>>() // date -> memberId -> count
    const dayElapsed = new Map<string, Map<string, { sum: number; min: number; max: number; count: number }>>()
    const dayGaps = new Map<string, { start: string; end: string; total: number; max: number; count: number }>()

    let sortOrder = 1
    for (const date of DAYS) {
      for (const u of USERS) {
        const memberId = memberIds[u.id]
        let t = 9 * 3600 + rand(0, 45 * 60) // arranque 9:00-9:45
        const end = 16.5 * 3600 + rand(-15 * 60, 45 * 60)
        const rowsToday: typeof rows = []
        let firstTs: string | null = null
        let lastTs: string | null = null
        let totalGap = 0
        let maxGap = 0
        let gapCount = 0
        let prevEnd: string | null = null

        while (t < end) {
          if (t >= 13 * 3600 && t < 14 * 3600) {
            t = 14 * 3600 + rand(0, 300)
            continue
          }
          const result = pick(RESULTS)
          const elapsed = result === "soft_match" ? rand(90, 420) : result === "not_found" ? rand(20, 180) : rand(15, 140)
          const ts = stamp(date, t)
          const te = stamp(date, t + elapsed)
          rows.push({ memberId, date, result, timestampStart: ts, timestampEnd: te, elapsedSeconds: elapsed, sortOrder: sortOrder++ })
          rowsToday.push({ memberId, date, result, timestampStart: ts, timestampEnd: te, elapsedSeconds: elapsed, sortOrder: 0 })

          if (!firstTs) firstTs = ts
          lastTs = te
          if (prevEnd) {
            // Mismo criterio que el sync y el modal de baches: gap efectivo
            // (gracia de almuerzo restada) y piso global de 10 min. Así el
            // total_gap_seconds sembrado coincide con el recálculo vivo.
            const gap = gapBetweenRows(prevEnd, ts, te, [])
            if (!Number.isNaN(gap) && gap >= BACHE_MIN_SECONDS) {
              totalGap += gap
              maxGap = Math.max(maxGap, gap)
              gapCount += 1
            }
          }
          prevEnd = te

          t += elapsed + (Math.random() < 0.1 ? rand(60, 300) : rand(5, 40))
        }

        // Totales por resultado del día.
        const byResult = new Map<string, number>()
        for (const r of rowsToday) byResult.set(r.result, (byResult.get(r.result) ?? 0) + 1)
        for (const [result, count] of byResult) {
          const acc = { sum: 0, min: Infinity, max: 0, count: 0 }
          for (const r of rowsToday) {
            if (r.result === result) {
              acc.sum += r.elapsedSeconds
              acc.min = Math.min(acc.min, r.elapsedSeconds)
              acc.max = Math.max(acc.max, r.elapsedSeconds)
              acc.count += 1
            }
          }
          await upsertDayStat(taskId, memberId, date, result as never, count, {
            avgElapsedSeconds: acc.count ? Math.round(acc.sum / acc.count) : null,
            minElapsedSeconds: acc.count ? acc.min : null,
            maxElapsedSeconds: acc.count ? acc.max : null,
            rowsWithElapsed: acc.count,
          })
        }
        // Agregado "done".
        const doneAcc = { sum: 0, min: Infinity, max: 0, count: rowsToday.length }
        for (const r of rowsToday) {
          doneAcc.sum += r.elapsedSeconds
          doneAcc.min = Math.min(doneAcc.min, r.elapsedSeconds)
          doneAcc.max = Math.max(doneAcc.max, r.elapsedSeconds)
        }
        await upsertDayStat(taskId, memberId, date, "done", rowsToday.length, {
          avgElapsedSeconds: doneAcc.count ? Math.round(doneAcc.sum / doneAcc.count) : null,
          minElapsedSeconds: doneAcc.count ? doneAcc.min : null,
          maxElapsedSeconds: doneAcc.count ? doneAcc.max : null,
          rowsWithElapsed: doneAcc.count,
        }, {
          totalGapSeconds: totalGap,
          maxGapSeconds: maxGap,
          gapCount,
          coverageStart: firstTs,
          coverageEnd: lastTs,
        })
      }
    }
    await insertSheetRows(taskId, rows)
    console.log(`  ${task.title}: ${rows.length} filas en ${DAYS.length} días`)
  }

  // 3. Asistencias simuladas (marca de presencia por día y por usuario).
  console.log("3. Asistencias")
  let attendanceCount = 0
  for (const date of DAYS) {
    for (const u of USERS) {
      if (Math.random() < 0.92) {
        // 92% de presencia — algunos faltan algún día.
        const hour = rand(9 * 60, 10 * 60)
        await markAttendance("user-demosuper", memberIds[u.id], date, `${pad2(Math.floor(hour / 60))}:${pad2(hour % 60)}`)
        attendanceCount += 1
      }
    }
  }
  console.log(`  ${attendanceCount} marcas de presencia`)

  // 4. login_logs simulados como si entraron por Google (1-3 por día).
  console.log("4. login_logs (Google)")
  let logCount = 0
  const IP_POOL = ["190.190.0.10", "186.143.8.22", "181.164.55.101", "200.49.123.77", "190.105.44.9"]
  for (const date of DAYS) {
    for (const u of USERS) {
      const logins = rand(1, 3)
      for (let i = 0; i < logins; i++) {
        const hour = rand(8 * 60 + 45, 18 * 60)
        const canonical = normalizePersonName(u.name) ?? u.name
        await insertLog({
          personId: canonical,
          email: u.email,
          loggedInAt: `${date}T${pad2(Math.floor(hour / 60))}:${pad2(hour % 60)}:00.000Z`,
          ip: pick(IP_POOL),
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126 Safari/537.36",
          matched: true,
        })
        logCount += 1
      }
    }
  }
  console.log(`  ${logCount} logins simulados`)

  // 5. Banco de tareas diarias (3) + asignaciones a los 12 días + aperturas.
  console.log("5. Banco + asignaciones + aperturas")
  const bankIds: string[] = []
  for (const t of BANK_TASKS) {
    const existing = await queryOne<{ id: string }>("SELECT id FROM task_bank WHERE title = ?", [t.title])
    if (existing) {
      bankIds.push(existing.id)
    } else {
      const created = await createBankTask("user-demosuper", { title: t.title, link: t.link, description: t.description, scope: "shared" })
      bankIds.push(created.id)
    }
  }

  let assigned = 0
  let opened = 0
  for (const date of DAYS) {
    for (const u of USERS) {
      const taskId = pick(bankIds)
      const bankTask = await queryOne<{ link: string }>("SELECT link FROM task_bank WHERE id = ?", [taskId])
      const canonical = normalizePersonName(u.name) ?? u.name
      const { assigned: a } = await assignMany([
        { taskId, personId: canonical, assignDate: date, assignedBy: "user-demosuper", linkSnapshot: bankTask?.link ?? "" },
      ])
      assigned += a

      // Apertura simulada (~70% de las asignaciones, a la mañana).
      if (Math.random() < 0.7) {
        const assignment = await queryOne<{ id: string }>(
          "SELECT id FROM task_assignments WHERE task_id = ? AND person_id = ? AND assign_date = ?",
          [taskId, canonical, date],
        )
        if (assignment) {
          const hour = rand(9 * 60, 12 * 60)
          await recordOpen({
            assignmentId: assignment.id,
            openedAt: `${date}T${pad2(Math.floor(hour / 60))}:${pad2(hour % 60)}:00.000Z`,
            ip: pick(IP_POOL),
            userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126 Safari/537.36",
          })
          opened += 1
        }
      }
    }
  }
  console.log(`  ${assigned} asignaciones, ${opened} aperturas simuladas`)

  await db.close()
  console.log("\nListo. Login: demosuper/demosuper (supervisor) · demopm/demopm (PM).")
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
