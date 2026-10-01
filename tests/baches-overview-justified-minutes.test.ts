/**
 * Justificación minutes-aware en overview (2026-09-14).
 *
 * Antes: baches-overview.ts:534 descontaba la ventana COMPLETA por boolean
 * (justified ? seconds : 0). Ahora: min(wall*60, net de SU ventana) capeado a
 * seconds, igual que el PM clampado. El diálogo ya era exacto por ventana
 * (neto vivo) y se mantiene.
 *
 * Este test captura la parcial: ventana 25' con justificación de 10' descuenta
 * solo 10' (net 15'), no 25' (net 0). En prod hay 3 filas parciales con el mismo
 * efecto (42 vs 56, 25 vs 26, 85 vs 86 — ver docs/architecture.md).
 *
 * Offline: node:test contra BD libsql en archivo temp (tests/helpers/db).
 * Nunca toca data/tracker.db (prod).
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Client } from "@libsql/client";

import { getSupervisorBachesOverview } from "@/lib/services/baches-overview";
import { createJustification } from "@/lib/db/repos/gap-justifications";
import { insertMember } from "@/lib/db/repos/members";
import { insertTask } from "@/lib/db/repos/tasks";
import { insertSheetRows } from "@/lib/db/repos/task-sheets";
import { getPmDashboard } from "@/lib/services/pm-dashboard";
import { resetDb, testDb } from "./helpers/db";

let db: Client;

beforeEach(async () => {
  await resetDb();
  db = await testDb();
});

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  });
}

const MONDAY = "2026-08-24";
const SUNDAY = "2026-08-30";
const TUESDAY = "2026-08-25";

describe("overview minutes-aware — parcial descuenta solo su aporte", () => {
  it("ventana 25' con justificación 10' → net 15' (no 0), coherente con PM", async () => {
    await seedUser("u-alfa", "alfa", "Alfa");
    const ana = await insertMember("u-alfa", {
      name: "Ana Perez",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    });
    const task = await insertTask("u-alfa", { title: "Planilla A" });
    await insertSheetRows(
      task.id,
      [
        { memberId: ana.id, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
        { memberId: ana.id, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
      ].map((row) => ({
        memberId: row.memberId,
        date: row.date,
        result: "done",
        timestampStart: `${row.date} ${row.start}`,
        timestampEnd: `${row.date} ${row.end}`,
        elapsedSeconds: 60,
        sortOrder: row.sortOrder,
      })),
    );
    // Parcial: la ventana neta es 25', se justifican solo 10'.
    await createJustification({
      taskId: task.id,
      memberId: ana.id,
      gapDate: TUESDAY,
      windowFrom: "09:05",
      windowTo: "09:30",
      minutes: 10,
      motive: "Parcial 10 de 25",
      authorUserId: "u-alfa",
    });

    const after = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY);
    const [person] = after.groups[0].persons;
    assert.equal(person.totalSeconds, 25 * 60);
    // Minutes-aware: solo 10' descuentan, 15' siguen pendientes.
    assert.equal(person.justifiedSeconds, 10 * 60);
    assert.equal(person.netSeconds, 15 * 60);
    // El conteo sigue al residuo (2026-09-17): la ventana aporta 15' netos
    // (≥10 min) así que CUENTA (1). Antes era booleano (justified → 0 aunque
    // quedara resto); la lista ahora muestra solo lo que cuenta y el conteo
    // la acompaña para que ambos cuadren.
    // Full-only (spec baches-partial-justify 2026-09-21): el parcial 10/25
    // NO cuenta como justificado — va a `partialCount`.
    assert.equal(person.justifiedCount, 0);
    assert.equal(person.partialCount, 1);
    assert.equal(person.netCount, 1);
    assert.equal(person.tasks[0].justifiedSeconds, 10 * 60);
    assert.equal(person.tasks[0].netSeconds, 15 * 60);
    const [bache] = person.tasks[0].baches;
    assert.equal(bache.justified, true);
    assert.equal(bache.justifiedSeconds, 10 * 60);

    // Coherencia PM: el split por agregado usa el mismo clamp.
    await db.execute({
      sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, min_elapsed_seconds, max_elapsed_seconds, rows_with_elapsed, total_gap_seconds, max_gap_seconds, gap_count, coverage_start, coverage_end) VALUES (?, ?, ?, 'done', 2, NULL, NULL, NULL, 0, ?, 0, 0, NULL, NULL)",
      args: [task.id, ana.id, TUESDAY, 25 * 60],
    });
    const pm = await getPmDashboard({ desde: TUESDAY, hasta: TUESDAY, celula: null });
    const row = pm.topBaches.find((entry) => entry.taskId === task.id);
    assert.ok(row);
    assert.equal(row.minutes, 25);
    assert.equal(row.justifiedMinutes, 10);
    assert.equal(row.unjustifiedMinutes, 15);
  });

  it("ventana 50' con dos parciales 20'+20' apilados → 40 justificados / 10 pendientes (R-STACK suma, no last-wins)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa");
    const ana = await insertMember("u-alfa", {
      name: "Ana Perez",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    });
    const task = await insertTask("u-alfa", { title: "Planilla A" });
    await insertSheetRows(
      task.id,
      [
        { memberId: ana.id, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
        { memberId: ana.id, date: TUESDAY, start: "09:55:00", end: "09:57:00", sortOrder: 2 },
      ].map((row) => ({
        memberId: row.memberId,
        date: row.date,
        result: "done",
        timestampStart: `${row.date} ${row.start}`,
        timestampEnd: `${row.date} ${row.end}`,
        elapsedSeconds: 60,
        sortOrder: row.sortOrder,
      })),
    );
    // Apilado: dos filas activas de 20' sobre la MISMA clave (09:05-09:55).
    // Se insertan por repo (sin stack-cap del core) para probar que el
    // overview SUMA igual que los diálogos (`buildJustifiedMinutesMap`).
    await createJustification({
      taskId: task.id,
      memberId: ana.id,
      gapDate: TUESDAY,
      windowFrom: "09:05",
      windowTo: "09:55",
      minutes: 20,
      motive: "Parcial 1 de 20",
      authorUserId: "u-alfa",
    });
    await createJustification({
      taskId: task.id,
      memberId: ana.id,
      gapDate: TUESDAY,
      windowFrom: "09:05",
      windowTo: "09:55",
      minutes: 20,
      motive: "Parcial 2 de 20",
      authorUserId: "u-alfa",
    });

    const after = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY);
    const [person] = after.groups[0].persons;
    assert.equal(person.totalSeconds, 50 * 60);
    // R-STACK "Se suman": 20+20=40 justificados, 10 pendientes — NO 20/30.
    assert.equal(person.justifiedSeconds, 40 * 60);
    assert.equal(person.netSeconds, 10 * 60);
    // 40/50 es parcial: full-only deja justifiedCount en 0, va a partialCount.
    assert.equal(person.justifiedCount, 0);
    assert.equal(person.partialCount, 1);
    assert.equal(person.netCount, 1);
    assert.equal(person.tasks[0].justifiedSeconds, 40 * 60);
    assert.equal(person.tasks[0].netSeconds, 10 * 60);
    const [bache] = person.tasks[0].baches;
    assert.equal(bache.justified, true);
    assert.equal(bache.justifiedSeconds, 40 * 60);
    // Presencia/motivo siguen last-wins: muestra la fila más nueva.
    assert.equal(bache.justificationMotive, "Parcial 2 de 20");
  });
});
