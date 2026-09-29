/**
 * Badges de desvío en el timeline + "Focos de hoy" ampliado (2026-09-24).
 *
 * Pedido de usuario sobre el change anterior: (1) los badges de desvío van
 * en las filas del timeline ("Día en línea"), NO en "Focos de hoy"; (2)
 * "Focos de hoy" quedó chico — filas con más aire, valores más legibles.
 *
 * Fija por código que:
 * - `timelineList` deriva `classifyDeviation(row.stats, header)` (MISMO
 *   header del encabezado, 0 queries) y pinta `<DeviationBadges>` dentro de
 *   la fila clickeable (junto al avatar y al `MemberTimeline` — el click y
 *   el avatar intactos, sin gates de `readOnly`);
 * - la tabla Focos YA NO pinta badges (ni clasifica) pero conserva el click
 *   por fila (`setSheetDrillKey(row.key)` / `setDrilldownKey(row.key)`);
 * - Focos ampliado: tabla `text-[15px]`, filas `py-3.5`, card más alta —
 *   con el MISMO `ScrollArea` visible de antes (un solo ScrollArea en la
 *   vista) y sin paleta nueva (tokens + dark mode).
 *
 * La lógica y los umbrales NO se tocan: los cubre
 * tests/initiative-day-deviation.test.ts (verde, sin cambios).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8")
}

const VIEW = "components/feature/seguimiento/seguimiento-view.tsx"

function view(): string {
  return readSource(VIEW)
}

/** Bloque `timelineList` (filas de "Día en línea", antes del return). */
function timelineBlock(source: string): string {
  const start = source.indexOf("const timelineList")
  const end = source.indexOf("{timelineList}")
  assert.ok(start !== -1 && end !== -1 && start < end, "timelineList existe y se renderiza")
  return source.slice(start, end)
}

/** Cuerpo de la fila clickeable del timeline (avatar + badges + barra). */
function rowBodyBlock(source: string): string {
  const start = source.indexOf("const rowBody")
  const end = source.indexOf("key={member.key}")
  assert.ok(start !== -1 && end !== -1 && start < end, "rowBody existe antes de la fila")
  return source.slice(start, end)
}

/** Tabla "Focos de hoy" (desde su título JSX hasta el cierre de la tabla). */
function focosBlock(source: string): string {
  const start = source.indexOf(">Focos de hoy</p>")
  const end = source.indexOf("</table>")
  assert.ok(start !== -1 && end !== -1 && start < end, "la tabla Focos existe")
  return source.slice(start, end)
}

describe("timeline-badges — el desvío vive en las filas de Día en línea", () => {
  it("la fila del timeline clasifica contra el MISMO header (0 queries, sin gates)", () => {
    const block = timelineBlock(view())
    assert.match(block, /classifyDeviation\(row\.stats, header\)/, "deriva de lo ya cargado")
  })

  it("la fila clickeable pinta los badges junto al avatar y a la barra", () => {
    const body = rowBodyBlock(view())
    assert.match(body, /PersonAvatar/, "el avatar sigue en la fila")
    assert.match(body, /<DeviationBadges/, "los badges viven en la fila del timeline")
    assert.match(body, /MemberTimeline/, "la barra sigue en la fila")
    assert.ok(
      body.indexOf("<DeviationBadges") > body.indexOf("PersonAvatar"),
      "los badges van junto al nombre, dentro de la fila clickeable",
    )
  })

  it("los badges del timeline son solo visuales (PM ve lo mismo, shipping oculta ritmo)", () => {
    const block = timelineBlock(view())
    const badgeAt = block.indexOf("<DeviationBadges")
    assert.ok(badgeAt > -1, "hay badges en el timeline")
    const badgeBlock = block.slice(badgeAt, block.indexOf("/>", badgeAt))
    assert.ok(!badgeBlock.includes("readOnly"), "sin gate de readOnly")
    assert.match(badgeBlock, /shippingMode \? \{ \.\.\.deviation, taskTime: null \}/, "shipping oculta ritmo")
  })

  it("el click en la fila y el avatar siguen funcionando", () => {
    const source = view()
    assert.match(source, /setDrilldownKey\(member\.key\)/, "Supabase abre MemberDayDialog")
    assert.match(source, /setSheetDrillKey\(member\.key\)/, "planilla abre BachePersonDialog")
    assert.match(rowBodyBlock(source), /PersonAvatar/, "el avatar sigue montado en la fila")
  })
})

describe("focos-sin-badges — Focos de hoy ya no pinta desvíos", () => {
  it("la tabla Focos no clasifica ni pinta badges", () => {
    const block = focosBlock(view())
    assert.ok(!block.includes("DeviationBadges"), "sin badges en Focos")
    assert.ok(!block.includes("classifyDeviation"), "sin clasificación en Focos")
  })

  it("las filas de Focos siguen clickeables (drill-down intacto)", () => {
    const block = focosBlock(view())
    assert.match(block, /setSheetDrillKey\(row\.key\)/, "planilla abre la justificación")
    assert.match(block, /setDrilldownKey\(row\.key\)/, "Supabase abre el diálogo")
  })
})

describe("focos-ampliado — filas con aire y valores legibles, scroll intacto", () => {
  it("filas con más aire y texto más grande (tokens + dark mode, sin paleta nueva)", () => {
    const block = focosBlock(view())
    assert.match(block, /text-\[15px\]/, "tabla y título más grandes")
    assert.match(block, /py-3\.5/, "filas con más aire")
    assert.match(block, /font-medium/, "valores más legibles")
    assert.ok(!block.includes("amber-600") || block.includes("dark:text-amber-400"), "ámbar con dark mode")
  })

  it("el scroll visible sigue en el MISMO ScrollArea acotado (sin regresión)", () => {
    const source = view()
    assert.equal(
      source.split("<ScrollArea").length - 1,
      1,
      "un solo ScrollArea (Focos); el Día en línea no scrollea",
    )
    assert.match(source, /lg:h-\[600px\]/, "la card Focos conserva su altura fija (ampliada)")
  })
})
