import { redirect } from "next/navigation";

import { RunnerApp } from "@/components/feature/team-runner/runner-app";
import { getCurrentUser } from "@/lib/auth-guard";
import { todayISO } from "@/lib/domain/date";

export const metadata = {
  title: "Team Runner",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Juego para supervisores y PM. Los empleados lo tienen en /mis-tareas/runner. */
export default async function RunnerPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (user.role !== "supervisor" && user.role !== "pm") redirect("/");

  return <RunnerApp playerKey={`user:${user.id}`} playDate={todayISO()} />;
}
