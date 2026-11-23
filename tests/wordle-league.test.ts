/**
 * Contrato del núcleo puro del wordle (odd/tasks/port-wordle-tracker.md, T1/T2).
 *
 * Porta los 9 casos de borde del corte 09:00 ART del `tz-check` original, más
 * scoring por intentos, evaluación de tiles (letras repetidas), mezcla de
 * teclado y racha sobre días laborables. Sin I/O ni DB: todo determinista.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  computeStreak,
  evaluateTiles,
  finalStreakDate,
  getPlayDate,
  groupFinalPodium,
  isValidWordFormat,
  laborableIndex,
  mergeKeyStatus,
  msUntilNextWord,
  prevLaborable,
  resolveWordForPlayDate,
  scoreForAttempts,
  wordForDate,
} from "@/lib/wordle/league"

const TZ = "America/Argentina/Buenos_Aires"

describe("corte 09:00 ART (paridad con tz-check)", () => {
  // [instante ISO, fechaEsperada, etiqueta]
  const cases: [string, string, string][] = [
    ["2026-10-06T11:59:59Z", "2026-10-05", "08:59 AR sigue ayer"],
    ["2026-10-06T12:00:00Z", "2026-10-06", "09:00 AR renueva exacto"],
    ["2026-10-06T12:00:01Z", "2026-10-06", "09:00:01 AR ya es hoy"],
    ["2026-10-07T03:00:00Z", "2026-10-06", "medianoche AR (hora 24) sigue ayer"],
    ["2026-10-10T11:59:59Z", "2026-10-09", "sáb 08:59 AR sigue viernes"],
    ["2026-10-10T12:00:00Z", "2026-10-10", "sáb 09:00 AR es sábado"],
    ["2026-10-12T11:59:59Z", "2026-10-11", "lun 08:59 AR sigue domingo"],
    ["2026-10-12T12:00:00Z", "2026-10-12", "lun 09:00 AR renueva"],
    ["2026-10-06T02:30:00Z", "2026-10-05", "23:30 AR anterior sigue ayer"],
  ]

  for (const [iso, expected, label] of cases) {
    it(`${label}: ${iso} -> ${expected}`, () => {
      assert.equal(getPlayDate(new Date(iso), TZ), expected)
    })
  }
})

describe("laborableIndex", () => {
  it("el start date es índice 0", () => {
    assert.equal(laborableIndex("2026-10-05"), 0) // lunes
  })
  it("salta el finde: viernes->lunes suma 1", () => {
    assert.equal(laborableIndex("2026-10-09"), 4) // lun..vie = 0..4
    assert.equal(laborableIndex("2026-10-12"), 5) // lunes siguiente
  })
  it("anterior al start da -1", () => {
    assert.equal(laborableIndex("2026-10-02"), -1)
  })
  it("fecha inválida da -1", () => {
    assert.equal(laborableIndex("no-es-fecha"), -1)
  })
})

describe("prevLaborable", () => {
  it("desde lunes vuelve al viernes", () => {
    assert.equal(prevLaborable("2026-10-12"), "2026-10-09")
  })
  it("desde sábado vuelve al viernes", () => {
    assert.equal(prevLaborable("2026-10-10"), "2026-10-09")
  })
  it("salta los feriados 9 y 10 de noviembre", () => {
    assert.equal(prevLaborable("2026-11-09"), "2026-11-06")
    assert.equal(prevLaborable("2026-11-10"), "2026-11-06")
    assert.equal(prevLaborable("2026-11-11"), "2026-11-06")
  })
})

describe("scoring por intentos", () => {
  it("ganar en el 1º = 6, 2º = 5, …, 6º = 1", () => {
    assert.equal(scoreForAttempts(1, true), 6)
    assert.equal(scoreForAttempts(2, true), 5)
    assert.equal(scoreForAttempts(3, true), 4)
    assert.equal(scoreForAttempts(4, true), 3)
    assert.equal(scoreForAttempts(5, true), 2)
    assert.equal(scoreForAttempts(6, true), 1)
  })
  it("no sacarla = 0", () => {
    assert.equal(scoreForAttempts(6, false), 0)
  })
  it("con pista usada, ganar vale 1", () => {
    assert.equal(scoreForAttempts(1, true, true), 1)
    assert.equal(scoreForAttempts(3, true, true), 1)
  })
  it("intentos fuera de rango (sin pista) = 0", () => {
    assert.equal(scoreForAttempts(0, true), 0)
    assert.equal(scoreForAttempts(7, true), 0)
  })
})

describe("wordForDate", () => {
  const words = [
    { word: "SHEIN", hint: "" },
    { word: "LIBRO", hint: "" },
    { word: "MATCH", hint: "" },
  ]
  it("finde en pausa", () => {
    assert.equal(wordForDate("2026-10-10", words).status, "paused_weekend") // sábado
  })
  it("feriado 9 y 10 de noviembre en pausa", () => {
    assert.equal(wordForDate("2026-11-09", words).status, "paused_holiday")
    assert.equal(wordForDate("2026-11-10", words).status, "paused_holiday")
  })
  it("antes del start: not_started", () => {
    assert.equal(wordForDate("2026-10-02", words).status, "not_started")
  })
  it("índice mapea al día correcto", () => {
    assert.equal(wordForDate("2026-10-05", words).word, "SHEIN") // laborable 0
    assert.equal(wordForDate("2026-10-06", words).word, "LIBRO") // laborable 1
    assert.equal(wordForDate("2026-10-07", words).word, "MATCH") // laborable 2
  })
  it("agotadas las palabras: finished", () => {
    assert.equal(wordForDate("2026-10-08", words).status, "finished") // laborable 3
  })
})

describe("formato de palabra", () => {
  it("acepta 5 letras A-Z/Ñ", () => {
    assert.ok(isValidWordFormat("SHEIN"))
    assert.ok(isValidWordFormat("MUÑEC"))
  })
  it("rechaza largo incorrecto o minúsculas", () => {
    assert.ok(!isValidWordFormat("AB"))
    assert.ok(!isValidWordFormat("ABCDEF"))
    assert.ok(!isValidWordFormat("shein"))
  })
})

describe("evaluateTiles (dos pasadas, letras repetidas)", () => {
  it("todas correct", () => {
    assert.deepEqual(evaluateTiles("SHEIN", "SHEIN"), ["correct", "correct", "correct", "correct", "correct"])
  })
  it("repetida: sólo marca tantas como existan (LLAVE vs PILAR tiene 1 L)", () => {
    // guess L L A V E ; solución P I L A R. Hay una sola L -> la 2ª L es absent.
    assert.deepEqual(evaluateTiles("LLAVE", "PILAR"), ["present", "absent", "present", "absent", "absent"])
  })
  it("exacta consume la letra y no se reusa como present", () => {
    // solución GATOS tiene una sola T; el guess TOTAL la acierta exacta en idx2,
    // por lo que la otra T (idx0) queda absent.
    assert.deepEqual(evaluateTiles("TOTAL", "GATOS"), ["absent", "present", "correct", "present", "absent"])
  })
  it("present vs absent", () => {
    const tiles = evaluateTiles("NIETA", "TINES") // T I N E S vs N I E T A
    assert.equal(tiles.length, 5)
    // N(I? en solución pos1 es I) -> ...
    // Verificamos propiedades: ninguna correct aquí salvo correspondencias exactas
    assert.equal(tiles.filter((t) => t === "correct").length, tiles.filter((_, i) => "NIETA"[i] === "TINES"[i]).length)
  })
})

describe("mergeKeyStatus (nunca degrada)", () => {
  it("correct pisa present y absent", () => {
    const merged = mergeKeyStatus({ A: "absent" }, "AAAAA", ["correct", "correct", "correct", "correct", "correct"])
    assert.equal(merged.A, "correct")
  })
  it("no degrada correct a present", () => {
    const merged = mergeKeyStatus({ A: "correct" }, "BBBBB", ["absent", "absent", "absent", "absent", "absent"])
    assert.equal(merged.A, "correct")
  })
})

describe("racha sobre laborables", () => {
  it("ganó hoy => racha 1", () => {
    const wins = new Set<string>(["2026-10-05"])
    assert.equal(computeStreak(wins, "2026-10-05"), 1)
  })
  it("laborables seguidos (el finde no corta)", () => {
    // ganó vie 09, lun 12 -> desde lun 12 la racha cuenta 2 (salta el finde)
    const wins = new Set<string>(["2026-10-09", "2026-10-12"])
    assert.equal(computeStreak(wins, "2026-10-12"), 2)
  })
  it("faltar un laborable corta la racha", () => {
    // ganó mie 07 y lun 12 pero falto jue 08, vie 09 -> desde lun la racha es 1
    const wins = new Set<string>(["2026-10-07", "2026-10-12"])
    assert.equal(computeStreak(wins, "2026-10-12"), 1)
  })
  it("sin victorias => 0", () => {
    assert.equal(computeStreak(new Set<string>(), "2026-10-12"), 0)
  })
  it("los feriados 9 y 10 de noviembre no cortan la racha", () => {
    const wins = new Set<string>(["2026-11-06"])
    assert.equal(computeStreak(wins, "2026-11-09"), 1)
    assert.equal(computeStreak(wins, "2026-11-10"), 1)
  })
})

describe("palabra del día cargada por el admin (fuente: daily_words)", () => {
  it("vale aunque no esté en el diccionario", () => {
    assert.deepEqual(resolveWordForPlayDate("2026-10-06", { word: "SHEIN", hint: "" }, 5), {
      word: "SHEIN",
      status: "ok",
      index: -1,
    })
  })
  it("normaliza minúsculas y espacios guardados en la DB", () => {
    const r = resolveWordForPlayDate("2026-10-06", { word: " shein ", hint: "" }, 5)
    assert.equal(r.status, "ok")
    assert.equal(r.word, "SHEIN")
  })
  it("feriado 9 y 10 de noviembre: paused_holiday aunque haya palabra", () => {
    assert.deepEqual(resolveWordForPlayDate("2026-11-09", { word: "SHEIN", hint: "" }, 5), {
      word: null,
      status: "paused_holiday",
      index: -1,
    })
    assert.equal(
      resolveWordForPlayDate("2026-11-10", { word: "SHEIN", hint: "" }, 5).status,
      "paused_holiday",
    )
  })
})

describe("countdown a la próxima palabra (solo lunes a viernes)", () => {
  const H = 3600 * 1000
  const cases: [string, number, string][] = [
    // jueves 17:00 ART -> viernes 09:00 ART
    ["2026-10-22T20:00:00Z", 16 * H, "jueves -> viernes"],
    // viernes 10:00 ART -> lunes 09:00 ART (el finde no se juega)
    ["2026-10-23T13:00:00Z", 71 * H, "viernes -> lunes"],
    // viernes 6/11 10:00 ART -> miércoles 11/11 09:00 ART (finde + feriados 9 y 10)
    ["2026-11-06T13:00:00Z", 119 * H, "viernes -> miércoles por feriados"],
    // viernes 08:00 ART (antes del corte) -> viernes 09:00 ART
    ["2026-10-23T11:00:00Z", 1 * H, "viernes antes de las 09"],
    // sábado -> lunes 09:00 ART
    ["2026-10-24T15:00:00Z", 45 * H, "sábado -> lunes"],
    // domingo 09:00 ART -> lunes 09:00 ART
    ["2026-10-25T12:00:00Z", 24 * H, "domingo -> lunes"],
    // lunes 09:00 ART exacto -> martes 09:00 ART
    ["2026-10-26T12:00:00Z", 24 * H, "lunes 09:00 -> martes"],
    // lunes 09:30 ART -> martes 09:00 ART
    ["2026-10-26T12:30:00Z", 23.5 * H, "lunes 09:30 -> martes"],
  ]
  for (const [iso, expected, label] of cases) {
    it(label, () => {
      assert.equal(msUntilNextWord(Date.parse(iso)), expected)
    })
  }
})

describe("cierre de la liga (2026-11-24)", () => {
  it("el lunes 23 es feriado (Soberanía trasladada)", () => {
    assert.deepEqual(resolveWordForPlayDate("2026-11-23", null), {
      word: null,
      status: "paused_holiday",
      index: -1,
    })
  })

  it("el viernes 20 sigue jugable", () => {
    assert.deepEqual(resolveWordForPlayDate("2026-11-20", { word: "PERRO", hint: "" }), {
      word: "PERRO",
      status: "ok",
      index: -1,
    })
  })

  it("el martes 24 está terminada aunque haya palabra cargada", () => {
    assert.deepEqual(resolveWordForPlayDate("2026-11-24", { word: "PERRO", hint: "" }), {
      word: null,
      status: "finished",
      index: -1,
    })
    assert.equal(wordForDate("2026-11-24", [{ word: "PERRO", hint: "" }]).status, "finished")
  })

  it("la racha final se congela en el último día jugado (20/11)", () => {
    assert.equal(finalStreakDate(), "2026-11-20")
    const won = new Set(["2026-11-18", "2026-11-19", "2026-11-20"])
    assert.equal(computeStreak(won, finalStreakDate()), 3)
    // Desde el martes 24 (sin jugar) daría 0: por eso el podio usa el 20.
    assert.equal(computeStreak(won, "2026-11-24"), 0)
  })
})

describe("podio final con empates", () => {
  const row = (email: string, total: number) => ({ email, total })

  it("dos con el mismo puntaje comparten puesto y el siguiente es 2º", () => {
    const groups = groupFinalPodium([row("a", 20), row("b", 20), row("c", 18), row("d", 15)])
    assert.deepEqual(
      groups.map((g) => ({ rank: g.rank, players: g.players.map((p) => p.email) })),
      [
        { rank: 1, players: ["a", "b"] },
        { rank: 2, players: ["c"] },
        { rank: 3, players: ["d"] },
      ],
    )
  })

  it("tres empatados arriba van en el mismo grupo", () => {
    const groups = groupFinalPodium([row("a", 10), row("b", 10), row("c", 10), row("d", 9)])
    assert.equal(groups.length, 2)
    assert.equal(groups[0].players.length, 3)
    assert.equal(groups[1].rank, 2)
  })

  it("sin empates conserva el orden y los puestos", () => {
    const groups = groupFinalPodium([row("a", 30), row("b", 20), row("c", 10)])
    assert.deepEqual(groups.map((g) => g.rank), [1, 2, 3])
    assert.deepEqual(groups.map((g) => g.players[0].email), ["a", "b", "c"])
  })
})
