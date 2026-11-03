/**
 * Wordle smoke — the game's data layer through the REAL entry point
 * (`getWordleDb`), which is the one the routes and the admin actions use.
 *
 * WHY: the wordle Postgres path had no verification at all. The suite exercises
 * `lib/wordle/store` (libsql) only, so nothing would catch a facade that returns
 * null, a missing table or a write that does not round-trip on Supabase. This
 * script plays a full synthetic day (word -> play -> result -> hint -> ranking ->
 * reset) and cleans every probe row it created.
 *
 * All writes are isolated to a far-future probe date `2099-01-02` and the probe
 * email `smk-wordle@probe.local`; the cleanup deletes both. NOTE: `getWordleDb()`
 * runs the same per-process bootstrap as production, which prunes in-progress
 * `plays` of other dates — that is the app's real behavior (results live in
 * `attempts`), not something this script invents.
 *
 * USAGE: DB_DRIVER=supabase SUPABASE_DB_URL=... npx tsx scripts/verify-wordle.ts
 * Exit codes: 0 = PASS, 1 = FAIL, 2 = BLOCKED.
 */
import { mutate } from "../lib/db/query-switch";
import { getWordleDb } from "../lib/wordle/db";
import {
  claimHint,
  deleteDayPlays,
  getAttempt,
  getDailyWordByDate,
  getLeagueSettings,
  getPlay,
  getTotals,
  hasHint,
  isDatedWord,
  listDailyLeaderboard,
  recordAttempt,
  savePlay,
  upsertDailyWord,
} from "../lib/db/repos/wordle-switch";

const PROBE_DATE = "2099-01-02";
const PROBE_EMAIL = "smk-wordle@probe.local";
const PROBE_WORD = "PRUEBA";

let failed = 0;

function report(check: string, ok: boolean, detail = ""): void {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} — ${check}${detail ? `: ${detail}` : ""}`);
}

async function main(): Promise<void> {
  const driver = process.env.DB_DRIVER ?? "libsql";
  console.log(`WORDLE SMOKE — driver ${driver}`);

  // 1. Real entry point: schema/seed bootstrap + client (null on Postgres).
  const client = await getWordleDb();
  report("getWordleDb resolves", driver === "supabase" ? client === null : client !== null);

  // 2. Settings.
  const settings = await getLeagueSettings(client);
  report(
    "getLeagueSettings sane",
    Number.isInteger(settings.wordLength) && settings.wordLength >= 4 && settings.wordLength <= 6 && settings.guesses >= 1,
    JSON.stringify(settings),
  );

  // 3. Calendar write + read.
  const upserted = await upsertDailyWord(client, PROBE_DATE, PROBE_WORD, "pista de prueba");
  report("upsertDailyWord", upserted.ok, JSON.stringify(upserted));
  const daily = await getDailyWordByDate(client, PROBE_DATE);
  report("getDailyWordByDate round-trips", daily?.word === PROBE_WORD, JSON.stringify(daily));
  report("isDatedWord finds it", await isDatedWord(client, PROBE_WORD.toLowerCase()));

  // 4. In-progress play.
  await savePlay(client, PROBE_EMAIL, PROBE_DATE, [PROBE_WORD], {});
  const play = await getPlay(client, PROBE_EMAIL, PROBE_DATE);
  report("getPlay round-trips", play.length === 1 && play[0] === PROBE_WORD, JSON.stringify(play));

  // 5. Final result (with the solution joined from daily_words).
  await recordAttempt(client, PROBE_EMAIL, PROBE_DATE, 1, true, 100, false, [PROBE_WORD]);
  const attempt = await getAttempt(client, PROBE_EMAIL, PROBE_DATE);
  report(
    "getAttempt round-trips with solution",
    attempt !== null && attempt.won === 1 && attempt.attempts_used === 1 && attempt.solution === PROBE_WORD,
    JSON.stringify(attempt),
  );

  // 6. Hint.
  await claimHint(client, PROBE_EMAIL, PROBE_DATE);
  report("hasHint after claim", await hasHint(client, PROBE_EMAIL, PROBE_DATE));

  // 7. Ranking.
  const totals = await getTotals(client);
  report(
    "getTotals includes the probe",
    totals.some((row) => row.email === PROBE_EMAIL && row.total >= 100),
  );
  const leaderboard = await listDailyLeaderboard(client, PROBE_DATE);
  report(
    "listDailyLeaderboard includes the probe",
    leaderboard.some((row) => row.email === PROBE_EMAIL),
  );

  // 8. Reset of the day (the /juridico production operation).
  const deleted = await deleteDayPlays(client, PROBE_DATE);
  report(
    "deleteDayPlays removes attempts/plays/hints",
    deleted.attempts >= 1 && deleted.plays >= 1 && deleted.hints >= 1 && (await getAttempt(client, PROBE_EMAIL, PROBE_DATE)) === null,
    JSON.stringify(deleted),
  );

  // 9. Cleanup: the probe word stays unless we delete it (there is no domain
  // function for that; the raw switch is the same one the app uses).
  await mutate("DELETE FROM daily_words WHERE play_date = ?", [PROBE_DATE]);
  report("probe word cleaned", (await getDailyWordByDate(client, PROBE_DATE)) === null);

  console.log(`WORDLE SMOKE RESULT: ${failed === 0 ? "PASS" : `FAIL — ${failed} check(s)`}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("BLOCKED —", error instanceof Error ? error.message : error);
  process.exit(2);
});
