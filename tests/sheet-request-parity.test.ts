import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createClient, type Client } from '@libsql/client'
import * as sheetReports from '@/lib/services/sheet-range-report'
import { getTaskSheetView, invalidateTaskSheetDerivedCache } from '@/lib/services/task-sheets'

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value, (_key, v) => v instanceof Map ? [...v] : v instanceof Set ? [...v] : v)).digest('hex')
}

test('snapshot: sheet detail/report/global headers preserve all cells across 1/7/>7 days', { skip: !process.env.SHEET_SNAPSHOT_SOURCE }, async () => {
  process.env.READ_CACHE_TTL_MS = '0'
  const dbPath = join(tmpdir(), `sheet-parity-${process.pid}.db`)
  copyFileSync(process.env.SHEET_SNAPSHOT_SOURCE!, dbPath)
  const raw = createClient({ url: `file:${dbPath.replaceAll('\\', '/')}` })
  let reads = 0
  const counted = new Proxy(raw, { get(target, prop) {
    if (prop === 'execute') return async (...args: Parameters<Client['execute']>) => { reads++; return target.execute(...args) }
    const value = Reflect.get(target, prop)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  ;(globalThis as typeof globalThis & { __trackerDatabase?: Promise<Client> }).__trackerDatabase = Promise.resolve(counted)
  const taskId = 'db3d3abc-2989-43ac-ba8e-2ced105df3f6'
  const cells = (await raw.execute('SELECT DISTINCT celula FROM users WHERE celula IS NOT NULL ORDER BY celula')).rows.map(r => String(r.celula))
  const viewers = [{ id: 'user-admin', role: 'pm' as const }, { id: 'user-gonza', role: 'supervisor' as const }]
  const cases = viewers.flatMap(viewer => [null, ...cells, 'Celula inexistente'].flatMap(celula => ['2026-10-05','2026-09-29','2026-09-28'].map(desde => ({viewer,celula,desde,hasta:'2026-10-05'}))))
  const goldenPath = process.env.SHEET_SNAPSHOT_GOLDEN!
  const capture = process.env.SHEET_SNAPSHOT_CAPTURE === '1'
  const golden: Record<string,{hash:string;queries:number}> = capture ? {} : JSON.parse(readFileSync(goldenPath,'utf8'))
  for (const args of cases) {
    invalidateTaskSheetDerivedCache(taskId)
    reads = 0
    const key = JSON.stringify(args)
    let result: unknown
    if (capture) {
      const scoped = args.desde !== '2026-09-28'
      const detail = await getTaskSheetView(args.viewer,taskId,scoped ? args.celula : null,scoped ? {desde:args.desde,hasta:args.hasta} : {unscoped:true})
      const range = await sheetReports.getSheetRangeReport({detail,desde:args.desde,hasta:args.hasta})
      const globalReport = !range?.days.length ? null : await sheetReports.getSheetGlobalDayHeaders({viewer:args.viewer,taskId,desde:args.desde,hasta:args.hasta,scopedCelula:args.celula})
      result = {detail,range,globalReport}
    } else {
      const load = (sheetReports as unknown as { getSheetSeguimientoReport: (args: unknown) => Promise<unknown> }).getSheetSeguimientoReport
      result = await load({...args,taskId})
    }
    const hash = digest(result)
    if (capture) golden[key] = {hash,queries:reads}
    else { assert.equal(hash,golden[key].hash,`deep output digest: ${key}`); assert.ok(reads <= golden[key].queries,`SQL budget: ${key}: ${golden[key].queries}->${reads}`); console.log(`SHEET_PARITY ${key} queries=${golden[key].queries}->${reads}`) }
  }
  if (capture) writeFileSync(goldenPath,JSON.stringify(golden))
  raw.close()
  delete (globalThis as typeof globalThis & { __trackerDatabase?: Promise<Client> }).__trackerDatabase
})
