import { redirect } from "next/navigation";

import { RunnerApp } from "@/components/feature/team-runner/runner-app";
import { getCurrentUserId } from "@/lib/auth";
import { getUserById } from "@/lib/db/repos/users-switch";
import { isStaffRole } from "@/lib/wordle/access";
import { runnerPlayDate, nextRunnerResetISO } from "@/lib/domain/date";
import { getRunnerRanking } from "@/lib/team-runner/ranking";

export const metadata = {
  title: "KelRun",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Juego para supervisores y PM (sesión interna). */
export default async function KelrunPage() {
  const userId = await getCurrentUserId();
  if (!userId) redirect("/login");

  const user = await getUserById(userId);
  if (!user || !isStaffRole(user.role)) redirect("/");

  const playerName = (user.username ?? "Supervisor").trim() || "Supervisor";
  const playerKey = `user:${userId}`;
  const playDate = runnerPlayDate();
  const resetAt = nextRunnerResetISO();
  const ranking = await getRunnerRanking(playerKey);

  return (
    <RunnerApp
      playerKey={playerKey}
      playerName={playerName}
      playDate={playDate}
      resetAt={resetAt}
      backHref="/"
      initialRanking={ranking}
      offsetMain={false}
    />
  );
}
