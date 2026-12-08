import type { ObstacleKind } from "./hazards";

export type ObstacleTheme = "classic" | "birds" | "mixed" | "urban" | "runner";
export type Difficulty = 'easy' | 'medium' | 'hard' | 'custom';

export interface GameConfig {
  dinoColor: string;
  obstacleTheme: ObstacleTheme;
  difficulty: Difficulty;
  customSpeed: number;
  customFrequency: number;
}

export const DEFAULT_CONFIG: GameConfig = {
  dinoColor: "#8b5cf6",
  obstacleTheme: "runner",
  difficulty: 'medium',
  customSpeed: 6,
  customFrequency: 5,
};

export const JUMP_PHYSICS = {
  easy: { jumpVel: -17, gravity: 0.7 },
  medium: { jumpVel: -15, gravity: 0.8 },
  hard: { jumpVel: -14, gravity: 0.9 },
} as const;

/**
 * La velocidad y la cadencia objetivo crecen con el puntaje. El carril
 * aplica además un espacio mínimo de recuperación entre obstáculos.
 */
export const RUNNER_TUNING = {
  scorePerFrame: 0.35,
  obstacleClearBonus: 1,
  bossEvery: 800,
  difficultyScore: 2200,
  startSpeed: 11,
  maxSpeed: 36,
  firstSpawnMin: 12,
  firstSpawnMax: 18,
  startSpawnMin: 38,
  startSpawnMax: 56,
  endSpawnMin: 16,
  endSpawnMax: 26,
  startPairChance: 0.22,
  endPairChance: 0.75,
  bossScoreScale: 0.35,
} as const;

export function difficultyAt(score: number) {
  const t = Math.min(1, Math.max(0, score / RUNNER_TUNING.difficultyScore));
  // Curva ease-in: arranca más suave y acelera recién en la segunda mitad.
  // Antes era ease-out, que subía la velocidad muy rápido al principio (los
  // primeros jefes se sentían demasiado rápidos).
  const ramp = Math.pow(t, 1.4);
  return {
    speed: RUNNER_TUNING.startSpeed + (RUNNER_TUNING.maxSpeed - RUNNER_TUNING.startSpeed) * ramp,
    spawnMin: Math.round(
      RUNNER_TUNING.startSpawnMin + (RUNNER_TUNING.endSpawnMin - RUNNER_TUNING.startSpawnMin) * t,
    ),
    spawnMax: Math.round(
      RUNNER_TUNING.startSpawnMax + (RUNNER_TUNING.endSpawnMax - RUNNER_TUNING.startSpawnMax) * t,
    ),
    pairChance: RUNNER_TUNING.startPairChance
      + (RUNNER_TUNING.endPairChance - RUNNER_TUNING.startPairChance) * t,
  };
}

export type BossAttack = ObstacleKind | "charge";

/** Un encuentro finito por nivel. Las secuencias no usan los spawns normales. */
export const BOSS_LEVELS = [
  {
    level: 1,
    label: "Jefe I",
    style: "Embestida",
    windup: 68,
    attacks: ["package", "charge", "cart"],
    bonus: 200,
  },
  {
    level: 2,
    label: "Jefe II",
    style: "Bloqueo de paso",
    windup: 60,
    attacks: ["banned", "arm", "charge", "banned"],
    bonus: 300,
  },
  {
    level: 3,
    label: "Jefe III",
    style: "Escuadrón de drones",
    windup: 42,
    attacks: ["drone-high", "drone-low", "stack", "drone-high", "drone-low"],
    bonus: 400,
  },
  {
    level: 4,
    label: "Jefe IV",
    style: "Operativo final",
    windup: 36,
    attacks: ["charge", "banned", "stack", "drone-high", "cart", "charge"],
    bonus: 500,
  },
] as const satisfies readonly {
  level: number;
  label: string;
  style: string;
  windup: number;
  attacks: readonly [BossAttack, ...BossAttack[]];
  bonus: number;
}[];

export type BossLevel = (typeof BOSS_LEVELS)[number];
