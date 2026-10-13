import { beforeEach, afterEach, it, mock } from "node:test"
import assert from "node:assert/strict"
import { resetDb, testDb } from "./helpers/db"
import { insertLog } from "@/lib/db/repos/login-logs"
import { evaluateEmployeeArrival, deliverEmployeeWarning, employeeArrivalExclusion } from "@/lib/services/employee-late-warnings"
import { refreshPeopleForceIfStale } from "@/lib/services/peopleforce"
import { getPeopleForceMeta, setPeopleForceMeta } from "@/lib/db/repos/peopleforce"
import { setHolidayMeta } from "@/lib/db/repos/holidays"

const oldKey = process.env.PEOPLEFORCE_API_KEY
const oldFetch = globalThis.fetch
beforeEach(async () => {
  mock.timers.enable({apis:["Date"],now:new Date("2026-10-15T15:00:00Z")})
  await resetDb()
  const db = await testDb()
  await db.execute("UPDATE employee_warning_meta SET value='2026-10-08T03:00:00.000Z'")
  await db.execute("INSERT INTO people (id,canonical_name,display_name,created_at,google_email) VALUES ('p','p','Persona','2026-01-01','p@example.com')")
  process.env.PEOPLEFORCE_API_KEY = "mock-only"
})
afterEach(() => {mock.timers.reset();globalThis.fetch=oldFetch;if(oldKey===undefined)delete process.env.PEOPLEFORCE_API_KEY;else process.env.PEOPLEFORCE_API_KEY=oldKey})
it("malformed or incomplete PF refresh preserves previous mirror and cannot assert freshness", async () => {
  const db = await testDb()
  await db.execute("INSERT INTO members (id,user_id,name,role,status,joined_at,next_checkin_at,person_id) VALUES ('m','user-gonza','Persona','','active','2026-01-01','2026-01-01','p')")
  await db.execute("INSERT INTO peopleforce_leaves (id,person_id,member_id,leave_type,starts_on,ends_on,official,employee_email,created_at,updated_at) VALUES ('leave','p','m','Licencia','2026-10-13','2026-10-15',1,'p@example.com','2026-10-01','2026-10-01')")
  for(const payload of [null,{}, {error:"bad"}, {data:[]}, {data:[],metadata:{pagination:{}}}, {data:[],metadata:{pagination:{page:1,pages:1,count:0}}}, {data:[],meta:{total_pages:2,current_page:1}}, {data:[],metadata:{pagination:{page:1,pages:2,count:60,items:0}}}, {data:[],metadata:{page:1,pages:1,count:1,items:0}}, {data:[],links:{next:"page2"}}, {data:[{id:1,employee:{email:"p@example.com"},starts_on:"2026-10-13",ends_on:"2026-10-15",approvals:[{}]}],metadata:{pagination:{page:1,pages:1,count:1,items:1}}}]) {
    const result = await refreshPeopleForceIfStale({fetchJson:async()=>payload},true)
    assert.equal(result.fetched,false)
    assert.equal((await db.execute("SELECT COUNT(*) n FROM peopleforce_leaves")).rows[0].n,1)
    assert.equal(await getPeopleForceMeta("last_sync"),undefined)
  }
})
it("shares a forced valid PF request across concurrent warning preflights", async () => {
  const db=await testDb()
  await db.execute("UPDATE users SET celula='Celula 5' WHERE id='user-gonza'")
  const warnings:string[]=[]
  for(const personId of ["p","q"]) {
    if(personId==="q")await db.execute("INSERT INTO people (id,canonical_name,display_name,created_at,google_email) VALUES ('q','q','Otra','2026-01-01','q@example.com')")
    await db.execute({sql:"INSERT INTO members (id,user_id,name,role,status,joined_at,next_checkin_at,person_id) VALUES (?,'user-gonza',?,'','active','2026-01-01','2026-01-01',?)",args:[personId,personId,personId]})
    for(const date of ["2026-10-13","2026-10-14","2026-10-15"]) {
      const log=await insertLog({personId,email:`${personId}@example.com`,loggedInAt:`${date}T12:30:00.000Z`,ip:null,userAgent:null,matched:true,captureArrival:true})
      const id=await evaluateEmployeeArrival(log.id,{exclusion:async()=>null})
      if(id)warnings.push(id)
    }
  }
  await setPeopleForceMeta("last_sync","2026-10-15")
  await setHolidayMeta("last_fetch","2026-10-15")
  let fetches=0,sends=0
  globalThis.fetch=async()=> {fetches++;await new Promise(resolve=>setTimeout(resolve,20));return new Response(JSON.stringify({data:[],metadata:{pagination:{page:1,pages:0,count:0,items:0}}}))}
  await Promise.all(warnings.map(id=>deliverEmployeeWarning(id,async()=>{sends++;return {status:"sent",channel:"D",ts:"1"}})))
  assert.equal(warnings.length,2)
  assert.equal(fetches,1)
  assert.equal(sends,2)
})
it("unknown PF identity fails closed even when daily metadata is fresh", async () => {
  await setPeopleForceMeta("last_sync","2026-10-15")
  await setHolidayMeta("last_fetch","2026-10-15")
  await assert.rejects(employeeArrivalExclusion("p","2026-10-15"),/identity|scope/i)
})
it("overlapping unmatched leave blocks a known identity", async () => {
  const db=await testDb()
  await db.execute("UPDATE users SET celula='Celula 5' WHERE id='user-gonza'")
  await db.execute("INSERT INTO members (id,user_id,name,role,status,joined_at,next_checkin_at,person_id) VALUES ('m','user-gonza','Persona','','active','2026-01-01','2026-01-01','p')")
  await setPeopleForceMeta("last_sync","2026-10-15")
  await setHolidayMeta("last_fetch","2026-10-15")
  await db.execute("INSERT INTO peopleforce_unmatched (id,employee_name,email,leave_type,starts_on,ends_on,created_at) VALUES ('unknown','Otra persona','p@example.com','Licencia','2026-10-15','2026-10-15','2026-10-15')")
  await assert.rejects(employeeArrivalExclusion("p","2026-10-15"),/unmatched/)
})
it("revalidates every counted day before DM and suppresses newly registered leave", async () => {
  let warning: string|null = null
  for(const date of ["2026-10-13","2026-10-14","2026-10-15"]) {
    const log=await insertLog({personId:"p",email:"p@example.com",loggedInAt:`${date}T12:30:00.000Z`,ip:null,userAgent:null,matched:true,captureArrival:true})
    warning=await evaluateEmployeeArrival(log.id,{exclusion:async()=>null})
  }
  assert.ok(warning)
  let sends=0
  const checked:string[]=[]
  await deliverEmployeeWarning(warning,async()=>{sends++;return {status:"sent",channel:"D",ts:"1"}}, {refresh:async()=>true,exclusion:async(_person,date)=>{checked.push(date);return date==="2026-10-13"?"peopleforce-license":null}})
  assert.equal(sends,0)
  assert.ok(checked.includes("2026-10-13"))
  const row=(await (await testDb()).execute("SELECT status,error FROM employee_late_warning_logs")).rows[0]
  assert.equal(row.status,"failed")
  assert.match(String(row.error),/eligibility/)
})
it("failed fresh PF snapshot prevents any DM attempt", async () => {
  let warning:string|null=null
  for(const date of ["2026-10-13","2026-10-14","2026-10-15"]) {
    const log=await insertLog({personId:"p",email:"p@example.com",loggedInAt:`${date}T12:30:00.000Z`,ip:null,userAgent:null,matched:true,captureArrival:true})
    warning=await evaluateEmployeeArrival(log.id,{exclusion:async()=>null})
  }
  assert.ok(warning)
  let sends=0
  await deliverEmployeeWarning(warning,async()=>{sends++;return {status:"sent",channel:"D",ts:"1"}}, {refresh:async()=>false,exclusion:async()=>null})
  assert.equal(sends,0)
})
it("default forced refresh refuses a complete snapshot with unresolved employee matching", async () => {
  let warning:string|null=null
  for(const date of ["2026-10-13","2026-10-14","2026-10-15"]) {
    const log=await insertLog({personId:"p",email:"p@example.com",loggedInAt:`${date}T12:30:00.000Z`,ip:null,userAgent:null,matched:true,captureArrival:true})
    warning=await evaluateEmployeeArrival(log.id,{exclusion:async()=>null})
  }
  assert.ok(warning)
  globalThis.fetch=async()=>new Response(JSON.stringify({data:[{id:"unknown",employee:{email:"unknown@example.com",first_name:"Unknown",last_name:"Person"},starts_on:"2026-10-13",ends_on:"2026-10-15",approvals:[{state:"approved",assigned_to:{id:333401}},{state:"approved",assigned_to:{id:333509}}]}],metadata:{pagination:{page:1,pages:1,count:1,items:1}}}))
  let sends=0
  await deliverEmployeeWarning(warning,async()=>{sends++;return {status:"sent",channel:"D",ts:"1"}})
  assert.equal(sends,0)
  const db=await testDb()
  assert.equal((await db.execute("SELECT COUNT(*) n FROM peopleforce_unmatched")).rows[0].n,1)
  assert.equal((await db.execute("SELECT status FROM employee_late_warning_logs")).rows[0].status,"failed")
})
it("fetches complete bounded v3 pagination and rejects duplicate or inconsistent pages", async () => {
  const item=(id:number)=>({id,employee:{email:`${id}@example.com`},starts_on:"2026-10-13",ends_on:"2026-10-15",approvals:[]})
  const page=(n:number,ids:number[])=>({data:ids.map(item),metadata:{pagination:{page:n,pages:2,count:3,items:ids.length}}})
  const urls:string[]=[]
  const valid=await refreshPeopleForceIfStale({fetchJson:async(url)=>{urls.push(url);return page(url.includes("page=2")?2:1,url.includes("page=2")?[3]:[1,2])}},true)
  assert.equal(valid.fetched,true)
  assert.equal(urls.length,2)
  assert.match(urls[1],/[?&]page=2/)
  for(const last of [page(2,[2]),page(1,[3]),{data:[item(3)],metadata:{pagination:{page:2,pages:3,count:3,items:1}}}]) {
    assert.equal((await refreshPeopleForceIfStale({fetchJson:async(url)=>url.includes("page=2")?last:page(1,[1,2])},true)).fetched,false)
  }
  let calls=0
  assert.equal((await refreshPeopleForceIfStale({fetchJson:async()=>{calls++;return {data:[],metadata:{pagination:{page:1,pages:21,count:1001,items:0}}}}},true)).fetched,false)
  assert.equal(calls,1)
  assert.equal((await refreshPeopleForceIfStale({fetchJson:async()=>({data:[item(7),item(7)],metadata:{pagination:{page:1,pages:1,count:2,items:2}}})},true)).fetched,false)
})
