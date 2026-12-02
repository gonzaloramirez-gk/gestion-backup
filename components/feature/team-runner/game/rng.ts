/**
 * RNG determinista para Team Runner.
 *
 * El recorrido de un día se genera con la misma semilla para todos los
 * jugadores (por ejemplo el playDate "2026-12-02"), así el ranking compara
 * partidas sobre el mismo recorrido. También hace los runs reproducibles y
 * testeables.
 */
export type Rng = () => number;

export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedFromString(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash << 5) - hash + input.charCodeAt(i);
    hash |= 0;
  }
  return hash >>> 0;
}

export function dailySeed(date: string, extra = ""): number {
  return seedFromString(`${date}|team-runner|${extra}`);
}

export function randomInt(rng: Rng, min: number, max: number): number {
  if (max <= min) return min;
  return Math.floor(rng() * (max - min + 1)) + min;
}

export function pick<T>(rng: Rng, items: readonly T[]): T {
  if (items.length === 0) throw new Error("pick: empty list");
  return items[Math.floor(rng() * items.length)];
}
