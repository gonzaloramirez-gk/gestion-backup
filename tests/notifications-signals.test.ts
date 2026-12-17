/**
 * Login/location signal detectors — spec auto-notifications (Fase 1).
 *
 * Cubre: late-login (umbral 12:25 UTC), unmatched (matched=0), ip-change
 * contra las 4 previas del mismo person (excluyendo el log actual), primer
 * login sin historial → no, flag apagado → cero escrituras, y
 * detectLocationChange (location null → no; nueva vs 4 previas non-null →
 * notifica).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  detectIpIntel,
  detectLocationChange,
  detectLoginSignals,
  isLateLogin,
  type LoginSignalsInput,
} from "@/lib/services/notifications"
import type { IpIntel } from "@/lib/domain/ip-intel"
import { insertLog } from "@/lib/db/repos/login-logs"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function countNotifications(): Promise<number> {
  const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })
  return Number((rows.rows[0] as unknown as { n: number }).n)
}

async function allNotifications(): Promise<Array<{ type: string; recipient_user_id: string | null; recipient_role: string | null; unique_key: string; read_at: string | null }>> {
  const rows = await db.execute({
    sql: "SELECT type, recipient_user_id, recipient_role, unique_key, read_at FROM notifications ORDER BY created_at ASC",
  })
  return rows.rows as unknown as Array<{ type: string; recipient_user_id: string | null; recipient_role: string | null; unique_key: string; read_at: string | null }>
}

/** Restaura NOTIFICATIONS_ENABLED después de cada manipulación. */
async function withFlag(value: string | null, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.NOTIFICATIONS_ENABLED
  if (value === null) delete process.env.NOTIFICATIONS_ENABLED
  else process.env.NOTIFICATIONS_ENABLED = value
  try {
    await fn()
  } finally {
    if (prev === undefined) delete process.env.NOTIFICATIONS_ENABLED
    else process.env.NOTIFICATIONS_ENABLED = prev
  }
}

function loginSignals(overrides: Partial<LoginSignalsInput> = {}): LoginSignalsInput {
  return {
    logId: "log-current",
    personId: "juan.perez",
    email: "juan.perez@grupokelsoft.com",
    matched: true,
    matchMethod: "email",
    loginAt: "2026-08-12T11:00:00.000Z",
    ip: "8.8.8.8",
    ...overrides,
  }
}

async function seedPersonAndLogs(ips: string[], locations: Array<string | null>): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: ["juan.perez", "juan.perez", "Juan Perez", new Date().toISOString()],
  })
  for (let i = 0; i < ips.length; i++) {
    const log = await insertLog({
      personId: "juan.perez",
      email: "juan.perez@grupokelsoft.com",
      loggedInAt: `2026-08-${String(10 - i).padStart(2, "0")}T10:00:00.000Z`,
      ip: ips[i],
      userAgent: "test",
      matched: true,
    })
    // Location enrichment es una segunda pasada (updateLocation).
    if (locations[i] != null) {
      await db.execute({ sql: "UPDATE login_logs SET location = ? WHERE id = ?", args: [locations[i], log.id] })
    }
  }
}

