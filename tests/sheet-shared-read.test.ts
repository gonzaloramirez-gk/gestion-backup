import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { insertMember } from '@/lib/db/repos/members'
import { insertTask } from '@/lib/db/repos/tasks'
import { insertSheetRows, replaceTaskSheetMembers } from '@/lib/db/repos/task-sheets'
import { createSheetReadContext, getTaskSheetView, recomputeTaskSheetDates, scopedSheetRangeDates } from '@/lib/services/task-sheets'
import { getSheetGlobalDayHeaders, getSheetRangeReport, getSheetSeguimientoReport } from '@/lib/services/sheet-range-report'
import { resetDb, testDb } from './helpers/db'

beforeEach(async () => { await resetDb() })

test('sheet request context shares a promise, evicts failures, and never crosses requests', async () => {
  const one = createSheetReadContext()
  const two = createSheetReadContext()
  let calls = 0
  const load = async () => ++calls
  assert.deepEqual(await Promise.all([one.read('a',load),one.read('a',load)]),[1,1])
  assert.equal(await two.read('a',load),2)
  await assert.rejects(one.read('failed', async () => { throw new Error('retry me') }))
  assert.equal(await one.read('failed',load),3)
  one.forget('a')
  assert.equal(await one.read('a',load),4)
})

test('shared sheet report is deeply equal for permissions, shipping, empty cell and 1/7/>7-day ranges', async () => {
  const db = await testDb()
  for (const [id,cell] of [['user-a','Celula A'],['user-b','Celula B']]) {
    await db.execute({sql:'INSERT INTO users (id,username,password_hash,role,celula,created_at) VALUES (?,?,?, ?,?,?)',args:[id,id,'hash','supervisor',cell,'2026-10-05']})
  }
  const memberIds: string[] = []
  for (const userId of ['user-a','user-b']) {
    const member = await insertMember(userId,{name:userId,role:'',displayColor:'#0a84ff',status:'active',joinedAt:'2026-01-01'})
    memberIds.push(member.id)
  }
  const task = await insertTask('user-a',{title:'M6 parity',sheetUrl:'https://docs.google.com/spreadsheets/d/parity/edit'})
  await replaceTaskSheetMembers(task.id,memberIds.map((memberId,index) => ({memberId,sheetUser:`user-${index}`})))
  const dates = ['2026-09-29','2026-10-05']
  await insertSheetRows(task.id,memberIds.flatMap(memberId => dates.flatMap(date => ['09:00','09:20'].map((time,index) => ({memberId,date,result:'done',timestampStart:`${date} ${time}:00`,timestampEnd:`${date} ${time}:30`,elapsedSeconds:30,sortOrder:index+1})))))
  await recomputeTaskSheetDates(task,dates)
  for (const viewer of [{id:'user-admin',role:'pm' as const},{id:'user-a',role:'supervisor' as const}]) {
    for (const celula of [null,'Celula A','Celula B','missing']) {
      for (const desde of ['2026-10-05','2026-09-29','2026-09-28']) {
        for (const isShipping of [false,true]) {
          const hasta = '2026-10-05'
          const scoped = scopedSheetRangeDates(desde,hasta) !== null
          const detail = await getTaskSheetView(viewer,task.id,scoped ? celula : null,scoped ? {desde,hasta,...(isShipping ? {globalRoster:true} : null)} : {unscoped:true})
          const range = await getSheetRangeReport({detail,desde,hasta})
          const globalReport = range?.days.length ? await getSheetGlobalDayHeaders({viewer,taskId:task.id,desde,hasta,scopedCelula:celula,isShipping}) : null
          const actual = await getSheetSeguimientoReport({viewer,taskId:task.id,celula,desde,hasta,isShipping})
          assert.deepEqual(actual,{detail,range,globalReport},JSON.stringify({viewer,celula,desde,isShipping}))
          if (celula === 'missing' && scoped) { assert.equal(actual.detail.members.length,0); assert.equal(actual.globalReport,null) }
          if (viewer.role === 'supervisor' && celula === null && scoped && !isShipping) assert.deepEqual(actual.detail.members.map(m=>m.memberId),[memberIds[0]])
        }
      }
    }
  }
})



test('global header errors remain best-effort while missing scoped task still fails', async () => {
  await testDb()
  const args = {viewer:{id:'user-a',role:'supervisor' as const},taskId:'missing-task',desde:'2026-10-05',hasta:'2026-10-05'}
  const warn = console.warn
  console.warn = () => {}
  try {
    assert.equal(await getSheetGlobalDayHeaders({...args,scopedCelula:'Celula A',readContext:createSheetReadContext()}),null)
    await assert.rejects(getSheetSeguimientoReport({...args,celula:'Celula A'}),/Tarea no encontrada/)
  } finally { console.warn = warn }
})
