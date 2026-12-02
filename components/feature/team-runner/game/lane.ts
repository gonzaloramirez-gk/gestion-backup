import { difficultyAt, JUMP_PHYSICS, RUNNER_TUNING } from "./config";
import { HITBOX_SHRINK, type Bounds } from "./utils";

export const RUNNER_BODY = { x: 60, w: 52, h: 64 } as const;
export const MIN_TRACK_WIDTH = 320;
export const SPAWN_MARGIN = 20;
export const SLOW_MOTION_SCALE = 0.5;
const LONGEST_JUMP = Math.ceil(Math.max(
  ...Object.values(JUMP_PHYSICS).map(({ jumpVel, gravity }) => -2 * jumpVel / gravity - 1),
));
const JUMP_LEAD_IN = 10;

export type Dodge = "jump" | "duck";

export interface TrackStep {
  score: number;
  speed: number;
  timeScale: number;
}

export function trackSpeed(score: number, width: number): number {
  // Al menos 18 frames con el obstáculo en pantalla antes de que llegue.
  const visibleLane = Math.max(width, MIN_TRACK_WIDTH) - RUNNER_BODY.x - RUNNER_BODY.w;
  return Math.min(difficultyAt(score).speed, visibleLane / 18);
}

export function hasPassedRunner(obstacle: Bounds): boolean {
  return obstacle.x + obstacle.w <= RUNNER_BODY.x;
}

export function hasRecoveryGap(
  previous: Bounds,
  dodge: Dodge,
  spawnX: number,
  width: number,
  score: number,
): boolean {
  // Da tiempo a aterrizar incluso si el salto anterior empezó tarde,
  // más el ascenso necesario para el siguiente obstáculo (hasta 84 px).
  const recoveryFrames = dodge === "jump" ? LONGEST_JUMP + JUMP_LEAD_IN : 18;
  const framesToPass = (spawnX - RUNNER_BODY.x + previous.w) / trackSpeed(score, width);
  // El mundo acelera al sumar puntos. Doble puntaje con estrella y
  // medio paso durante slowmo son el peor caso para un hueco ya generado.
  const maxPointsPerStep = (2 * RUNNER_TUNING.scorePerFrame) / SLOW_MOTION_SCALE
    + RUNNER_TUNING.obstacleClearBonus / 18;
  const futureScore = score + (framesToPass + recoveryFrames) * maxPointsPerStep
    + RUNNER_TUNING.obstacleClearBonus;
  const gap = spawnX - (previous.x + previous.w) - RUNNER_BODY.w;
  return gap >= recoveryFrames * trackSpeed(futureScore, width);
}

export class HazardLane {
  private last: { bounds: Bounds; dodge: Dodge } | null = null;

  advance(distance: number): void {
    if (this.last) this.last.bounds.x -= distance;
  }

  canSpawn(spawnX: number, width: number, score: number): boolean {
    return !this.last || hasRecoveryGap(this.last.bounds, this.last.dodge, spawnX, width, score);
  }

  record(bounds: Bounds, dodge: Dodge): void {
    this.last = { bounds: { ...bounds }, dodge };
  }

  reset(): void {
    this.last = null;
  }
}

export function hitsRunner(player: Bounds, obstacle: Bounds): boolean {
  // Conservá holgura horizontal sin borrar el solapamiento vertical que
  // distingue un obstáculo para agacharse de uno que se puede ignorar.
  const sidePadding = 2 * HITBOX_SHRINK;
  return player.x + player.w > obstacle.x + sidePadding
    && player.x + sidePadding < obstacle.x + obstacle.w
    && player.y + player.h > obstacle.y
    && player.y < obstacle.y + obstacle.h;
}
