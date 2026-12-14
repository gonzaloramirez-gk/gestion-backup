/**
 * Vista rápida de iniciativas (quick-view favorites + single-select,
 * 2026-09-23 — corrige la unión 2026-09-23: el filtro NUNCA concatena
 * iniciativas en la vista).
 *
 * Fija:
 * 1. `toggleVisibleKey` (agregar/quitar favoritos, puro y client-safe).
 * 2. `resolveVisibleKeys` (orden del usuario, stale fuera, comas opacas —
 *    NO hay parseo con comas — y vacío = fallback a todo sin persistir).
 * 3. Matemática del "+ N más" (`hiddenInitiativeCount` = total − visibles).
 * 4. El href de célula preserva el ?schema= único (crudo, single-select).
 * 5. Repo seguimiento_prefs (migración 080): default [], roundtrip,
 *    reemplazo, aislamiento por usuario y saneado.
 *
 * Patrón node:test + temp-file libsql (tests/helpers/db.ts).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  buildSeguimientoCelulaHref,
  buildSeguimientoGrupoHref,
  hiddenInitiativeCount,
  resolveVisibleKeys,
  toggleVisibleKey,
} from "@/lib/domain/seguimiento"
import { getSeguimientoPrefs, setSeguimientoPrefs } from "@/lib/db/repos/seguimiento-prefs"
import { mutate, query } from "@/lib/db/query"
import { resetDb, testDb } from "./helpers/db"

/** Usuarios mínimos (la FK user_id → users(id) se enforcea). */
async function seedUsers(ids: string[]): Promise<void> {
  const now = new Date().toISOString()
  for (const id of ids) {
    await mutate("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)", [
      id,
      `user-${id}`,
      "hash",
      now,
    ])
  }
}

describe("toggleVisibleKey — favoritos de la vista rápida", () => {
  it("agrega al final y quita sin reordenar", () => {
    assert.deepEqual(toggleVisibleKey(["a", "b"], "c"), ["a", "b", "c"])
    assert.deepEqual(toggleVisibleKey(["a", "b", "c"], "b"), ["a", "c"])
  })

  it("toggle es simétrico: ausente agrega, presente quita", () => {
    assert.deepEqual(toggleVisibleKey(["a"], "z"), ["a", "z"])
    assert.deepEqual(toggleVisibleKey(["a", "z"], "z"), ["a"])
  })

  it("keys vacías o en blanco no tocan el conjunto", () => {
    assert.deepEqual(toggleVisibleKey(["a"], ""), ["a"])
    assert.deepEqual(toggleVisibleKey(["a"], "   "), ["a"])
  })

  it("quitar la última deja [] (el caller muestra todo sin persistir)", () => {
    assert.deepEqual(toggleVisibleKey(["a"], "a"), [])
  })
})

describe("resolveVisibleKeys — conjunto efectivo", () => {
  const known = new Set(["a", "b", "c"])

  it("preserva el orden del usuario y dropea lo stale", () => {
    assert.deepEqual(resolveVisibleKeys(["c", "stale", "a"], known), ["c", "a"])
  })

  it("deduplica y recorta espacios", () => {
    assert.deepEqual(resolveVisibleKeys([" b ", "a", "b"], known), ["b", "a"])
  })

  it("las comas NO se parten: 'a,b' es un token opaco que no resuelve", () => {
    assert.deepEqual(resolveVisibleKeys(["a,b"], known), [])
  })

  it("vacío → [] (fallback nunca-vacío: mostrar todo sin guardar)", () => {
    assert.deepEqual(resolveVisibleKeys([], known), [])
  })
})

describe("hiddenInitiativeCount — matemática del '+ N más'", () => {
  it("total − visibles, clamp a 0", () => {
    assert.equal(hiddenInitiativeCount(10, 4), 6)
    assert.equal(hiddenInitiativeCount(4, 4), 0)
    assert.equal(hiddenInitiativeCount(2, 4), 0)
  })
})

