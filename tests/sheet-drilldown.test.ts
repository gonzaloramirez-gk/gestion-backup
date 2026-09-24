/**
 * Timeline de planilla cliqueable en el reporte agregado (/seguimiento,
 * pedido usuario 2026-09-24).
 *
 * Antes las filas de planilla eran estáticas (`disableDrilldown`: divs sin
 * identidad RPC para el diálogo Supabase). Ahora el click abre el flujo de
 * justificación de planilla — `BachePersonDialog` con taskId+memberId+fecha,
 * el MISMO que usa `TaskSheetDetail` (vía `getBacheWindowsAction` con member)
 * — con el gate server-side intacto (PM = read-only).
 *
 * Cubre el ancla pura (`sheetJustifyAnchor`) + la presencia del flujo en el
 * código (mismo patrón que el bloque de paridad de `sheet-range-report`):
 * la vista monta `BachePersonDialog` en modo planilla, las filas ya no son
 * divs estáticos y la page le pasa el título de la iniciativa.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { sheetJustifyAnchor } from "@/components/feature/seguimiento/seguimiento-view";

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8");
}

describe("sheetJustifyAnchor — la fila de planilla abre el flujo de justificación", () => {
  it("ancla taskId+memberId+fecha del día (mismo shape que TaskSheetDetail)", () => {
    assert.deepEqual(sheetJustifyAnchor("task-m6", "member-9", "2026-09-24"), {
      taskId: "task-m6",
      memberId: "member-9",
      desde: "2026-09-24",
      hasta: "2026-09-24",
    });
  });

  it("recorta el schema y conserva la clave del miembro (sin identidad RPC)", () => {
    const anchor = sheetJustifyAnchor("  task-m6  ", "m1", "2026-09-24");
    assert.equal(anchor.taskId, "task-m6");
    assert.equal(anchor.memberId, "m1");
    assert.equal(anchor.desde, anchor.hasta);
  });
});

describe("sheet-drilldown — la vista agregada de planilla justifica con el flujo existente", () => {
  it("la vista monta BachePersonDialog en modo planilla (mismo diálogo que TaskSheetDetail)", () => {
    const view = readSource("components/feature/seguimiento/seguimiento-view.tsx");
    assert.match(view, /BachePersonDialog/);
    assert.match(view, /sheetJustifyAnchor/);
    assert.match(view, /sheetDrillKey/);
  });

  it("las filas de planilla ya no son divs estáticos: el click abre la justificación", () => {
    const view = readSource("components/feature/seguimiento/seguimiento-view.tsx");
    assert.ok(
      !view.includes("<div key={member.key}"),
      "la fila estática de planilla se reemplazó por el botón cliqueable",
    );
    assert.match(view, /setSheetDrillKey\(member\.key\)/);
    assert.match(view, /setSheetDrillKey\(row\.key\)/);
  });

  it("la page de /seguimiento le pasa el título de la planilla al diálogo", () => {
    const page = readSource("app/seguimiento/page.tsx");
    assert.match(page, /initiativeTitle=\{sheetDetail\.task\.title\}/);
  });

  it("TaskSheetDetail sigue usando el mismo diálogo (flujo reusado, no inventado)", () => {
    const detail = readSource("components/feature/task-sheet-detail.tsx");
    assert.match(detail, /BachePersonDialog/);
    assert.match(detail, /justifyTarget/);
    assert.match(detail, /getTaskWindowsAction/);
  });
});
