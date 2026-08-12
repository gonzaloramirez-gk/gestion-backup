/**
 * normalizePersonName — pure function tests (no DB).
 * Task 1.3: accents, emails, spaces, hyphens, case; idempotent; null.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { normalizePersonName, personIdOf } from "@/lib/domain/person"

describe("normalizePersonName", () => {
  it("strips accents (NFD + combining marks)", () => {
    assert.equal(normalizePersonName("Juan Pérez"), "juan.perez")
    assert.equal(normalizePersonName("María José Muñoz"), "maria.jose.munoz")
    assert.equal(normalizePersonName("ÁÉÍÓÚ Ñ"), "aeiou.n")
  })

  it("drops the email domain (everything after @)", () => {
    assert.equal(normalizePersonName("juan.perez@corp.com"), "juan.perez")
  })

  it("drops the whole email when wrapped in angle brackets (sheet format)", () => {
    assert.equal(normalizePersonName("Juan Pérez <juan.perez@corp.com>"), "juan.perez")
    assert.equal(normalizePersonName("Eduardo Cardoso <ext_cardedua@corp.com>"), "eduardo.cardoso")
  })

  it("collapses spaces, hyphens and underscores into dots", () => {
    assert.equal(normalizePersonName("JUAN  Perez"), "juan.perez")
    assert.equal(normalizePersonName("juan-perez"), "juan.perez")
    assert.equal(normalizePersonName("juan_perez"), "juan.perez")
    assert.equal(normalizePersonName("  juan   perez  "), "juan.perez")
  })

  it("is case-insensitive", () => {
    assert.equal(normalizePersonName("JUAN PEREZ"), "juan.perez")
    assert.equal(normalizePersonName("Juan Perez"), normalizePersonName("juan pÉREZ"))
  })

  it("normalizes different writings of the same person to one canonical", () => {
    const canonical = "juan.perez"
    for (const raw of ["Juan Pérez", "JUAN  Perez", "juan-perez", "Juan Perez <juan.perez@corp.com>", "juan.perez"]) {
      assert.equal(normalizePersonName(raw), canonical, `raw: ${raw}`)
    }
  })

  it("is idempotent", () => {
    const once = normalizePersonName("Juan Pérez <juan.perez@corp.com>")
    assert.equal(normalizePersonName(once!), once)
  })

  it("returns null when nothing recognizable remains", () => {
    assert.equal(normalizePersonName(""), null)
    assert.equal(normalizePersonName("   "), null)
    assert.equal(normalizePersonName("@"), null)
    assert.equal(normalizePersonName("@corp.com"), null)
    assert.equal(normalizePersonName("---"), null)
    assert.equal(normalizePersonName("___"), null)
  })
})

describe("personIdOf", () => {
  it("is an alias of normalizePersonName (canonical id = normalized name)", () => {
    assert.equal(personIdOf, normalizePersonName)
    assert.equal(personIdOf("Juan Pérez"), "juan.perez")
  })
})
