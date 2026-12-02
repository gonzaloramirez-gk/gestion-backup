import { getCurrentUserId, getPersonSession } from "@/lib/auth";
import { getPersonById } from "@/lib/db/repos/people-switch";
import { getUserById } from "@/lib/db/repos/users-switch";
import { isStaffRole } from "@/lib/wordle/access";

export type RunnerViewer = {
  playerKey: string;
  playerName: string;
  kind: "person" | "supervisor" | "pm";
};

/**
 * Identidad del jugador para Team Runner. Soporta los dos sistemas de login:
 *  - Cuenta interna (supervisor/PM): juega con su username.
 *  - Persona (Google): juega con su displayName.
 * La cuenta interna tiene precedencia, igual que en Wordle.
 */
export async function getRunnerViewer(): Promise<RunnerViewer | null> {
  const userId = await getCurrentUserId();
  if (userId) {
    const user = await getUserById(userId);
    if (user && isStaffRole(user.role)) {
      const name = (user.username ?? "Supervisor").trim() || "Supervisor";
      return {
        playerKey: `user:${userId}`,
        playerName: name,
        kind: user.role === "pm" ? "pm" : "supervisor",
      };
    }
  }

  const session = await getPersonSession();
  if (!session?.personId) return null;
  const person = await getPersonById(session.personId);
  const name = (person?.displayName ?? "Empleado").trim() || "Empleado";
  return {
    playerKey: `person:${session.personId}`,
    playerName: name,
    kind: "person",
  };
}
