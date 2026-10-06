import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { createClient, type Client } from '@libsql/client'
import { copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { replaceMeetingsForDay } from '@/lib/db/repos/meetings'
import { insertMember } from '@/lib/db/repos/members'
import { getTaskById, insertTask, updateTaskById } from '@/lib/db/repos/tasks'
import { getTaskSheetDerived, insertSheetRows, listSheetRowsByDates, listStatsByDates, replaceTaskSheetMembers, upsertTaskSheetDerived } from '@/lib/db/repos/task-sheets'
import { buildBusyIndex, computeSheetStatGaps, findStaleSheetStatDates, getTaskSheetView, loadSheetCoverageForMembers, parseSheetDerivedPayload, recomputeTaskSheetDates } from '@/lib/services/task-sheets'
import { resetDb, testDb } from './helpers/db'

// One native client per file avoids Windows libsql finalizer races between
// migration-heavy fixtures. Every fixture has distinct users/members/tasks.
let sharedDb: Client
let fixtureNumber = 0
before(async () => { await resetDb(); sharedDb = await testDb() })
const DAYS = ['2026-09-29','2026-10-05']
const viewer = {id:'user-admin',role:'pm' as const}

async function fixture() {
  const db = sharedDb
  ;(globalThis as typeof globalThis & {__trackerDatabase?:Promise<Client>}).__trackerDatabase=Promise.resolve(db)
  const suffix = ++fixtureNumber
  const memberIds: string[] = []
  for (const [id,celula] of [[`repair-a-${suffix}`,'Celula A'],[`repair-b-${suffix}`,'Celula B']]) {
    await db.execute({sql:'INSERT INTO users(id,username,password_hash,role,celula,created_at) VALUES(?,?,?,?,?,?)',args:[id,id,'hash','supervisor',celula,'2026-01-01']})
    memberIds.push((await insertMember(id,{name:id,role:'',displayColor:'#0a84ff',status:'active',joinedAt:'2026-01-01'})).id)
  }
  const task = await insertTask(`repair-a-${suffix}`,{title:'M6 repair',sheetUrl:'https://docs.google.com/spreadsheets/d/repair/edit',gapThresholdSeconds:600,maxGapToleranceSeconds:300})
  await replaceTaskSheetMembers(task.id,memberIds.map((memberId,index)=>({memberId,sheetUser:`repair-${index}`})))
  await insertSheetRows(task.id,memberIds.flatMap(memberId=>DAYS.flatMap(date=>[
    {memberId,date,result:'done',timestampStart:`${date} 09:00:00`,timestampEnd:`${date} 09:30:00`,elapsedSeconds:1800,sortOrder:1,productId:'same'},
    {memberId,date,result:'done',timestampStart:`${date} 10:00:00`,timestampEnd:`${date} 10:01:00`,elapsedSeconds:60,sortOrder:2,productId:'next'},
  ])))
  const oldPayload = {version:1,gapThresholdSeconds:600,maxGapToleranceSeconds:180,memberIds,stats:[],gapDetails:[],intensity:[]}
  await upsertTaskSheetDerived(task.id,JSON.stringify(oldPayload),600,'2026-01-01T00:00:00.000Z')
  // Exact legacy writer, but the persisted config now requests 300 seconds.
  await recomputeTaskSheetDates({...task,maxGapToleranceSeconds:180},DAYS,{skipAggregates:true,skipNotifications:true,syncStamp:'2026-01-01T00:00:00.000Z'})
  return {db,task,memberIds}
}

function statementSql(statement: unknown): string {
  if (typeof statement === 'string') return statement
  if (Array.isArray(statement)) return String(statement[0])
  if (statement && typeof statement === 'object' && 'sql' in statement) return String(statement.sql)
  throw new Error('invalid instrumented statement')
}

function instrument(db: Client, options: {failBatches?:number;delayMs?:number;beforeBatch?:(attempt:number)=>Promise<void>} = {}) {
  const sql: string[] = []
  let successfulBatches = 0
  let writtenStats = 0
  let failures = options.failBatches ?? 0
  let batchAttempts = 0
  const proxy = new Proxy(db,{get(target,prop){
    if(prop==='execute') return async (...args: Parameters<Client['execute']>) => {
      const statement=args[0]
      sql.push(statementSql(statement))
      return target.execute(...args)
    }
    if(prop==='batch') return async (...args: Parameters<Client['batch']>) => {
      batchAttempts++
      await options.beforeBatch?.(batchAttempts)
      if(options.delayMs) await new Promise(resolve=>setTimeout(resolve,options.delayMs))
      if(failures>0){failures--;throw new Error('injected retryable batch failure')}
      const result=await target.batch(...args)
      successfulBatches++
      writtenStats+=args[0].filter(statement=>statementSql(statement).includes('INSERT INTO task_daily_stats')).length
      return result
    }
    const value=Reflect.get(target,prop)
    return typeof value==='function'?value.bind(target):value
  }})
  ;(globalThis as typeof globalThis & {__trackerDatabase?:Promise<Client>}).__trackerDatabase=Promise.resolve(proxy)
  return {sql,get successfulBatches(){return successfulBatches},get writtenStats(){return writtenStats}}
}

async function assertCanonical(taskId: string, memberIds:string[],dates:string[], frozenBaseline = true) {
  const task=(await getTaskById(taskId))!
  const rows=await listSheetRowsByDates(taskId,dates)
  const busy=await buildBusyIndex(rows)
  const coverage=await loadSheetCoverageForMembers(taskId,memberIds,dates)
  const expected=computeSheetStatGaps(task,rows,busy,coverage)
  const stats=await listStatsByDates(taskId,dates)
  assert.deepEqual(findStaleSheetStatDates(expected,stats,new Set(memberIds)),[])
  for(const stat of stats.filter(s=>s.result==='done')) {
    const gap=expected.get(`${stat.memberId}|${stat.date}`)!
    assert.deepEqual({total:stat.totalGapSeconds ?? 0,max:stat.maxGapSeconds ?? 0,count:stat.gapCount ?? 0},{total:gap.totalGapSeconds,max:gap.maxGapSeconds,count:gap.gapCount})
    // Frozen writer baseline: intra 1800−300=1500 plus INTER 1800.
    if(frozenBaseline && task.maxGapToleranceSeconds===300) assert.deepEqual({total:gap.totalGapSeconds,max:gap.maxGapSeconds,count:gap.gapCount},{total:3300,max:1800,count:2})
  }
}

test('scoped repair converges across cells/1/7 days and >60s without unscoped access or notification side effects',async()=>{
  const {db,task,memberIds}=await fixture()
  const counter=instrument(db)
  const originalNow=Date.now
  try {
    Date.now=()=>Date.parse('2026-10-05T22:00:00Z')
    const first=await getTaskSheetView(viewer,task.id,'Celula A',{desde:DAYS[1],hasta:DAYS[1]})
    assert.ok(counter.writtenStats>0)
    assert.equal(first.members.length,1)
    assert.equal(first.members[0].memberId,memberIds[0])
    const firstWrites=counter.writtenStats
    Date.now=()=>Date.parse('2026-10-05T22:01:31Z')
    const repeat=await getTaskSheetView(viewer,task.id,'Celula A',{desde:DAYS[1],hasta:DAYS[1]})
    assert.deepEqual(repeat,first)
    await getTaskSheetView(viewer,task.id,'Celula B',{desde:DAYS[1],hasta:DAYS[1]})
    assert.equal(counter.writtenStats,firstWrites)
    await getTaskSheetView(viewer,task.id,'Celula B',{desde:DAYS[0],hasta:DAYS[1]})
    const repairedWrites=counter.writtenStats
    assert.ok(repairedWrites>firstWrites)
    for(const celula of ['Celula A','Celula B']) await getTaskSheetView(viewer,task.id,celula,{desde:DAYS[0],hasta:DAYS[1]})
    assert.equal(counter.writtenStats,repairedWrites)
    await assertCanonical(task.id,memberIds,DAYS)
    assert.ok(!counter.sql.some(sql=>/notifications|notification_prefs/.test(sql)))
    assert.ok(!counter.sql.some(sql=>/FROM task_sheet_rows/.test(sql)&&!sql.includes('date IN')),'no full historical scan')
    const stored=(await getTaskSheetDerived(task.id))!
    assert.equal(parseSheetDerivedPayload(stored.payload)!.maxGapToleranceSeconds,180,'incompatible metadata is never relabeled')
  } finally {Date.now=originalNow}
})

test('identical concurrent repairs share pending work; a later config generation repairs independently in both directions',async()=>{
  const {db,task,memberIds}=await fixture()
  const counter=instrument(db,{delayMs:30})
  const options={desde:DAYS[1],hasta:DAYS[1]}
  const [one,two]=await Promise.all([getTaskSheetView(viewer,task.id,'Celula A',options),getTaskSheetView(viewer,task.id,'Celula A',options)])
  assert.deepEqual(one,two)
  assert.equal(counter.successfulBatches,1)
  for(const tolerance of [180,300]) {
    await updateTaskById(task.id,{maxGapToleranceSeconds:tolerance})
    const previous: number=counter.successfulBatches
    await getTaskSheetView(viewer,task.id,'Celula A',options)
    assert.equal(counter.successfulBatches,previous+1)
    await assertCanonical(task.id,memberIds,[DAYS[1]])
    await getTaskSheetView(viewer,task.id,'Celula B',options)
    assert.equal(counter.successfulBatches,previous+1)
  }
})

test('a failed maintenance batch is retryable and never marks the input generation repaired',async()=>{
  const {db,task,memberIds}=await fixture()
  const counter=instrument(db,{failBatches:1})
  const options={desde:DAYS[1],hasta:DAYS[1]}
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  assert.equal(counter.successfulBatches,0)
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  assert.equal(counter.successfulBatches,1)
  await assertCanonical(task.id,memberIds,[DAYS[1]])
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  assert.equal(counter.successfulBatches,1)
})

test('normal sync recompute retains notification emission; scoped maintenance does not emit',async()=>{
  const {db,task}=await fixture()
  const counter=instrument(db)
  await getTaskSheetView(viewer,task.id,'Celula A',{desde:DAYS[1],hasta:DAYS[1]})
  assert.ok(!counter.sql.some(sql=>sql.includes('INSERT INTO notifications')))
  await recomputeTaskSheetDates(task,[DAYS[1]])
  assert.ok(counter.sql.some(sql=>sql.includes('INSERT INTO notifications')),'default writer still emits sync notifications')
  const count=await db.execute('SELECT COUNT(*) AS n FROM notifications')
  assert.ok(Number(count.rows[0].n)>0)
})


async function addMeeting(db: Client, memberId: string) {
  const person = await db.execute({sql:'SELECT person_id FROM members WHERE id=?',args:[memberId]})
  await replaceMeetingsForDay(String(person.rows[0].person_id),DAYS[1],[{
    googleEventId:'repair-calendar',title:'Calendar mutation',status:'confirmed',
    start:`${DAYS[1]}T12:05:00Z`,end:`${DAYS[1]}T12:15:00Z`,
  }])
}

test('new rows, meetings and cross-task coverage invalidate a completed repair; each new source converges',async()=>{
  const {db,task,memberIds}=await fixture()
  const counter=instrument(db)
  const options={desde:DAYS[1],hasta:DAYS[1]}
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  await addMeeting(db,memberIds[0])
  let previous: number=counter.successfulBatches
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  assert.equal(counter.successfulBatches,previous+1)
  await assertCanonical(task.id,memberIds,[DAYS[1]],false)
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  assert.equal(counter.successfulBatches,previous+1)

  await insertSheetRows(task.id,[{memberId:memberIds[0],date:DAYS[1],result:'done',timestampStart:`${DAYS[1]} 15:00:00`,timestampEnd:`${DAYS[1]} 15:30:00`,elapsedSeconds:1800,sortOrder:3,productId:'new-generation'}])
  previous=counter.successfulBatches
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  assert.equal(counter.successfulBatches,previous+1)
  await assertCanonical(task.id,memberIds,[DAYS[1]],false)
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  assert.equal(counter.successfulBatches,previous+1)

  const other=await insertTask(task.createdBy,{title:'External coverage',sheetUrl:'https://docs.google.com/spreadsheets/d/external/edit'})
  await insertSheetRows(other.id,[{memberId:memberIds[0],date:DAYS[1],result:'done',timestampStart:`${DAYS[1]} 09:00:00`,timestampEnd:`${DAYS[1]} 15:31:00`,elapsedSeconds:23460,sortOrder:1}])
  previous=counter.successfulBatches
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  assert.equal(counter.successfulBatches,previous+1)
  await assertCanonical(task.id,memberIds,[DAYS[1]],false)
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  assert.equal(counter.successfulBatches,previous+1)
})

function barrier() {
  let release!:()=>void
  const promise=new Promise<void>(resolve=>{release=resolve})
  return {promise,release}
}

test('concurrent changed meeting inputs do not join a repair for the previous evidence',async()=>{
  const {db,task,memberIds}=await fixture()
  const enteredOld=barrier(),enteredNew=barrier(),releaseOld=barrier(),releaseNew=barrier()
  const counter=instrument(db,{beforeBatch:async attempt=>{
    if(attempt===1){enteredOld.release();await releaseOld.promise}
    if(attempt===2){enteredNew.release();await releaseNew.promise}
  }})
  const options={desde:DAYS[1],hasta:DAYS[1]}
  const first=getTaskSheetView(viewer,task.id,'Celula A',options)
  await enteredOld.promise
  await addMeeting(db,memberIds[0])
  const second=getTaskSheetView(viewer,task.id,'Celula A',options)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([enteredNew.promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('different inputs joined old pending repair')),2000)})])
  } finally { if(timer)clearTimeout(timer); releaseOld.release() }
  await first
  releaseNew.release()
  await second
  assert.equal(counter.successfulBatches,2)
  await assertCanonical(task.id,memberIds,[DAYS[1]],false)
  await getTaskSheetView(viewer,task.id,'Celula A',options)
  assert.equal(counter.successfulBatches,2)
})


