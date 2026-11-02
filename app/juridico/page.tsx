import { isGonza } from "@/lib/wordle/admin-guard"
import { getWordleDb } from "@/lib/wordle/db"
import { saveDailyWordAction, saveLeagueSettingsAction, resetTodayAction } from "@/lib/wordle/admin-actions"
import { defaultGuessesFor, getDailyWordByDate, getLeagueSettings, getTotals, listUpcomingDailyWords, readDailyEntries } from "@/lib/db/repos/wordle-switch"
import { getPlayDate } from "@/lib/wordle/league"
import { formatPlayerName } from "@/lib/wordle/format"
import { hiddenRankingEmails } from "@/lib/wordle/ranking"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** /juridico — dashboard del wordle. SOLO el super gonza. */
export default async function JuridicoPage({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; error?: string; len?: string; date?: string; a?: string; p?: string; h?: string }>
}) {
  if (!(await isGonza())) {
    return (
      <div className="mx-auto max-w-md py-24 text-center">
        <h1 className="text-lg font-semibold text-foreground">No autorizado</h1>
        <p className="mt-2 text-sm text-muted-foreground">/juridico es solo para gonza.</p>
      </div>
    )
  }

  const params = await searchParams
  const db = await getWordleDb()
  const totals = await getTotals(db)
  const hidden = hiddenRankingEmails()
  const hiddenCount = totals.filter((t) => hidden.has(t.email.trim().toLowerCase())).length
  const settings = await getLeagueSettings(db)
  const playDate = getPlayDate()
  const todayEntry = await getDailyWordByDate(db, playDate)
  const upcoming = await listUpcomingDailyWords(db, playDate, 10)
  // Cobertura de las listas por longitud (aviso del panel).
  const corpusByLength = { 4: readDailyEntries(4).length, 5: readDailyEntries(5).length, 6: readDailyEntries(6).length }

  return (
    <div className="space-y-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">Wordle — Panel</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">Dashboard de la liga. Solo gonza.</p>
      </header>

      {params.ok ? (
        <p className="rounded-full bg-emerald-500/10 px-4 py-1.5 text-sm font-medium text-emerald-500">
          {params.ok === "rules"
            ? "Reglas guardadas."
            : params.ok === "reset"
              ? `Día reseteado: ${params.a ?? 0} resultados, ${params.p ?? 0} partidas en curso y ${params.h ?? 0} pistas borradas.`
              : "Palabra guardada."}
        </p>
      ) : null}
      {params.error ? (
        <p className="rounded-full bg-destructive/10 px-4 py-1.5 text-sm font-medium text-destructive">
          {params.error === "missing_words"
            ? `Faltan las listas de ${params.len ?? ""} letras en data/wordle (no se cambió nada).`
            : params.error === "bad_length"
              ? "Longitud inválida."
              : params.error === "dev_only"
                ? "El reset de jugados solo existe en desarrollo."
                : `No se pudo guardar (${params.error === "bad_date" ? "fecha inválida" : "palabra inválida"}).`}
        </p>
      ) : null}

      {/* Hoy */}
      <section className="space-y-2">
        <h2 className="text-base font-semibold text-foreground">Palabra de hoy ({playDate})</h2>
        <p className="text-sm text-muted-foreground">
          {todayEntry ? (
            <>
              <strong className="text-foreground uppercase">{todayEntry.word}</strong>{" "}
              <span className="tabular-nums">({todayEntry.word.length} letras)</span>
              {todayEntry.hint ? ` · pista: ${todayEntry.hint}` : ""}
            </>
          ) : (
            "Sin palabra cargada."
          )}{" "}
          La jornada juega con la longitud de ESA palabra (tablero e intentos se adaptan solos).
        </p>
      </section>

      {/* Próximas palabras */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-foreground">Próximas palabras</h2>
        {upcoming.length === 0 ? (
          <p className="text-sm text-muted-foreground">Sin palabras cargadas.</p>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-white/10">
            <table className="w-full text-sm">
              <thead className="text-left text-muted-foreground">
                <tr className="border-b border-white/10">
                  <th className="px-4 py-2">Fecha</th>
                  <th className="px-4 py-2">Palabra</th>
                  <th className="px-4 py-2">Letras</th>
                  <th className="px-4 py-2">Pista</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody>
                {upcoming.map((row) => (
                  <tr key={row.playDate} className="border-b border-white/5 last:border-0">
                    <td className="px-4 py-2 tabular-nums text-muted-foreground">{row.playDate}</td>
                    <td className="px-4 py-2 font-semibold uppercase text-foreground">{row.word}</td>
                    <td className="px-4 py-2 tabular-nums text-muted-foreground">{row.word.length}</td>
                    <td className="px-4 py-2 text-muted-foreground">{row.hint || "—"}</td>
                    <td className="px-4 py-2 text-right">
                      <a
                        href={`/juridico?date=${row.playDate}`}
                        className="underline underline-offset-2 hover:text-foreground"
                      >
                        editar
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Ranking global */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-foreground">Ranking global ({totals.length} jugadores)</h2>
        {hiddenCount > 0 ? (
          <p className="text-xs text-muted-foreground">
            {`${hiddenCount} ${hiddenCount === 1 ? "jugador de test oculto" : "jugadores de test ocultos"} del ranking público (env WORDLE_RANKING_HIDDEN_EMAILS).`}
          </p>
        ) : null}
        {totals.length === 0 ? (
          <p className="text-sm text-muted-foreground">Todavía nadie jugó.</p>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-white/10">
            <table className="w-full text-sm">
              <thead className="text-left text-muted-foreground">
                <tr className="border-b border-white/10">
                  <th className="px-4 py-2">#</th>
                  <th className="px-4 py-2">Jugador</th>
                  <th className="px-4 py-2">Puntos</th>
                  <th className="px-4 py-2">Jugados</th>
                  <th className="px-4 py-2">Victorias</th>
                  <th className="px-4 py-2">Racha</th>
                </tr>
              </thead>
              <tbody>
                {totals.map((t, i) => (
                  <tr key={t.email} className="border-b border-white/5 last:border-0">
                    <td className="px-4 py-2 tabular-nums text-muted-foreground">{i + 1}</td>
                    <td className="px-4 py-2 text-foreground">{formatPlayerName(t.email)}</td>
                    <td className="px-4 py-2 tabular-nums font-semibold text-foreground">{t.total}</td>
                    <td className="px-4 py-2 tabular-nums text-muted-foreground">{t.played}</td>
                    <td className="px-4 py-2 tabular-nums text-muted-foreground">{t.wins}</td>
                    <td className="px-4 py-2 tabular-nums text-muted-foreground">{t.streak}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Reglas de la liga */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-foreground">Reglas de la liga</h2>
        <p className="text-sm text-muted-foreground">
          Vigentes: <strong className="text-foreground">{settings.wordLength} letras</strong> ·{" "}
          <strong className="text-foreground">{settings.guesses} intentos</strong>. El scoring es proporcional (1º ={" "}
          {settings.guesses} pts … {settings.guesses}º = 1 pt). El cambio aplica desde la PRÓXIMA palabra (las de hoy no
          se tocan).
        </p>
        <p className="text-xs text-muted-foreground">
          Listas cargadas: 4 letras = {corpusByLength[4]} · 5 letras = {corpusByLength[5]} · 6 letras ={" "}
          {corpusByLength[6]} palabras.
        </p>
        <form action={saveLeagueSettingsAction} className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Letras
            <select
              name="wordLength"
              defaultValue={String(settings.wordLength)}
              className="rounded-lg border border-foreground/15 bg-transparent px-3 py-2 text-sm text-foreground"
            >
              <option value="4">4 letras</option>
              <option value="5">5 letras</option>
              <option value="6">6 letras</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Intentos (vacío = default por letra)
            <input
              name="guesses"
              type="number"
              min={1}
              max={10}
              placeholder={String(defaultGuessesFor(settings.wordLength))}
              className="w-24 rounded-lg border border-foreground/15 bg-transparent px-3 py-2 text-sm text-foreground"
            />
          </label>
          <button type="submit" className="cursor-pointer rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground">
            Aplicar reglas
          </button>
        </form>
      </section>

      {/* Editar palabra del día */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-foreground">Palabra de una fecha</h2>
        <form action={saveDailyWordAction} className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Fecha
            <input name="date" type="date" required defaultValue={params.date ?? ""} className="rounded-lg border border-foreground/15 bg-transparent px-3 py-2 text-sm text-foreground" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Palabra (4, 5 o 6 letras — cualquiera A-Z/Ñ)
            <input name="word" maxLength={6} required placeholder="CASA" className="w-32 rounded-lg border border-foreground/15 bg-transparent px-3 py-2 text-sm uppercase text-foreground" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Pista
            <input name="hint" className="w-64 rounded-lg border border-foreground/15 bg-transparent px-3 py-2 text-sm text-foreground" />
          </label>
          <button type="submit" className="cursor-pointer rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground">
            Guardar
          </button>
        </form>
      </section>
      {/* Zona peligrosa — SOLO DESARROLLO */}
      {process.env.NODE_ENV !== "production" ? (
        <section className="space-y-3">
          <h2 className="text-base font-semibold text-foreground">Zona peligrosa (solo desarrollo)</h2>
          <details className="rounded-2xl border border-destructive/30 p-4">
            <summary className="cursor-pointer text-sm font-medium text-destructive">
              Borrar los jugados de hoy ({playDate})
            </summary>
            <p className="mt-2 text-xs text-muted-foreground">
              Borra los resultados, el progreso en curso y las pistas de HOY: todos vuelven a poder jugar la palabra del
              día. No toca otras fechas, ni la palabra, ni el ranking histórico.
            </p>
            <form action={resetTodayAction} className="mt-3">
              <button type="submit" className="cursor-pointer rounded-lg bg-destructive px-4 py-2 text-sm font-semibold text-white">
                Borrar jugados de hoy
              </button>
            </form>
          </details>
        </section>
      ) : null}
    </div>
  )
}
