/**
 * Formato del nombre visible de un jugador de KelRun. Puro y client-safe
 * (sin dependencias de Node) para poder usarlo tanto en el server como en el
 * panel de ranking del cliente.
 *
 * `gonzalo.ramirez@grupokelsoft` -> "Gonzalo Ramirez"
 * `gonzalo_ramirez`             -> "Gonzalo Ramirez"
 * `Gonzalo Ramirez`             -> "Gonzalo Ramirez"
 */
export function formatPlayerName(raw: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "Jugador";
  const local = trimmed.includes("@") ? trimmed.slice(0, trimmed.indexOf("@")) : trimmed;
  const words = local.split(/[._\-+\s]+/).filter(Boolean);
  if (words.length === 0) return "Jugador";
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ")
    .slice(0, 40);
}
