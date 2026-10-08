/**
 * Una vista = un dato (2026-09-24, "Todo igual que Supabase").
 *
 * El bug crítico: en planilla (/seguimiento) el header agregado decía una
 * cosa y el detalle embebido otra para el mismo miembro/día (dos caminos de
 * cálculo: `sheet-range-report` vs `TaskSheetDetail` con sus propios
 * stats/gapDetails). La solución elimina la dualidad: UNA sola vista = UN
 * solo dato — el bloque embebido ya no se monta en /seguimiento.
 *
 * Fija por código que:
 * - supervisor (`app/seguimiento/page.tsx`) y PM (`app/pm/seguimiento/page.tsx`)
 *   montan el MISMO `SeguimientoRangeReport` para planilla (KPIs + Día en
 *   línea + Focos + diálogo) y NO montan `TaskSheetDetail`;
 * - `TaskSheetDetail` sigue vivo solo en `/tasks/[id]` (no se borró el
 *   componente, solo se dejó de montar en seguimiento — verificado por callers);
 * - el fold puro usa la capa canónica única (`summarizeBacheTotals`, la misma
 *   que plataforma): el número del header y el del reporte agregado coinciden
 *   por construcción (mismo miembro/día → mismo neto).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { buildSheetRangeReport, type SheetReportSource } from "@/lib/domain/sheet-range-report";
import { summarizeBacheTotals } from "@/lib/domain/bache-summary";
import { mergeInitiativeNames } from "@/lib/domain/seguimiento";

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8");
}

const TASK_ID = "task-m6";
const DAY = "2026-09-24";

function singleMemberSource(): SheetReportSource {
  return {
    taskId: TASK_ID,
    taskTitle: "M6",
    members: [{ memberId: "m-edu", memberName: "Eduardo Cardoso" }],
    doneByMemberDate: new Map([["m-edu", new Map([[DAY, 4]])]]),
    elapsedByMemberDate: new Map([["m-edu", new Map([[DAY, { avgSeconds: 90, rows: 4 }]])]]),
    ultimaByMemberDate: new Map([["m-edu", new Map([[DAY, `${DAY} 09:16:00`]])]]),
    windowsByMemberDate: new Map([
      [
        "m-edu",
        new Map([
          [DAY, [{ start: `${DAY} 09:00:00`, end: `${DAY} 09:02:00` }, { start: `${DAY} 09:14:00`, end: `${DAY} 09:16:00` }]],
        ]),
      ],
    ]),
    bachesByMemberDate: new Map([
      ["m-edu", new Map([[DAY, [{ from: `${DAY} 09:02:00`, to: `${DAY} 09:14:00`, seconds: 720 }]]])],
    ]),
    excessByMemberDate: new Map([
      ["m-edu", new Map([[DAY, [{ period: "morning", excessSeconds: 300 }]]])],
    ]),
    windowJustified: new Map(),
    excessJustified: new Map(),
    holidays: new Map(),
    desde: DAY,
    hasta: DAY,
  };
}

describe("seguimiento single-view — una vista = un dato (sin bloque embebido)", () => {
  it("supervisor: planilla monta la agregada y NO el detalle embebido", () => {
    const page = readSource("app/seguimiento/page.tsx");
    assert.match(page, /SheetAggregatedSection/);
    assert.match(page, /getSheetRangeReport/);
    assert.match(page, /<SeguimientoRangeReport/);
    assert.match(page, /disableDrilldown/);
    assert.match(page, /initiativeTitle/);
    assert.ok(!page.includes("<TaskSheetDetail"), "TaskSheetDetail ya no se monta en /seguimiento");
    assert.ok(!page.includes("ActiveSheetChrome"), "ActiveSheetChrome ya no se monta en /seguimiento");
    assert.ok(!page.includes("SheetDetailSection"), "SheetDetailSection se reemplazó por la agregada");
  });

  it("PM: planilla monta la MISMA agregada que supervisor y NO el detalle", () => {
    const page = readSource("app/pm/seguimiento/page.tsx");
    assert.match(page, /getSheetRangeReport/);
    assert.match(page, /<SeguimientoRangeReport/);
    assert.match(page, /disableDrilldown/);
    assert.match(page, /initiativeTitle/);
    assert.ok(!page.includes("<TaskSheetDetail"), "TaskSheetDetail ya no se monta en /pm/seguimiento");
  });

  it("planilla y plataforma montan EXACTAMENTE los mismos componentes de reporte", () => {
    for (const file of ["app/seguimiento/page.tsx", "app/pm/seguimiento/page.tsx"]) {
      const src = readSource(file);
      assert.match(src, /SeguimientoRangeReport/, `${file} monta el reporte agregado`);
      // Decisión 2026-09: la sección histórica sale de /seguimiento (sigue
      // viva en /members/baches y /pm/seguimiento/baches); la reemplaza el
      // encabezado del día (mismo componente para ambas fuentes y roles).
      assert.ok(!src.includes("BachesInitiativeMetrics"), `${file} ya no monta los promedios históricos`);
      assert.match(src, /InitiativeDayHeader/, `${file} monta el encabezado del día compartido`);
    }
    const view = readSource("components/feature/seguimiento/seguimiento-view.tsx");
    assert.match(view, /BachePersonDialog/, "el diálogo de planilla vive en la vista compartida");
    assert.match(view, /MemberDayDialog/, "el diálogo de plataforma vive en la vista compartida");
  });

  it("TaskSheetDetail NO se borró: sigue vivo solo en /tasks/[id]", () => {
    const detail = readSource("components/feature/task-sheet-detail.tsx");
    assert.match(detail, /export function TaskSheetDetail/);
    const taskPage = readSource("app/tasks/[id]/page.tsx");
    assert.match(taskPage, /<TaskSheetDetail/);
  });
});

describe("seguimiento — mergeada sin movimiento Supabase muestra la planilla", () => {
  it("mismo nombre en sheets+supabase da UNA entrada sheets con schemaId (la que el fallback detecta)", () => {
    const refs = mergeInitiativeNames(
      [{ id: "t1", title: "IgnaWeb", sortMs: 1 }],
      [{ schemaId: "s1", name: "IgnaWeb", sortMs: 2 }],
    );
    assert.equal(refs.length, 1);
    assert.equal(refs[0].source, "sheets");
    assert.equal(refs[0].schemaId, "s1");
  });

  it("supervisor: la mergeada monta el fallback de planilla solo sin movimiento Supabase", () => {
    const page = readSource("app/seguimiento/page.tsx");
    assert.match(page, /MergedSheetFallbackSection/);
    assert.match(page, /if \(scoped\.hasMovement\) return null/);
    assert.match(page, /fetchSheetAggregatedReport/);
    assert.match(page, /suppressEmpty/);
    assert.match(page, /mergedTask/);
    // Con movimiento Supabase la agregada Supabase sigue mandando (el
    // fallback no monta nada) y la card "Sin movimiento" no se pinta.
    assert.ok(!page.includes("<TaskSheetDetail"), "el fallback no resucita el detalle embebido");
  });

  it("PM: la mergeada sin movimiento carga la planilla y oculta el reporte vacío", () => {
    const page = readSource("app/pm/seguimiento/page.tsx");
    assert.match(page, /mergedSupabaseEmpty/);
    assert.match(page, /hideSupabaseReport = sheetsPure \|\| mergedSupabaseEmpty/);
    assert.ok(
      page.includes("(!active.schemaId || mergedSupabaseEmpty)"),
      "la planilla mergeada sin movimiento carga su agregada",
    );
    assert.ok(!page.includes("<TaskSheetDetail"), "el fallback no resucita el detalle embebido en PM");
  });
});

describe("seguimiento single-view — mismo miembro/día, mismo número (un solo camino)", () => {
  it("el fold de planilla usa la capa canónica única (header = agregada por construcción)", () => {
    const range = buildSheetRangeReport(singleMemberSource());
    assert.equal(range.days.length, 1);
    const stats = range.days[0].ranked.find((r) => r.key === "m-edu")?.stats;
    assert.ok(stats, "Eduardo rankea con sus 4 tareas");
    // Capa canónica directa con LOS MISMOS insumos: el fold no reimplementa
    // el neto (si lo hiciera, este número divergiría como el bug original).
    const canonical = summarizeBacheTotals({
      baches: [{ seconds: 720, justified: false, justifiedSeconds: 0 }],
      excessByPeriod: [{ seconds: 300 }],
      justifiedExcessSeconds: 0,
    });
    assert.equal(stats?.baches, canonical.bacheSeconds, "bache del header = bache de la agregada");
    assert.equal(stats?.excessSeconds, canonical.excessSeconds, "exceso idéntico");
    assert.equal(stats?.dayTotalSeconds, canonical.netSeconds, "total del día idéntico (bache + exceso)");
    assert.equal(stats?.dayTotalSeconds, 1020, "720 bache + 300 exceso");
  });
});