test('snapshot: all M6 cells converge under scoped-only reads after >60 seconds', {skip:!process.env.M6_REPAIR_SNAPSHOT},async()=>{
  const copy=join(tmpdir(),`m6-repair-snapshot-${process.pid}.db`)
  copyFileSync(process.env.M6_REPAIR_SNAPSHOT!,copy)
  const db=createClient({url:`file:${copy.replaceAll('\\','/')}`})
  const previousUrl=process.env.TURSO_DATABASE_URL
  process.env.TURSO_DATABASE_URL=`file:${copy.replaceAll('\\','/')}`
  const counter=instrument(db)
  const originalNow=Date.now
  const taskId='db3d3abc-2989-43ac-ba8e-2ced105df3f6'
  try {
    const cells=(await db.execute('SELECT DISTINCT celula FROM users WHERE celula IS NOT NULL ORDER BY celula')).rows.map(row=>String(row.celula))
    const members=(await db.execute({sql:'SELECT member_id FROM task_sheet_members WHERE task_id=?',args:[taskId]})).rows.map(row=>String(row.member_id))
    for(const desde of [DAYS[1],DAYS[0]]) {
      Date.now=()=>Date.parse('2026-10-05T22:00:00Z')
      // Only 1/7-day scoped paths. Never prime with the historical fallback.
      for(const celula of cells) await getTaskSheetView(viewer,taskId,celula,{desde,hasta:DAYS[1]})
      const settled=counter.writtenStats
      Date.now=()=>Date.parse('2026-10-05T22:01:31Z')
      for(const celula of cells) await getTaskSheetView(viewer,taskId,celula,{desde,hasta:DAYS[1]})
      assert.equal(counter.writtenStats,settled,`no repeat writes after 60s: ${desde}`)
      const dates=desde===DAYS[1]?[DAYS[1]]:['2026-09-29','2026-09-30','2026-10-01','2026-10-02','2026-10-03','2026-10-04','2026-10-05']
      await assertCanonical(taskId,members,dates,false)
      console.log(`M6_SNAPSHOT ${desde} cells=${cells.length} cumulative_stat_upserts=${settled} repeated_stat_upserts=0`)
    }
    assert.ok(!counter.sql.some(sql=>/notifications|notification_prefs/.test(sql)))
    assert.ok(!counter.sql.some(sql=>/FROM task_sheet_rows/.test(sql)&&!sql.includes('date IN')))
    const stored=(await getTaskSheetDerived(taskId))!
    assert.equal(parseSheetDerivedPayload(stored.payload)!.maxGapToleranceSeconds,180)
  } finally {
    Date.now=originalNow
    if(previousUrl===undefined) delete process.env.TURSO_DATABASE_URL
    else process.env.TURSO_DATABASE_URL=previousUrl
    db.close()
    ;(globalThis as typeof globalThis & {__trackerDatabase?:Promise<Client>}).__trackerDatabase=Promise.resolve(sharedDb)
  }
})
