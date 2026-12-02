export type ObstacleTheme = 'classic' | 'birds' | 'mixed' | 'urban';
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
  obstacleTheme: 'classic',
  difficulty: 'medium',
  customSpeed: 6,
  customFrequency: 5,
};

export const DIFFICULTY_PRESETS = {
  easy: {
    baseSpeed: 4,
    speedIncrement: 0.0005,
    minSpawn: 90,
    maxSpawn: 150,
    jumpVel: -17,
    gravity: 0.7,
  },
  medium: {
    baseSpeed: 6,
    speedIncrement: 0.001,
    minSpawn: 60,
    maxSpawn: 120,
    jumpVel: -15,
    gravity: 0.8,
  },
  hard: {
    baseSpeed: 10,
    speedIncrement: 0.002,
    minSpawn: 40,
    maxSpawn: 80,
    jumpVel: -14,
    gravity: 0.9,
  },
};

/**
 * Curva de dificultad del runner. Se calcula por PUNTAJE (no por frames) para
 * que no dependa del refresh del monitor. A los ~700 puntos llega al techo:
 * más velocidad y menos espacio entre rivales. El objetivo es una partida
 * corta (30-60 s) para que 80 personas puedan jugar dos intentos sin esperar.
 */
export const RUNNER_TUNING = {
  scorePerFrame: 0.2,
  bossEvery: 400,
  difficultyScore: 700,
  startSpeed: 6,
  maxSpeed: 18,
  startSpawnMin: 90,
  startSpawnMax: 130,
  endSpawnMin: 34,
  endSpawnMax: 56,
} as const;

export function difficultyAt(score: number): { speed: number; spawnMin: number; spawnMax: number } {
  const t = Math.min(1, Math.max(0, score / RUNNER_TUNING.difficultyScore));
  const easeOut = 1 - Math.pow(1 - t, 2);
  return {
    speed: RUNNER_TUNING.startSpeed + (RUNNER_TUNING.maxSpeed - RUNNER_TUNING.startSpeed) * easeOut,
    spawnMin: Math.round(
      RUNNER_TUNING.startSpawnMin + (RUNNER_TUNING.endSpawnMin - RUNNER_TUNING.startSpawnMin) * t,
    ),
    spawnMax: Math.round(
      RUNNER_TUNING.startSpawnMax + (RUNNER_TUNING.endSpawnMax - RUNNER_TUNING.startSpawnMax) * t,
    ),
  };
}
