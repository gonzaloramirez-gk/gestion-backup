/**
 * Justificar baches Supabase end-to-end (fix 2026-09-14).
 *
 * Bug: las iniciativas Supabase mostraban baches pero no se podían justificar
 * desde la vista del supervisor (`BachesView` sin entrada) y la lectura
 * liviana `listActiveGapJustificationsCore` solo aceptaba (task, member) —
 * con memberId "" rechazaba ("Parámetros inválidos") en vez de leer por
 * persona. El diálogo PM ya soportaba personId pero la PM es read-only.
 *
 * Cubre: crear por persona (misma clave supabase:<schema>|personId|fecha|
 * desde|hasta HH:MM) → descontado igual en overview (card/net minutes-aware
 * + badge Justificado) y diálogo (`getBacheWindowsCore` + canVoid) + lectura
 * por persona → void restaura. Regresión Sheets intacta (member path).
 *
 * Offline: node:test contra BD libsql en archivo temp (tests/helpers/db).
 * Nunca toca data/tracker.db (prod).
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Client } from "@libsql/client";

import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core";
import {
  createGapJustificationCore,
  listActiveGapJustificationsCore,
  voidGapJustificationCore,
} from "@/lib/actions/gap-justifications-core";
import { getActiveForRange } from "@/lib/db/repos/gap-justifications";
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives";
import { insertMember } from "@/lib/db/repos/members";
import { insertTask } from "@/lib/db/repos/tasks";
import { insertSheetRows } from "@/lib/db/repos/task-sheets";
import { getSupervisorBachesOverview } from "@/lib/services/baches-overview";
import { getMemberDayDeliveries } from "@/lib/services/seguimiento";
import { toTaskViews } from "@/components/feature/seguimiento/member-dialog";
import { groupBachesByDay } from "@/components/feature/seguimiento/format";
import { resetDb, testDb } from "./helpers/db";

let db: Client;

beforeEach(async () => {
  await resetDb();
  db = await testDb();
});

async function seedUser(id: string, username: string, role: "supervisor" | "pm", celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [id, username, "hash", role, celula, new Date().toISOString()],
  });
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  });
}

async function seedMember(id: string, userId: string, personId: string | null, name: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
    args: [id, userId, personId, name],
  });
}

const SCHEMA = "sch-plataforma-justify";
const TASK = `supabase:${SCHEMA}`;
const PERSON = "juan.perez";
const DAY = "2026-09-08";

async function seedSupabaseGap(): Promise<void> {
  await upsertInitiative({ schemaId: SCHEMA, name: "Plataforma Justify" });
  // 07:00→07:02 y 07:20→07:22 ART (10:00/10:20 UTC): hueco neto 18 min.
  await upsertDelivery({
    eventId: 101,
    schemaId: SCHEMA,
    taskId: "t1",
    rpcUsername: "juan.perez",
    rpcFullName: "Juan Perez",
    submittedAt: `${DAY}T10:00:00.000Z`,
    durationSeconds: 120,
  });
  await upsertDelivery({
    eventId: 102,
    schemaId: SCHEMA,
    taskId: "t2",
    rpcUsername: "juan.perez",
    rpcFullName: "Juan Perez",
    submittedAt: `${DAY}T10:20:00.000Z`,
    durationSeconds: 120,
  });
}

describe("supabase justify end-to-end (card + dialogo + void)", () => {
  it("crear descuenta igual en overview y dialogo; void restaura", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6");
    await seedPerson(PERSON, "Juan Perez");
    await seedMember("member-juan", "user-sup", PERSON, "Juan Perez");
    await seedSupabaseGap();

    const before = await getBacheWindowsCore(TASK, "", DAY, DAY, { userId: "user-sup", role: "supervisor" }, PERSON);
    assert.equal(before.ok, true);
    if (!before.ok) return;
    assert.equal(before.data.windows.length, 1);
    const window = before.data.windows[0];
    assert.equal(window.from, "07:00");
    assert.equal(window.to, "07:18");
    assert.equal(window.justification, null);
    assert.equal(window.canJustify, true);

    const created = await createGapJustificationCore("user-sup", {
      taskId: TASK,
      memberId: "",
      personId: PERSON,
      gapDate: DAY,
      windowFrom: window.from,
      windowTo: window.to,
      minutes: window.minutes,
      motive: "Soporte en otra iniciativa",
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    // Misma clave en escritura y lectura.
    const active = await getActiveForRange("2026-09-01", "2026-09-30");
    assert.equal(active.length, 1);
    assert.equal(active[0].taskId, TASK);
    assert.equal(active[0].personId, PERSON);
    assert.equal(active[0].memberId, "");

    // Lectura liviana por persona (antes rechazaba member "").
    const refs = await listActiveGapJustificationsCore("user-sup", TASK, "", DAY, DAY, PERSON);
    assert.equal(refs.ok, true);
    if (!refs.ok) return;
    assert.equal(refs.data.length, 1);
    assert.deepEqual(refs.data[0], { date: DAY, from: "07:00", to: "07:18", minutes: 18 });

    // Sin personId sigue rechazada en español.
    const noPerson = await listActiveGapJustificationsCore("user-sup", TASK, "", DAY, DAY, null);
    assert.equal(noPerson.ok, false);

    // Diálogo: justificado + canVoid del autor.
    const after = await getBacheWindowsCore(TASK, "", DAY, DAY, { userId: "user-sup", role: "supervisor" }, PERSON);
    assert.equal(after.ok, true);
    if (!after.ok) return;
    assert.equal(after.data.windows[0].justification?.motive, "Soporte en otra iniciativa");
    assert.equal(after.data.windows[0].canJustify, false);
    assert.equal(after.data.windows[0].canVoid, true);

    // Card/overview: neto 0 pero registro listado con badge.
    const overview = await getSupervisorBachesOverview("user-sup", DAY, DAY);
    const person = overview.groups.flatMap((g) => g.persons).find((p) => p.key === PERSON);
    assert.ok(person);
    const supaTask = person.tasks.find((t) => t.taskId === TASK);
    assert.ok(supaTask);
    assert.equal(supaTask.baches.length, 1);
    assert.equal(supaTask.baches[0].justified, true);
    assert.equal(supaTask.baches[0].justificationMotive, "Soporte en otra iniciativa");
    assert.equal(supaTask.netSeconds, 0);
    assert.equal(person.netSeconds, 0);
    // Subtotal por día (fórmula de la card) coincide con el neto de la tarea.
    const days = groupBachesByDay(supaTask.baches);
    assert.equal(days.length, 1);
    const dayNet =
      days[0].totalSeconds -
      days[0].baches.reduce(
        (sum, b) => sum + Math.min(b.seconds, b.justifiedSeconds ?? (b.justified ? b.seconds : 0)),
        0,
      );
    assert.equal(dayNet, supaTask.netSeconds);

    // Void restaura el neto en ambos.
    const voided = await voidGapJustificationCore("user-sup", created.data.id);
    assert.equal(voided.ok, true);
    const reopened = await getBacheWindowsCore(TASK, "", DAY, DAY, { userId: "user-sup", role: "supervisor" }, PERSON);
    assert.equal(reopened.ok, true);
    if (!reopened.ok) return;
    assert.equal(reopened.data.windows[0].justification, null);
    assert.equal(reopened.data.windows[0].canJustify, true);
    const overviewAfter = await getSupervisorBachesOverview("user-sup", DAY, DAY);
    const personAfter = overviewAfter.groups.flatMap((g) => g.persons).find((p) => p.key === PERSON);
    assert.ok(personAfter);
    assert.equal(personAfter.netSeconds, 18 * 60);
  });
});

describe("sheets regression (member path intacto)", () => {
  it("justificar por member sigue pintando y descontando; void restaura", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6");
    const member = await insertMember("user-sup", {
      name: "Ivan Gomez",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    });
    const task = await insertTask("user-sup", { title: "Planilla Regresion" });
    const date = "2026-09-08";
    await insertSheetRows(task.id, [
      { memberId: member.id, date, result: "done", timestampStart: `${date} 10:00:00`, timestampEnd: `${date} 10:14:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId: member.id, date, result: "done", timestampStart: `${date} 10:30:00`, timestampEnd: `${date} 10:40:00`, elapsedSeconds: 60, sortOrder: 2 },
    ]);

    const created = await createGapJustificationCore("user-sup", {
      taskId: task.id,
      memberId: member.id,
      gapDate: date,
      windowFrom: "10:14",
      windowTo: "10:30",
      minutes: 16,
      motive: "Planilla fuera del tracker",
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    const refs = await listActiveGapJustificationsCore("user-sup", task.id, member.id, date, date);
    assert.equal(refs.ok, true);
    if (!refs.ok) return;
    assert.equal(refs.data.length, 1);

    const dialog = await getBacheWindowsCore(task.id, member.id, date, date, {
      userId: "user-sup",
      role: "supervisor",
    });
    assert.equal(dialog.ok, true);
    if (!dialog.ok) return;
    assert.equal(dialog.data.windows[0].justification?.motive, "Planilla fuera del tracker");

    const voided = await voidGapJustificationCore("user-sup", created.data.id);
    assert.equal(voided.ok, true);
    const reopened = await getBacheWindowsCore(task.id, member.id, date, date, {
      userId: "user-sup",
      role: "supervisor",
    });
    assert.equal(reopened.ok, true);
    if (!reopened.ok) return;
    assert.equal(reopened.data.windows[0].justification, null);
  });
});

describe("member-day dialog wiring (toTaskViews self+gap -> justify -> void)", () => {
  it("claves del dialog (supabase:schema|person|fecha|HH:MM) descuentan y restauran", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6");
    await seedPerson(PERSON, "Juan Perez");
    await seedMember("member-juan", "user-sup", PERSON, "Juan Perez");
    const dialogSchema = "sch-dialog-justify";
    const dialogTask = `supabase:${dialogSchema}`;
    await upsertInitiative({ schemaId: dialogSchema, name: "Dialog Justify" });
    // Dos tareas-bache 20 min net (06:40->07:00 y 07:20->07:40 ART) con espera
    // neta 20 min (07:00->07:20): fila self + gapAfter >=10 min en el dialog.
    await upsertDelivery({
      eventId: 201,
      schemaId: dialogSchema,
      taskId: "d1",
      rpcUsername: "juan.perez",
      rpcFullName: "Juan Perez",
      submittedAt: `${DAY}T10:00:00.000Z`,
      durationSeconds: 1200,
    });
    await upsertDelivery({
      eventId: 202,
      schemaId: dialogSchema,
      taskId: "d2",
      rpcUsername: "juan.perez",
      rpcFullName: "Juan Perez",
      submittedAt: `${DAY}T10:40:00.000Z`,
      durationSeconds: 1200,
    });

    // Mismo scope que MemberDayDialog (deliveries del día + toTaskViews).
    const rows = await getMemberDayDeliveries("user-sup", DAY, dialogSchema, "member-juan");
    assert.equal(rows.length, 2);
    const views = toTaskViews(rows);
    assert.equal(views.length, 2);
    const first = views.find((v) => v.gapAfterSeconds >= 600);
    assert.ok(first);
    assert.equal(first.start, "06:40");
    assert.equal(first.end, "07:00");
    assert.equal(first.gapAfterFromHM, "07:00");
    assert.equal(first.gapAfterToHM, "07:20");
    const second = views.find((v) => v.key === "d2");
    assert.ok(second);
    assert.equal(second.start, "07:20");
    assert.equal(second.end, "07:40");

    // Misma clave que el diálogo PM (from/to HH:MM exactos).
    const before = await getBacheWindowsCore(dialogTask, "", DAY, DAY, { userId: "user-sup", role: "supervisor" }, PERSON);
    assert.equal(before.ok, true);
    if (!before.ok) return;
    const selfWindow = before.data.windows.find((w) => w.from === first.start && w.to === first.end);
    assert.ok(selfWindow);
    const gapWindow = before.data.windows.find((w) => w.from === first.gapAfterFromHM && w.to === first.gapAfterToHM);
    assert.ok(gapWindow);

    const overviewBefore = await getSupervisorBachesOverview("user-sup", DAY, DAY);
    const personBefore = overviewBefore.groups.flatMap((g) => g.persons).find((p) => p.key === PERSON);
    assert.ok(personBefore);
    const netBefore = personBefore.tasks.find((t) => t.taskId === dialogTask)?.netSeconds ?? 0;
    assert.ok(netBefore > 0);

    // Justificar el self desde el dialog: descuenta y pinta badge. Modelo intra
    // (2026-11-13): la ventana self de 20′ netos es su remanente 18′ (M=120).
    const createdSelf = await createGapJustificationCore("user-sup", {
      taskId: dialogTask,
      memberId: "",
      personId: PERSON,
      gapDate: DAY,
      windowFrom: first.start,
      windowTo: first.end,
      minutes: 20,
      motive: "Dialog self",
    });
    assert.equal(createdSelf.ok, true);
    if (!createdSelf.ok) return;
    assert.equal(createdSelf.data.minutes, 18);
    const afterSelf = await getBacheWindowsCore(dialogTask, "", DAY, DAY, { userId: "user-sup", role: "supervisor" }, PERSON);
    assert.equal(afterSelf.ok, true);
    if (!afterSelf.ok) return;
    assert.equal(afterSelf.data.windows.find((w) => w.from === first.start && w.to === first.end)?.justification?.motive, "Dialog self");

    // Justificar la espera (gapAfter) desde el dialog: clamp a neto intacto.
    const createdGap = await createGapJustificationCore("user-sup", {
      taskId: dialogTask,
      memberId: "",
      personId: PERSON,
      gapDate: DAY,
      windowFrom: first.gapAfterFromHM as string,
      windowTo: first.gapAfterToHM as string,
      minutes: 99,
      motive: "Dialog gap",
    });
    assert.equal(createdGap.ok, true);
    if (!createdGap.ok) return;
    assert.equal(createdGap.data.minutes, 20);
    const overviewAfter = await getSupervisorBachesOverview("user-sup", DAY, DAY);
    const personAfter = overviewAfter.groups.flatMap((g) => g.persons).find((p) => p.key === PERSON);
    assert.ok(personAfter);
    const dialogNet = personAfter.tasks.find((t) => t.taskId === dialogTask)?.netSeconds ?? -1;
    // Self 18′ (remanente) + gap 20′ = 38′ descontados del neto.
    assert.equal(dialogNet, netBefore - 38 * 60);

    // Void restaura el neto en ambos.
    assert.equal((await voidGapJustificationCore("user-sup", createdSelf.data.id)).ok, true);
    assert.equal((await voidGapJustificationCore("user-sup", createdGap.data.id)).ok, true);
    const overviewRestored = await getSupervisorBachesOverview("user-sup", DAY, DAY);
    const personRestored = overviewRestored.groups.flatMap((g) => g.persons).find((p) => p.key === PERSON);
    assert.ok(personRestored);
    assert.equal(personRestored.tasks.find((t) => t.taskId === dialogTask)?.netSeconds, netBefore);
  });
});
