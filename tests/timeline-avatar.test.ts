/**
 * Avatar en el timeline ("Día en línea") de la nueva UI, en Supabase Y
 * planilla (2026-09-24).
 *
 * La vista agregada es UN solo componente (`SeguimientoRangeReport` →
 * `SeguimientoReport` → filas del timeline) para ambas fuentes, así que el
 * avatar se agrega UNA vez y cubre planilla y plataforma por construcción.
 * Fuente de datos: la que ya usa el roster (`people` con `display_name` +
 * `picture` de Google; sin foto, iniciales con color vía el sistema existente
 * `PersonAvatar` — sin inventar un sistema nuevo).
 *
 * Fija que:
 * - la vista monta `PersonAvatar` en las filas del timeline con la paleta
 *   existente (mismo set que `TaskSheetDetail`);
 * - el fold puro de planilla preserva `picture` hasta las stats (el avatar
 *   tiene de dónde salir en ambas fuentes);
 * - la capa de plataforma expone `picture` en sus stats;
 * - el fallback de iniciales sigue la fórmula única (`getInitials`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { buildSheetRangeReport } from "@/lib/domain/sheet-range-report";
import { getInitials } from "@/components/feature/person-avatar";

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8");
}

describe("timeline-avatar — las filas del Día en línea muestran el avatar", () => {
  it("la vista usa el sistema existente PersonAvatar (foto + iniciales con color)", () => {
    const view = readSource("components/feature/seguimiento/seguimiento-view.tsx");
    assert.match(view, /PersonAvatar/, "las filas del timeline montan el avatar existente");
    assert.match(view, /TIMELINE_AVATAR_PALETTE/, "iniciales con color (paleta existente, sin sistema nuevo)");
    assert.match(view, /member\.stats\.picture/, "la foto sale del roster (people.picture)");
  });

  it("el avatar vive en las filas del timeline (no solo en la tabla de Focos)", () => {
    const view = readSource("components/feature/seguimiento/seguimiento-view.tsx");
    assert.match(view, /timelineList/, "la lista del Día en línea existe");
    // El avatar se monta dentro de la lista del timeline (Día en línea), no
    // en la tabla de Focos: PersonAvatar aparece antes que MemberTimeline.
    const avatarAt = view.indexOf("PersonAvatar");
    const timelineAt = view.indexOf("MemberTimeline");
    assert.ok(avatarAt !== -1 && timelineAt !== -1 && avatarAt < view.lastIndexOf("MemberTimeline"), "avatar junto al timeline");
  });

  it("planilla y plataforma comparten el timeline con avatar (un solo componente)", () => {
    const view = readSource("components/feature/seguimiento/seguimiento-view.tsx");
    assert.match(view, /export function SeguimientoReport/, "un solo reporte para ambas fuentes");
    assert.match(view, /export function SeguimientoRangeReport/, "un solo rango para ambas fuentes");
    for (const file of ["app/seguimiento/page.tsx", "app/pm/seguimiento/page.tsx"]) {
      assert.match(readSource(file), /SeguimientoRangeReport/, `${file} monta la vista compartida (con avatar)`);
    }
  });

  it("el fold puro de planilla preserva picture hasta las stats", () => {
    const day = "2026-09-24";
    const range = buildSheetRangeReport({
      taskId: "task-m6",
      taskTitle: "M6",
      members: [
        { memberId: "m1", memberName: "Ana", picture: "https://lh3.googleusercontent.com/pic-ana" },
        { memberId: "m2", memberName: "Beto" },
      ],
      doneByMemberDate: new Map([
        ["m1", new Map([[day, 2]])],
        ["m2", new Map([[day, 1]])],
      ]),
      elapsedByMemberDate: new Map(),
      ultimaByMemberDate: new Map(),
      windowsByMemberDate: new Map([
        ["m1", new Map([[day, [{ start: `${day} 09:00:00`, end: `${day} 09:01:00` }]]])],
        ["m2", new Map([[day, [{ start: `${day} 09:00:00`, end: `${day} 09:01:00` }]]])],
      ]),
      bachesByMemberDate: new Map(),
      excessByMemberDate: new Map(),
      windowJustified: new Map(),
      excessJustified: new Map(),
      holidays: new Map(),
      desde: day,
      hasta: day,
    });
    const ana = range.days[0].ranked.find((r) => r.key === "m1")?.stats;
    const beto = range.days[0].ranked.find((r) => r.key === "m2")?.stats;
    assert.equal(ana?.picture, "https://lh3.googleusercontent.com/pic-ana", "con foto: el avatar la usa");
    assert.equal(beto?.picture ?? null, null, "sin foto: iniciales con color (fallback)");
  });

  it("la capa de plataforma expone picture en sus stats (misma fuente people)", () => {
    const service = readSource("lib/services/seguimiento.ts");
    assert.match(service, /picture\?: string \| null/, "las stats llevan la foto");
    assert.match(service, /picture: person\?\.picture/, "el reporte la resuelve del roster (people)");
  });

  it("el fallback de iniciales es la fórmula única (dos primeras palabras)", () => {
    assert.equal(getInitials("Eduardo Cardoso"), "EC");
    assert.equal(getInitials("Ana"), "A");
    assert.equal(getInitials("  juan   pérez  "), "JP");
  });
});
