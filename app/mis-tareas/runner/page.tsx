import { RunnerApp } from "@/components/feature/team-runner/runner-app";
import { requirePerson } from "@/lib/auth-guard";
import { todayISO } from "@/lib/domain/date";

export const metadata = {
  title: "Team Runner",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Juego para empleados, dentro del shell de /mis-tareas. */
export default async function MisTareasRunnerPage() {
  const personId = await requirePerson();
  return <RunnerApp playerKey={`person:${personId}`} playDate={todayISO()} />;
}
