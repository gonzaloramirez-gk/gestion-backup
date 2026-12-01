import { RunnerApp } from "@/components/feature/team-runner/runner-app";
import { todayISO } from "@/lib/domain/date";

export const metadata = {
  title: "Team Runner",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Props = {
  searchParams: Promise<{ player?: string }>;
};

/**
 * TEMPORAL para desarrollo local: sin auth. La BD local (Postgres 127.0.0.1:5434)
 * no está levantada, así que no se puede cargar un supervisor de prueba.
 * `?player=gonzalo` permite simular jugadores distintos y probar los 2 intentos
 * por día. Volver a poner requirePm/getCurrentUser antes de cualquier merge.
 */
export default async function RunnerPage({ searchParams }: Props) {
  const params = await searchParams;
  const player = (params.player ?? "local").trim().slice(0, 60);
  return <RunnerApp playerKey={`dev:${player}`} playDate={todayISO()} />;
}
