/**
 * normalizeIp — canonicalización de IPs para login/tracking logs.
 *
 * Cubre: IPv6 ya canónico (se mantiene), expandido/compresible, mayúsculas,
 * corchetes, zone id, IPv4, IPv4-mapped (::ffff:a.b.c.d → IPv4), y entradas
 * inválidas → null.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { normalizeIp } from "@/lib/ip"

describe("normalizeIp", () => {
  it("deja intacta una IPv6 ya canónica", () => {
    assert.equal(normalizeIp("2802:8012:2915:6b00:9e7:3369:42e3:455"), "2802:8012:2915:6b00:9e7:3369:42e3:455")
  })

  it("colapsa ceros a la izquierda y minúsculas", () => {
    assert.equal(normalizeIp("2802:8012:2915:6B00:09E7:3369:42E3:0455"), "2802:8012:2915:6b00:9e7:3369:42e3:455")
  })

  it("recomprime el run de ceros más largo (izquierdo en empate)", () => {
    assert.equal(normalizeIp("2001:0db8:0:0:0:0:2:1"), "2001:db8::2:1")
    assert.equal(normalizeIp("1:0:0:2:0:0:3:4"), "1::2:0:0:3:4")
    assert.equal(normalizeIp("1:2:3:4:5:6:7:0"), "1:2:3:4:5:6:7:0")
  })

  it("maneja casos borde de compresión", () => {
    assert.equal(normalizeIp("::1"), "::1")
    assert.equal(normalizeIp("::"), "::")
    assert.equal(normalizeIp("2001:db8:0:0:0:0:0:0"), "2001:db8::")
    assert.equal(normalizeIp("1:0:0:0:0:0:0:2"), "1::2")
  })

  it("saca corchetes y zone id", () => {
    assert.equal(normalizeIp("[2001:db8::1]"), "2001:db8::1")
    assert.equal(normalizeIp("fe80::1%eth0"), "fe80::1")
  })

  it("mantiene IPv4 y normaliza IPv4-mapped", () => {
    assert.equal(normalizeIp(" 8.8.8.8 "), "8.8.8.8")
    assert.equal(normalizeIp("::ffff:8.8.8.8"), "8.8.8.8")
    assert.equal(normalizeIp("::ffff:808:808"), "8.8.8.8")
    assert.equal(normalizeIp("::ffff:0:1"), "0.0.0.1")
  })

  it("devuelve null para entradas inválidas o vacías", () => {
    assert.equal(normalizeIp(null), null)
    assert.equal(normalizeIp(undefined), null)
    assert.equal(normalizeIp(""), null)
    assert.equal(normalizeIp("   "), null)
    assert.equal(normalizeIp("not-an-ip"), null)
    assert.equal(normalizeIp("2802:8012"), null)
  })
})