describe("buildSeguimientoCelulaHref — preserva el ?schema= único", () => {
  it("el ?schema= single viaja crudo al cambiar de célula", () => {
    const href = buildSeguimientoCelulaHref("/seguimiento", {
      desde: "2026-09-20",
      hasta: "2026-09-23",
      schemaParam: "id-a",
      activeFallback: "id-a",
      celula: "M6",
    })
    assert.match(href, /schema=id-a/)
    assert.doesNotMatch(href, /,/)
    assert.match(href, /celula=M6/)
  })

  it("sin ?schema= usa el fallback (valor único de la activa)", () => {
    const href = buildSeguimientoCelulaHref("/pm/seguimiento", {
      desde: "2026-09-20",
      hasta: "2026-09-23",
      schemaParam: "",
      activeFallback: "id-a",
      celula: "M6",
    })
    assert.match(href, /schema=id-a/)
  })
})

describe("buildSeguimientoGrupoHref — scope por grupo, sin célula", () => {
  it("fija ?grupo=, preserva rango y el ?schema= crudo, y NUNCA lleva ?celula=", () => {
    const href = buildSeguimientoGrupoHref("/seguimiento", {
      desde: "2026-12-14",
      hasta: "2026-12-15",
      schemaParam: "id-a",
      activeFallback: "id-a",
      grupoId: "g-shipping",
    })
    assert.match(href, /grupo=g-shipping/)
    assert.match(href, /schema=id-a/)
    assert.match(href, /desde=2026-12-14/)
    assert.match(href, /hasta=2026-12-15/)
    assert.doesNotMatch(href, /celula=/)
  })

  it("sin ?schema= usa el fallback (valor único de la activa)", () => {
    const href = buildSeguimientoGrupoHref("/seguimiento", {
      desde: "2026-12-14",
      hasta: "2026-12-14",
      schemaParam: "",
      activeFallback: "id-a",
      grupoId: "g-shipping",
    })
    assert.match(href, /schema=id-a/)
    assert.match(href, /grupo=g-shipping/)
  })
})

describe("seguimiento_prefs — vista rápida per-user (migración 080)", () => {
  it("la migración crea la tabla y el default es []", async () => {
    await testDb()
    try {
      const tables = await query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'seguimiento_prefs'",
      )
      assert.equal(tables.length, 1)
      assert.deepEqual(await getSeguimientoPrefs("user-nuevo"), [])
    } finally {
      await resetDb()
    }
  })

  it("roundtrip + reemplazo + aislamiento por usuario", async () => {
    await testDb()
    try {
      await seedUsers(["user-a", "user-b"])
      await setSeguimientoPrefs("user-a", ["id-1", "id-2"])
      assert.deepEqual(await getSeguimientoPrefs("user-a"), ["id-1", "id-2"])
      // Otro usuario no ve ni pisa lo ajeno.
      assert.deepEqual(await getSeguimientoPrefs("user-b"), [])
      await setSeguimientoPrefs("user-b", ["id-3"])
      assert.deepEqual(await getSeguimientoPrefs("user-a"), ["id-1", "id-2"])
      assert.deepEqual(await getSeguimientoPrefs("user-b"), ["id-3"])
      // Reemplaza (no acumula).
      await setSeguimientoPrefs("user-a", ["id-9"])
      assert.deepEqual(await getSeguimientoPrefs("user-a"), ["id-9"])
    } finally {
      await resetDb()
    }
  })

  it("sanea: no-strings, vacíos y duplicados fuera", async () => {
    await testDb()
    try {
      await seedUsers(["user-a"])
      await setSeguimientoPrefs("user-a", [" id-1 ", "", "id-1", "id-2"])
      assert.deepEqual(await getSeguimientoPrefs("user-a"), ["id-1", "id-2"])
    } finally {
      await resetDb()
    }
  })
})
