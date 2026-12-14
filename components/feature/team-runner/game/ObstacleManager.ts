import type { RefObject } from "react";
import { difficultyAt, RUNNER_TUNING, type GameConfig } from "./config";
import { HAZARDS, type ObstacleKind } from "./hazards";
import { HazardLane, hasPassedRunner, SPAWN_MARGIN, type Dodge, type TrackStep } from "./lane";
import type { Obstacle } from "./obstacles/Obstacle";
import { pick, randomInt, type Rng } from "./rng";
import { sharedImage } from "./sprites";
import type { Viewport } from "./viewport";

type Wave = readonly [ObstacleKind, ...ObstacleKind[]];

const SOLO = {
  jump: ["package", "cart", "stack", "ground-sign", "drone-low"],
  duck: ["drone-high", "arm", "banned"],
} as const;

// Las parejas se resuelven con una sola maniobra. Salto: dos figuras bajas
// caben en el arco más corto a la velocidad inicial; duck: mantené la postura.
const PAIRS = {
  jump: [["package", "cart"], ["cart", "drone-low"], ["drone-low", "package"]],
  duck: [["drone-high", "banned"], ["arm", "drone-high"], ["banned", "arm"]],
} as const satisfies Record<Dodge, readonly Wave[]>;
const PAIR_GAP = 8;

export class ObstacleManager {
  obstacles: Obstacle[] = [];
  onClear?: (obstacle: Obstacle) => void;

  private readonly lane = new HazardLane();
  private spawnTimer = 0;
  private spawnInterval: number = RUNNER_TUNING.firstSpawnMin;
  private lastDodge: Dodge | null = null;
  private queuedWave: Wave | null = null;
  // La rotación visual no consume el RNG de la partida ni cambia los ataques de jefes.
  private readonly skins = {
    cart: ["reindeer", "presents", "feast"].map((name) => sharedImage(`/team-runner/obstacles/${name}.webp`)),
    stack: ["santa", "tree", "gift"].map((name) => sharedImage(`/team-runner/obstacles/${name}.webp`)),
  };
  private readonly skinIndex = { cart: 0, stack: 0 };

  constructor(
    private readonly viewport: Viewport,
    private readonly configRef: RefObject<GameConfig>,
    private readonly rng: Rng,
  ) {
    this.resetSpawnTimer(0, true);
  }

  private resetSpawnTimer(score: number, first = false): void {
    const config = this.configRef.current!;
    const frequency = config.customFrequency;
    const { spawnMin, spawnMax } = config.difficulty === "custom"
      ? { spawnMin: Math.floor(110 - frequency * 8), spawnMax: Math.floor(160 - frequency * 5) }
      : first
        ? { spawnMin: RUNNER_TUNING.firstSpawnMin, spawnMax: RUNNER_TUNING.firstSpawnMax }
        : difficultyAt(score);
    this.spawnInterval = randomInt(this.rng, spawnMin, spawnMax);
    this.spawnTimer = 0;
  }

  private pickWave(score: number): Wave {
    const parcel = () => this.rng() < 0.6 ? "package" : "stack";
    const drone = () => this.rng() < 0.5 ? "drone-low" : "drone-high";
    const urban = () => this.rng() < 0.5 ? "cart" : "ground-sign";

    switch (this.configRef.current!.obstacleTheme) {
      case "birds": return [drone()];
      case "mixed": return [this.rng() < 0.5 ? parcel() : drone()];
      case "urban": return [urban()];
      case "runner": {
        // Favorecé cambios de maniobra sin volver predecible el recorrido.
        const dodge = this.rng() < (this.lastDodge === "duck" ? 0.16 : 0.4) ? "duck" : "jump";
        if (this.rng() < difficultyAt(score).pairChance) {
          return dodge === "duck" ? pick(this.rng, PAIRS.duck) : pick(this.rng, PAIRS.jump);
        }
        return [dodge === "duck" ? pick(this.rng, SOLO.duck) : pick(this.rng, SOLO.jump)];
      }
      default: return [parcel()];
    }
  }

  get hasPendingHazards(): boolean {
    return this.obstacles.some((obstacle) => !hasPassedRunner(obstacle.getBounds()));
  }

  update(step: TrackStep, spawnEnabled = true): void {
    const distance = step.speed * step.timeScale;
    this.lane.advance(distance);

    for (const obstacle of this.obstacles) {
      const wasPending = !hasPassedRunner(obstacle.getBounds());
      obstacle.update(distance);
      if (wasPending && hasPassedRunner(obstacle.getBounds())) this.onClear?.(obstacle);
    }
    this.obstacles = this.obstacles.filter((obstacle) => obstacle.active);

    if (!spawnEnabled) return;
    this.spawnTimer += step.timeScale;
    if (this.spawnTimer < this.spawnInterval) return;

    const wave = this.queuedWave ??= this.pickWave(step.score);
    const dodge = HAZARDS[wave[0]].dodge;
    const spawnX = this.viewport.width + SPAWN_MARGIN;
    if (!this.lane.canSpawn(spawnX, this.viewport.width, step.score, dodge)) return;

    let x = spawnX;
    for (const kind of wave) {
      const groundY = this.viewport.height - 40;
      const obstacle = (kind === "cart" || kind === "stack") && this.configRef.current!.obstacleTheme === "runner"
        ? HAZARDS[kind].create(x, groundY, this.skins[kind][this.skinIndex[kind]++ % this.skins[kind].length])
        : HAZARDS[kind].create(x, groundY);
      this.obstacles.push(obstacle);
      x += obstacle.w + PAIR_GAP;
    }
    // Recién después de la cola de la oleada empieza la recuperación.
    this.lane.record(this.obstacles[this.obstacles.length - 1].getBounds(), dodge);
    this.lastDodge = dodge;
    this.queuedWave = null;
    this.resetSpawnTimer(step.score);
  }

  shiftGround(delta: number): void {
    for (const obstacle of this.obstacles) obstacle.y += delta;
  }

  draw(ctx: CanvasRenderingContext2D, ahead = 0): void {
    if (ahead > 0) {
      ctx.save();
      ctx.translate(-ahead, 0);
    }
    for (const obstacle of this.obstacles) {
      if (obstacle.x - ahead < this.viewport.width && obstacle.x + obstacle.w - ahead > 0) obstacle.draw(ctx);
    }
    if (ahead > 0) ctx.restore();
  }

  reset(score = 0): void {
    this.obstacles = [];
    this.lane.reset();
    this.lastDodge = null;
    this.skinIndex.cart = this.skinIndex.stack = 0;
    this.queuedWave = null;
    this.resetSpawnTimer(score, score === 0);
  }
}