describe("detectLoginSignals — late-login / unmatched / ip-change", () => {
  it("isLateLogin: 12:31 UTC → true; 11:00 UTC → false; 12:30 UTC → false; post-mediodía ART → false", () => {
    assert.equal(isLateLogin("2026-08-12T12:31:00.000Z"), true)
    assert.equal(isLateLogin("2026-08-12T11:00:00.000Z"), false)
    assert.equal(isLateLogin("2026-08-12T12:30:00.000Z"), false)
    // Corte: 12:00 ART = 15:00 UTC. Dentro de la ventana (11:00 ART) → sí.
    assert.equal(isLateLogin("2026-08-12T14:00:00.000Z"), true)
    // A partir del mediodía ART no notifica, sin importar cuán tarde.
    assert.equal(isLateLogin("2026-08-12T15:00:00.000Z"), false)
    assert.equal(isLateLogin("2026-08-12T16:00:00.000Z"), false)
  })

  it("login después del umbral (12:31 UTC) → notif late-login a supers y PM", async () => {
    await seedPersonAndLogs(["1.1.1.1"], [null])
    await detectLoginSignals(loginSignals({ loginAt: "2026-08-12T12:31:00.000Z", ip: "1.1.1.1" }))

    const all = await allNotifications()
    assert.equal(all.length, 2)
    assert.ok(all.every((n) => n.type === "late-login"))
    assert.deepEqual(all.map((n) => n.recipient_role).sort(), ["pm", "supervisor"])
  })

  it("late-login se scopea por célula: solo el sup de la célula de la persona + PM", async () => {
    // Sup de M6 (dueño de juan.perez) y sup de M9 (no debe recibir).
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
      args: ["user-m6", "m6", "hash", "M6", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
      args: ["user-m9", "m9", "hash", "M9", new Date().toISOString()],
    })
    await seedPersonAndLogs(["1.1.1.1"], [null])
    // Miembro ligado a la persona juan.perez, en la célula del owner (user-m6 → M6).
    await db.execute({
      sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?)",
      args: ["member-1", "user-m6", "juan.perez", "Juan Perez", "2026-01-01", "2026-01-01"],
    })
    await detectLoginSignals(loginSignals({ loginAt: "2026-08-12T12:31:00.000Z", ip: "1.1.1.1" }))

    const all = await allNotifications()
    assert.equal(all.length, 2)
    assert.ok(all.every((n) => n.type === "late-login"))
    const userRecipients = all.map((n) => n.recipient_user_id).filter((x): x is string => x !== null).sort()
    assert.deepEqual(userRecipients, ["user-m6"])
    assert.ok(all.some((n) => n.recipient_role === "pm"))
  })

  it("login antes del umbral (11:00 UTC) → cero notifs", async () => {
    await seedPersonAndLogs(["1.1.1.1"], [null])
    await detectLoginSignals(loginSignals({ loginAt: "2026-08-12T11:00:00.000Z", ip: "1.1.1.1" }))
    assert.equal(await countNotifications(), 0)
  })

  it("matched=false → notif unmatched con email, a supers y PM", async () => {
    await detectLoginSignals(loginSignals({ personId: null, matched: false, matchMethod: "none", email: "ghost@grupokelsoft.com", loginAt: "2026-08-12T11:00:00.000Z" }))

    const all = await allNotifications()
    assert.equal(all.length, 2)
    assert.ok(all.every((n) => n.type === "unmatched"))
  })

  it("ip nueva vs 4 previas → notif ip-change", async () => {
    await seedPersonAndLogs(["1.1.1.1", "1.1.1.1", "1.1.1.1", "1.1.1.1"], [null, null, null, null])
    await detectLoginSignals(loginSignals({ ip: "2.2.2.2" }))

    const changes = (await allNotifications()).filter((n) => n.type === "ip-change")
    assert.equal(changes.length, 2) // sup + pm
  })

  it("IP repetida entre las 4 previas → NO hay ip-change", async () => {
    await seedPersonAndLogs(["1.1.1.1", "1.1.1.1", "1.1.1.1", "1.1.1.1"], [null, null, null, null])
    await detectLoginSignals(loginSignals({ ip: "1.1.1.1" }))
    assert.equal((await allNotifications()).filter((n) => n.type === "ip-change").length, 0)
  })

  it("primer login sin historial → NO hay ip-change (no hay contra qué comparar)", async () => {
    await seedPersonAndLogs([], [])
    await detectLoginSignals(loginSignals({ ip: "2.2.2.2", loginAt: "2026-08-12T11:00:00.000Z" }))
    assert.equal((await allNotifications()).filter((n) => n.type === "ip-change").length, 0)
  })

  it("flag apagado → detectLoginSignals no escribe nada", async () => {
    await seedPersonAndLogs(["1.1.1.1"], [null])
    await withFlag("false", async () => {
      await detectLoginSignals(loginSignals({ loginAt: "2026-08-12T12:31:00.000Z", ip: "2.2.2.2" }))
    })
    assert.equal(await countNotifications(), 0)
  })

  it("re-ingreso el MISMO día → NO notifica late-login (ya entró en horario)", async () => {
    // seedPersonAndLogs ya crea la persona juan.perez (y logs en días pasados).
    await seedPersonAndLogs([], [])
    const prevLog = await insertLog({
      personId: "juan.perez",
      email: "juan.perez@grupokelsoft.com",
      loggedInAt: "2026-08-12T12:15:00.000Z", // 09:15 ART, mismo día ART (>= 12:00 UTC del 12/08)
      ip: "1.1.1.1",
      userAgent: "test",
      matched: true,
    })
    // Re-ingreso a las 09:31 ART (12:31 UTC): cae como tardío, pero ya hay
    // un login previo en la jornada → NO debe notificar.
    await detectLoginSignals(loginSignals({ loginAt: "2026-08-12T12:31:00.000Z", ip: "1.1.1.1", logId: prevLog.id + "-re" }))

    const all = await allNotifications()
    assert.equal(all.filter((n) => n.type === "late-login").length, 0)
  })

  it("primer ingreso tardío del día → SÍ notifica late-login", async () => {
    // seedPersonAndLogs crea la persona y logs en DÍAS PASADOS (10-08, 09-08...),
    // así que hoy (12/08) no hay login previo → el primer ingreso tardío notifica.
    await seedPersonAndLogs([], [])
    await detectLoginSignals(loginSignals({ loginAt: "2026-08-12T12:31:00.000Z", ip: "1.1.1.1" }))
    assert.equal((await allNotifications()).filter((n) => n.type === "late-login").length, 2)
  })
})

