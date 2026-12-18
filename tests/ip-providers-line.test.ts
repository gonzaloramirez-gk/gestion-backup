/**
 * Línea de proveedores de geolocalización (IPinfo + ipwho.is): cada proveedor
 * se muestra en su propia fila con el número de IP a la derecha, uno arriba y
 * otro abajo. El componente es compartido por todos los logs de accesos.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { IpProvidersLine } from "@/components/feature/ip-providers"

const LOG = {
  ip: "201.179.92.143",
  location: "Mar del Plata, Buenos Aires",
  ipCountry: "AR",
  ipAsn: "AS22927",
  ipOrg: "Telefonica de Argentina",
  ipwhoLocation: "Mar del Plata, Buenos Aires",
  ipwhoCountry: "AR",
  ipwhoAsn: "AS22927",
  ipwhoOrg: "Telefonica de Argentina",
}

describe("IpProvidersLine — IP a la derecha por proveedor", () => {
  it("muestra la IP una vez por cada fila de proveedor (una arriba y otra abajo)", () => {
    const html = renderToStaticMarkup(createElement(IpProvidersLine, { log: LOG }))
    assert.equal((html.match(/201\.179\.92\.143/g) ?? []).length, 2, html)
    assert.match(html, /IPinfo:[\s\S]*?201\.179\.92\.143/)
    assert.match(html, /ipwho\.is:[\s\S]*?201\.179\.92\.143/)
  })

  it("conserva las dos filas con su resumen aunque falte la IP", () => {
    const html = renderToStaticMarkup(createElement(IpProvidersLine, { log: { ...LOG, ip: null } }))
    assert.match(html, /IPinfo:/)
    assert.match(html, /ipwho\.is:/)
    assert.equal((html.match(/—/g) ?? []).length, 2, html)
  })

  it("no renderiza nada si ambos proveedores están vacíos", () => {
    const html = renderToStaticMarkup(
      createElement(IpProvidersLine, {
        log: { ip: "201.179.92.143", location: null, ipCountry: null, ipAsn: null, ipOrg: null },
      }),
    )
    assert.equal(html, "")
  })
})
