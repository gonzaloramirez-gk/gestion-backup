/**
 * Partial dialogs remainder flow (spec baches-partial-justify, Phase 2 PR2).
 *
 * Covers: shared slider default-to-net/remainder, 20/50 chip, remainder action
 * stays open until full, partition on pendingMinutes (not boolean), sums use
 * stored minutes (not window.minutes), void restores exact minutes with
 * re-justify as a new row, and slider max clamped to lunch-net.
 * No DB migration, no permission changes, immutability preserved.
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Client } from "@libsql/client";

import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core";
import {
  createGapJustificationCore,
  voidGapJustificationCore,
} from "@/lib/actions/gap-justifications-core";
import {
  bacheWindowFormKey,
  defaultJustifyMinutes,
  findAutoOpenWindow,
} from "@/components/feature/pm-dashboard/detail-dialogs";
import { minutesSliderProps, sliderSingleValue } from "@/components/ui/slider";
import {
  buildSingleModalGaps,
  memberBacheInitialFormKey,
} from "@/components/feature/seguimiento/member-dialog";
import { bacheMinutes, netMinutesOfWindowHM } from "@/lib/domain/baches";
import type { JustifiedBacheWindow } from "@/lib/actions/pm-dashboard";
import type { InitiativeDeliveryRow } from "@/lib/db/schema";
import { insertMember } from "@/lib/db/repos/members";
import { insertTask } from "@/lib/db/repos/tasks";
import { insertSheetRows } from "@/lib/db/repos/task-sheets";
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

async function seedWindow(): Promise<{ taskId: string; memberId: string; date: string }> {
  await seedUser("user-sup", "sup", "supervisor", "M6");
  const member = await insertMember("user-sup", {
    name: "Ivan Gomez",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  });
  const task = await insertTask("user-sup", { title: "dialogs-partial" });
  const date = "2026-09-08";
  await insertSheetRows(task.id, [
    { memberId: member.id, date, result: "done", timestampStart: `${date} 10:00:00`, timestampEnd: `${date} 10:10:00`, elapsedSeconds: 60, sortOrder: 1 },
    { memberId: member.id, date, result: "done", timestampStart: `${date} 11:00:00`, timestampEnd: `${date} 11:10:00`, elapsedSeconds: 60, sortOrder: 2 },
  ]);
  return { taskId: task.id, memberId: member.id, date };
}

const FROM = "10:10";
const TO = "11:00";
const NET = 50;

function windowFixture(overrides: Partial<JustifiedBacheWindow> & { date: string; from: string; to: string }): JustifiedBacheWindow {
  return {
    minutes: NET,
    kind: "gap",
    justification: null,
    justifications: [],
    justifiedMinutes: 0,
    pendingMinutes: NET,
    voidedJustifications: [],
    canJustify: true,
    canVoid: false,
    ...overrides,
  } as JustifiedBacheWindow;
}

describe("findAutoOpenWindow allows remainder, blocks full", () => {
  it("fresh window auto-opens the form", () => {
    const windows = [windowFixture({ date: "2026-09-10", from: "10:10", to: "11:00" })];
    const target = findAutoOpenWindow(windows, "2026-09-10-10:10-11:00");
    assert.ok(target);
  });

  it("partial 20/50 with canJustify auto-opens the remainder form", () => {
    const windows = [
      windowFixture({
        date: "2026-09-10",
        from: "10:10",
        to: "11:00",
        justification: { id: "j1", motive: "P1", link: null, authorUserId: "u1", authorName: "Sup", createdAt: "2026-09-10", minutes: 20 },
        justifications: [
          { id: "j1", motive: "P1", link: null, authorUserId: "u1", authorName: "Sup", createdAt: "2026-09-10", minutes: 20 },
        ],
        justifiedMinutes: 20,
        pendingMinutes: 30,
        canJustify: true,
      }),
    ];
    const target = findAutoOpenWindow(windows, "2026-09-10-10:10-11:00");
    assert.ok(target);
    assert.equal(target?.pendingMinutes, 30);
  });

  it("full 50/50 never auto-opens (detail view)", () => {
    const windows = [
      windowFixture({
        date: "2026-09-10",
        from: "10:10",
        to: "11:00",
        justification: { id: "j2", motive: "P2", link: null, authorUserId: "u1", authorName: "Sup", createdAt: "2026-09-10", minutes: 30 },
        justifications: [],
        justifiedMinutes: 50,
        pendingMinutes: 0,
        canJustify: false,
      }),
    ];
    assert.equal(findAutoOpenWindow(windows, "2026-09-10-10:10-11:00"), null);
  });

  it("blocks without permission or unknown key (legacy compat)", () => {
    const noPerm = [windowFixture({ date: "2026-09-10", from: "10:10", to: "11:00", canJustify: false })];
    assert.equal(findAutoOpenWindow(noPerm, "2026-09-10-10:10-11:00"), null);
    const open = [windowFixture({ date: "2026-09-10", from: "10:10", to: "11:00" })];
    assert.equal(findAutoOpenWindow(open, "2026-09-10-11:00-11:20"), null);
    assert.equal(findAutoOpenWindow(open, null), null);
    // Legacy fixture without pendingMinutes: justification present still blocks.
    const legacyFull = [
      { date: "2026-09-10", from: "10:10", to: "11:00", minutes: 15, justification: { id: "j1", motive: "x", link: null, authorUserId: "u1", authorName: "Sup", createdAt: "2026-09-10", minutes: 15 }, voidedJustifications: [], canJustify: true, canVoid: false },
    ] as unknown as JustifiedBacheWindow[];
    assert.equal(findAutoOpenWindow(legacyFull, "2026-09-10-10:10-11:00"), null);
  });
});

describe("memberBacheInitialFormKey remainder", () => {
  it("fresh requests the form key", () => {
    assert.equal(memberBacheInitialFormKey("2026-09-10", "10:10", "11:00", false), "2026-09-10-10:10-11:00");
  });

  it("partial with remainder requests the same key (remainder action)", () => {
    assert.equal(memberBacheInitialFormKey("2026-09-10", "10:10", "11:00", true, 30), "2026-09-10-10:10-11:00");
  });

  it("full or missing window never requests the form", () => {
    assert.equal(memberBacheInitialFormKey("2026-09-10", "10:10", "11:00", true), null);
    assert.equal(memberBacheInitialFormKey("2026-09-10", "10:10", "11:00", true, 0), null);
    assert.equal(memberBacheInitialFormKey("2026-09-10", null, "11:00", false), null);
    assert.equal(memberBacheInitialFormKey("2026-09-10", "10:10", null, false), null);
  });
});

describe("defaultJustifyMinutes defaults to net, then to remainder", () => {
  it("fresh window defaults to full net", () => {
    assert.equal(defaultJustifyMinutes({ minutes: 50, pendingMinutes: 50, justifiedMinutes: 0 }), 50);
  });

  it("partial 20/50 defaults to the 30 remainder", () => {
    assert.equal(defaultJustifyMinutes({ minutes: 50, pendingMinutes: 30, justifiedMinutes: 20 }), 30);
  });

  it("slider max is lunch-net: wall 60 minus 10 lunch overlap clamps to 50", () => {
    assert.equal(netMinutesOfWindowHM("13:55", "14:55"), 50);
    assert.equal(bacheMinutes(60 * 60), 60);
  });
});

describe("buildSingleModalGaps sums stored minutes, not window.minutes", () => {
  const DATE = "2026-09-08";
  function artIso(h: number, m: number, s = 0): string {
    return new Date(Date.UTC(2026, 8, 8, h + 3, m, s)).toISOString();
  }
  function row(taskId: string, endH: number, endM: number, durationSeconds: number): InitiativeDeliveryRow {
    return {
      task_id: taskId,
      submitted_at: artIso(endH, endM),
      duration_seconds: durationSeconds,
      attempt_number: 1,
      schema_id: "s-partial",
      initiative_name: "Partial",
    } as InitiativeDeliveryRow;
  }

  it("20 stored on a 50 net gap shows 20/50 with 30 pending and stays actionable", () => {
    // Gap 10:10 -> 11:00 (50 net): first task ends 10:10, second starts 11:00
    // (short, so only the inter gap counts — no self).
    const rows = [row("t-a", 10, 10, 60), row("t-b", 11, 1, 60)];
    const justifyWindows: JustifiedBacheWindow[] = [
      windowFixture({
        date: DATE,
        from: FROM,
        to: TO,
        minutes: 50,
        justification: { id: "j1", motive: "P1", link: null, authorUserId: "u1", authorName: "Sup", createdAt: DATE, minutes: 20 },
        justifications: [
          { id: "j1", motive: "P1", link: null, authorUserId: "u1", authorName: "Sup", createdAt: DATE, minutes: 20 },
        ],
        justifiedMinutes: 20,
        pendingMinutes: 30,
        canJustify: true,
        canVoid: true,
      }),
    ];
    const single = buildSingleModalGaps(rows, DATE, [], justifyWindows);
    assert.equal(single.gaps.length, 1);
    const gap = single.gaps[0]!;
    // Stored 20, not window 50: chip is 20/50 with 30 pending.
    assert.equal(gap.justifiedMinutes, 20);
    assert.equal(gap.pendingMinutes, 30);
    assert.equal(gap.isJustified, false);
    assert.equal(gap.canJustify, true);
    // Remainder stays actionable: pending > 0 and not justified.
    const hasExact = gap.justification !== null || gap.canJustify || gap.canVoid;
    const showRemainder = gap.pendingMinutes > 0 && !gap.isJustified && (!hasExact || gap.canJustify);
    assert.equal(showRemainder, true);
  });

  it("full 50/50 closes the remainder flow", () => {
    const rows = [row("t-a", 10, 10, 60), row("t-b", 11, 1, 60)];
    const justifyWindows: JustifiedBacheWindow[] = [
      windowFixture({
        date: DATE,
        from: FROM,
        to: TO,
        minutes: 50,
        justification: { id: "j2", motive: "P2", link: null, authorUserId: "u1", authorName: "Sup", createdAt: DATE, minutes: 30 },
        justifications: [],
        justifiedMinutes: 50,
        pendingMinutes: 0,
        canJustify: false,
        canVoid: true,
      }),
    ];
    const single = buildSingleModalGaps(rows, DATE, [], justifyWindows);
    const gap = single.gaps[0]!;
    assert.equal(gap.isJustified, true);
    assert.equal(gap.pendingMinutes, 0);
    const hasExact = gap.justification !== null || gap.canJustify || gap.canVoid;
    const showRemainder = gap.pendingMinutes > 0 && !gap.isJustified && (!hasExact || gap.canJustify);
    assert.equal(showRemainder, false);
  });
});

describe("justify minutes slider wired contract (Base-UI single-thumb)", () => {
  it("pointer drag/track-press scalar updates minutes (frozen-thumb regression)", () => {
    // Base-UI Control computes `range = values.length > 1` → with a single
    // thumb every pointer interaction emits a SCALAR. The old handler only
    // accepted arrays, so setSelMinutes never ran and the thumb sat at MAX.
    let minutes: number | null = null;
    const props = minutesSliderProps(53, 53, (m) => {
      minutes = m;
    });
    props.onValueChange(20);
    assert.equal(minutes, 20);
  });

  it("keyboard array updates minutes (Root.handleInputChange path)", () => {
    let minutes: number | null = null;
    const props = minutesSliderProps(53, 53, (m) => {
      minutes = m;
    });
    props.onValueChange([20]);
    assert.equal(minutes, 20);
  });

  it("sliderSingleValue accepts both Base-UI shapes, rejects garbage", () => {
    assert.equal(sliderSingleValue(20), 20);
    assert.equal(sliderSingleValue([20]), 20);
    assert.equal(sliderSingleValue(Number.NaN), undefined);
    assert.equal(sliderSingleValue([]), undefined);
    assert.equal(sliderSingleValue([Number.NaN]), undefined);
  });

  it("props wire value shape, min/max/step and default to net/pending", () => {
    const fresh = minutesSliderProps(53, 53, () => {});
    assert.deepEqual(fresh.value, [53]);
    assert.equal(fresh.min, 1);
    assert.equal(fresh.max, 53);
    assert.equal(fresh.step, 1);
    assert.equal(typeof fresh.onValueChange, "function");
    // Default = remainder (partial 20/50 → slider at 30, max 30).
    const partial = minutesSliderProps(30, 30, () => {});
    assert.deepEqual(partial.value, [30]);
    assert.equal(partial.max, 30);
    // Out-of-range defaults clamp into [1, pending].
    assert.deepEqual(minutesSliderProps(99, 53, () => {}).value, [53]);
    assert.deepEqual(minutesSliderProps(0, 53, () => {}).value, [1]);
  });

  it("drag input clamps to [1, pending] and stays integer", () => {
    let minutes = -1;
    const props = minutesSliderProps(53, 53, (m) => {
      minutes = m;
    });
    props.onValueChange(99);
    assert.equal(minutes, 53);
    props.onValueChange(20.6);
    assert.equal(minutes, 21);
    props.onValueChange(0);
    assert.equal(minutes, 1);
    // NaN / empty arrays never touch state (no frozen/stale label).
    let calls = 0;
    const guarded = minutesSliderProps(53, 53, () => {
      calls += 1;
    });
    guarded.onValueChange(Number.NaN);
    guarded.onValueChange([]);
    assert.equal(calls, 0);
  });

  it("live readout model: sel follows state on every pointer update", () => {
    // Mirrors the dialog `sel` derivation feeding the Label + readout: with
    // the fix, each mid-drag onValueChange flows into state immediately.
    let selMinutes: number | null = 53;
    const pending = 53;
    const sel = () => Math.min(Math.max(1, selMinutes ?? pending), Math.max(1, pending));
    assert.equal(sel(), 53);
    const props = minutesSliderProps(selMinutes ?? pending, pending, (m) => {
      selMinutes = m;
    });
    props.onValueChange(20);
    assert.equal(sel(), 20);
    props.onValueChange(21);
    assert.equal(sel(), 21);
  });
});

describe("remainder flow closes at full, void restores exact, partition on pending", () => {
  it("20 then 30 remainder closes at 50/50; partition and sums use stored minutes", async () => {
    const { taskId, memberId, date } = await seedWindow();
    const first = await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "P1",
    });
    assert.equal(first.ok, true);

    let windows = await getBacheWindowsCore(taskId, memberId, date, date, { userId: "user-sup", role: "supervisor" });
    assert.equal(windows.ok, true);
    if (!windows.ok) return;
    const partial = windows.data.windows[0]!;
    // 20/50 chip: stored 20 with 30 pending, still actionable.
    assert.equal(partial.justifiedMinutes, 20);
    assert.equal(partial.pendingMinutes, 30);
    assert.equal(partial.canJustify, true);
    // Remainder auto-opens (same shared pattern as the dialogs).
    const key = bacheWindowFormKey(date, FROM, TO);
    assert.ok(findAutoOpenWindow(windows.data.windows, key));
    // Partition on pending, not boolean: partial stays open.
    const open = windows.data.windows.filter((w) => w.pendingMinutes > 0);
    const full = windows.data.windows.filter((w) => w.pendingMinutes <= 0);
    assert.equal(open.length, 1);
    assert.equal(full.length, 0);
    // Sums use stored minutes (20), not window.minutes (50).
    const storedSum = windows.data.windows.reduce((s, w) => s + w.justifiedMinutes, 0);
    assert.equal(storedSum, 20);

    // Justify the remainder with the slider default (30).
    const remainder = await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 30, motive: "Remainder",
    });
    assert.equal(remainder.ok, true);

    windows = await getBacheWindowsCore(taskId, memberId, date, date, { userId: "user-sup", role: "supervisor" });
    assert.equal(windows.ok, true);
    if (!windows.ok) return;
    assert.equal(windows.data.windows[0]!.justifiedMinutes, 50);
    assert.equal(windows.data.windows[0]!.pendingMinutes, 0);
    assert.equal(windows.data.windows[0]!.canJustify, false);
    // Flow closes at full: no remainder action, no auto-open.
    assert.equal(findAutoOpenWindow(windows.data.windows, key), null);
    assert.equal(memberBacheInitialFormKey(date, FROM, TO, true, 0), null);
  });

  it("void restores exactly its minutes and re-justify creates a new row", async () => {
    const { taskId, memberId, date } = await seedWindow();
    const first = await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "P1",
    });
    const second = await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "P2",
    });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (!first.ok || !second.ok) return;

    const voided = await voidGapJustificationCore("user-sup", first.data.id);
    assert.equal(voided.ok, true);

    const afterVoid = await getBacheWindowsCore(taskId, memberId, date, date, { userId: "user-sup", role: "supervisor" });
    assert.equal(afterVoid.ok, true);
    if (!afterVoid.ok) return;
    // Exactly 20 restored: 40 - 20 = 20 justified, 30 pending.
    assert.equal(afterVoid.data.windows[0]!.justifiedMinutes, 20);
    assert.equal(afterVoid.data.windows[0]!.pendingMinutes, 30);

    const third = await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "P3",
    });
    assert.equal(third.ok, true);
    if (!third.ok) return;
    assert.notEqual(third.data.id, first.data.id);
  });
});
