import { beforeEach, describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createRequire } from "node:module"
import { testDb, resetDb } from "./helpers/db"
import { listEmployeeWarnings } from "@/lib/db/repos/employee-late-warnings"
import { EmployeeWarningsBlock } from "@/components/feature/pm-dashboard/employee-warnings-block"
import { requirePm } from "@/lib/auth-guard"
import { sign } from "@/lib/auth"
const nextHeaders = createRequire(import.meta.url)("next/headers")

beforeEach(async () => {
  mock.restoreAll()
  await resetDb()
  const db = await testDb()
  await db.execute("INSERT INTO people (id, canonical_name, display_name, created_at) VALUES ('p','p','Persona','2026-01-01')")
  await db.execute("INSERT INTO employee_late_warning_logs (id, person_id, week_start, local_date, first_at, person_name, email, celula, weekly_count, message, status) VALUES ('w','p','2026-10-12','2026-10-14','2026-10-14T12:30:00.000Z','Persona','p@example.com','M6',3,'Recordá ingresar a las 09:15','failed')")
})

describe("PM employee warning history", () => {
  it("filters by local date and cell and renders truthful status and text", async () => {
    const logs = await listEmployeeWarnings({ desde: "2026-10-14", hasta: "2026-10-14", celula: "M6" })
    assert.equal(logs.length, 1)
    assert.equal((await listEmployeeWarnings({ desde: "2026-10-15", hasta: "2026-10-15", celula: null })).length, 0)
    assert.equal((await listEmployeeWarnings({ desde: "2026-10-14", hasta: "2026-10-14", celula: "M9" })).length, 0)
    const html = renderToStaticMarkup(createElement(EmployeeWarningsBlock, { logs }))
    assert.match(html, /Persona/)
    assert.match(html, /p@example.com/)
    assert.match(html, /9:30/)
    assert.match(html, /09:15/)
    assert.match(html, /Fallido/)
    assert.doesNotMatch(html, />Enviado</)
  })
  it("renders the empty state", () => {
    assert.match(renderToStaticMarkup(createElement(EmployeeWarningsBlock, { logs: [] })), /No hay avisos/)
  })
  it("rejects anonymous and non-PM access and permits PM", async () => {
    let token: string | undefined
    mock.method(nextHeaders, "cookies", async () => ({ get: () => token ? { value: token } : undefined }))
    await assert.rejects(requirePm(), /NEXT_REDIRECT/)
    token = sign("user-gonza")
    await assert.rejects(requirePm(), /NEXT_REDIRECT/)
    token = sign("user-admin")
    assert.equal(await requirePm(), "user-admin")
  })
})
