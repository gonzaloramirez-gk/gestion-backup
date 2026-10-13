/**
 * Justificar directo desde el modal del día (fix triple-modal 2026-09-15).
 *
 * Bug: en MemberDayDialog (ej. 10:06→10:21 15') el botón Justificar abría
 * OTRO modal (BachePersonDialog lista del día) con el mismo bache + otro
 * botón Justificar, y recién ahí salía el form ("La ventana neta es 15'…").
 * Triple paso para una sola acción.
 *
 * Fix: Justificar del day-dialog abre el MISMO BachePersonDialog pero con
 * `initialFormKey=fecha-desde-hasta` → auto-abre el form de ESA ventana en
 * un solo paso (clamp a neto, validación, refresh y badges intactos).
 * Ver (ya justificado) sigue en vista detalle, sin auto-form.
 * BachesView (supervisor) usa el MISMO wiring: Justificar abre el modal del
 * día con el auto-form de la ventana; Ver abre el detalle del día.
 *
 * Offline: node:test puro, sin BD ni prod writes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  bacheWindowFormKey,
  findAutoOpenWindow,
} from "@/components/feature/pm-dashboard/detail-dialogs";
import { memberBacheInitialFormKey } from "@/components/feature/seguimiento/member-dialog";
import type { JustifiedBacheWindow } from "@/lib/actions/pm-dashboard";

function windowFixture(overrides: Partial<JustifiedBacheWindow> & { date: string; from: string; to: string }): JustifiedBacheWindow {
  return {
    minutes: 15,
    kind: "self",
    justification: null,
    voidedJustifications: [],
    canJustify: true,
    canVoid: false,
    ...overrides,
  } as JustifiedBacheWindow;
}

describe("member-day justify directo al form", () => {
  it("la clave del form es fecha-desde-hasta (igual que el formKey interno)", () => {
    assert.equal(bacheWindowFormKey("2026-09-10", "10:06", "10:21"), "2026-09-10-10:06-10:21");
  });

  it("Justificar (self sin justificar) pide auto-form de esa ventana", () => {
    assert.equal(memberBacheInitialFormKey("2026-09-10", "10:06", "10:21", false), "2026-09-10-10:06-10:21");
  });

  it("Justificar (gap entre-tareas) pide auto-form de la ventana del hueco", () => {
    assert.equal(memberBacheInitialFormKey("2026-09-10", "10:21", "10:45", false), "2026-09-10-10:21-10:45");
  });

  it("Ver (ya justificado) no pide auto-form → vista detalle", () => {
    assert.equal(memberBacheInitialFormKey("2026-09-10", "10:06", "10:21", true), null);
  });

  it("ventana incompleta (sin HH:MM) no pide auto-form", () => {
    assert.equal(memberBacheInitialFormKey("2026-09-10", null, "10:21", false), null);
    assert.equal(memberBacheInitialFormKey("2026-09-10", "10:06", null, false), null);
  });

  it("el diálogo auto-abre el form solo si la ventana sigue sin justificar + canJustify", () => {
    const windows = [windowFixture({ date: "2026-09-10", from: "10:06", to: "10:21" })];
    const target = findAutoOpenWindow(windows, "2026-09-10-10:06-10:21");
    assert.ok(target);
    assert.equal(target?.from, "10:06");
  });

  it("no auto-abre si la ventana ya está justificada (Ver → detalle)", () => {
    const windows = [
      windowFixture({
        date: "2026-09-10",
        from: "10:06",
        to: "10:21",
        justification: { id: "j1", motive: "1:1", link: null, authorUserId: "u1", authorName: "Sup", createdAt: "2026-09-10", minutes: 15 },
      }),
    ];
    assert.equal(findAutoOpenWindow(windows, "2026-09-10-10:06-10:21"), null);
  });

  it("no auto-abre sin permiso (canJustify false) ni con clave inexistente/null", () => {
    const windows = [windowFixture({ date: "2026-09-10", from: "10:06", to: "10:21", canJustify: false })];
    assert.equal(findAutoOpenWindow(windows, "2026-09-10-10:06-10:21"), null);
    const open = [windowFixture({ date: "2026-09-10", from: "10:06", to: "10:21" })];
    assert.equal(findAutoOpenWindow(open, "2026-09-10-11:00-11:20"), null);
    assert.equal(findAutoOpenWindow(open, null), null);
  });

  it("regresión: el wiring self+gap del day-dialog matchea ventanas del diálogo", () => {
    // El day-dialog deriva self=start/end y gap=gapAfterFromHM/ToHM; el diálogo
    // las resuelve por la misma clave fecha-desde-hasta.
    const selfKey = memberBacheInitialFormKey("2026-09-10", "10:06", "10:21", false);
    const gapKey = memberBacheInitialFormKey("2026-09-10", "10:21", "10:45", false);
    const windows = [
      windowFixture({ date: "2026-09-10", from: "10:06", to: "10:21", kind: "self" }),
      windowFixture({ date: "2026-09-10", from: "10:21", to: "10:45", kind: "gap" }),
    ];
    assert.ok(selfKey && findAutoOpenWindow(windows, selfKey));
    assert.ok(gapKey && findAutoOpenWindow(windows, gapKey));
  });
});

describe("BachesView (supervisor) — Justificar ligado al DÍA sobre la iniciativa", () => {
  it("abre el modal del día con el auto-form de la ventana ORIGINAL (un solo paso)", () => {
    const source = readFileSync(
      join(process.cwd(), "components/feature/baches/baches-view.tsx"),
      "utf8",
    );
    assert.ok(
      source.includes("initialFormKey={justifyTarget?.initialFormKey ?? null}"),
      "la clave viaja al diálogo (modal del día)",
    );
    assert.ok(
      source.includes("bacheWindowFormKey(") && source.includes("formatHM(bache.from)"),
      "clave fecha-desde-hasta de la ventana original",
    );
    assert.ok(
      source.includes("initialFormKey: bache.justified") &&
        source.includes("? null"),
      "Ver (ya justificado) abre el día sin auto-form",
    );
  });
});