describe("detectLocationChange — segunda pasada del geolocate", () => {
  it("location null → no hay señal", async () => {
    await seedPersonAndLogs(["1.1.1.1"], [null])
    await detectLocationChange({ logId: "log-current", personId: "juan.perez", location: "Buenos Aires, Buenos Aires" })
    assert.equal(await countNotifications(), 0)
  })

  it("location nueva vs 4 previas no-null → notif location-change", async () => {
    await seedPersonAndLogs(
      ["1.1.1.1", "1.1.1.1", "1.1.1.1", "1.1.1.1"],
      ["Buenos Aires, Buenos Aires", "Buenos Aires, Buenos Aires", "Buenos Aires, Buenos Aires", "Buenos Aires, Buenos Aires"],
    )
    await detectLocationChange({ logId: "log-current", personId: "juan.perez", location: "Córdoba, Córdoba" })

    const all = await allNotifications()
    assert.equal(all.filter((n) => n.type === "location-change").length, 2)
  })

  it("location repetida entre las previas → NO hay señal", async () => {
    await seedPersonAndLogs(
      ["1.1.1.1", "1.1.1.1"],
      ["Buenos Aires, Buenos Aires", "Buenos Aires, Buenos Aires"],
    )
    await detectLocationChange({ logId: "log-current", personId: "juan.perez", location: "Buenos Aires, Buenos Aires" })
    assert.equal((await allNotifications()).filter((n) => n.type === "location-change").length, 0)
  })
})

describe("detectIpIntel — señal VPN/proxy (migración 108)", () => {
  function intel(risk: IpIntel["risk"]): IpIntel {
    return {
      ipinfo: { country: "AR", asn: "AS7303", org: "Telecom Argentina", location: "Rosario, Santa Fe" },
      ipwhois: null,
      iplogs: {
        isVpn: risk === "vpn",
        isProxy: false,
        verdict: risk === "vpn" ? "vpn_detected" : "clean",
        score: 0.9,
        confidence: 0.8,
        signals: risk === "vpn" ? ["known_vpn_exact"] : [],
        requestId: "req_1",
      },
      risk,
    }
  }

  function signal(logId: string, risk: IpIntel["risk"]) {
    return { logId, personId: "juan.perez", email: "juan.perez@grupokelsoft.com", intel: intel(risk) }
  }

  it("vpn y suspicious notifican; none no genera fila", async () => {
    await seedPersonAndLogs(["8.8.8.8"], [null])
    await detectIpIntel(signal("log-vpn", "vpn"))
    await detectIpIntel(signal("log-sus", "suspicious"))
    await detectIpIntel(signal("log-none", "none"))

    const rows = (await allNotifications()).filter((n) => n.type === "vpn-proxy")
    // Una fila por audiencia (supervisor + PM, igual que late-login): lo que
    // importa es QUÉ señales se materializaron, no cuántas audiencias tenga hoy.
    const signalled = [...new Set(rows.map((n) => n.unique_key.split(":")[1]))].sort()
    assert.deepEqual(signalled, ["log-sus", "log-vpn"])
  })

  it("idempotente: la misma señal no re-notifica", async () => {
    await seedPersonAndLogs(["8.8.8.8"], [null])
    await detectIpIntel(signal("log-vpn", "vpn"))
    const first = (await allNotifications()).filter((n) => n.type === "vpn-proxy").length
    assert.ok(first > 0)

    await detectIpIntel(signal("log-vpn", "vpn"))
    const second = (await allNotifications()).filter((n) => n.type === "vpn-proxy").length
    assert.equal(second, first)
  })

  it("flag apagado → cero escrituras", async () => {
    await seedPersonAndLogs(["8.8.8.8"], [null])
    await withFlag("false", async () => {
      await detectIpIntel(signal("log-vpn", "vpn"))
    })
    assert.equal(await countNotifications(), 0)
  })
})
