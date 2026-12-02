import type { RefObject } from "react";
import { difficultyAt, type GameConfig } from "./config";
import { HAZARDS, type ObstacleKind } from "./hazards";
import { HazardLane, hasPassedRunner, SPAWN_MARGIN, type TrackStep } from "./lane";
import type { Obstacle } from "./obstacles/Obstacle";
import { randomInt, type Rng } from "./rng";

export class ObstacleManager {
  obstacles: Obstacle[] = [];
  onClear?: (obstacle: Obstacle) => void;

  private readonly lane = new HazardLane();
  private spawnTimer = 0;
  private spawnInterval = 80;
  private lastKind: ObstacleKind | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly configRef: RefObject<GameConfig>,
    private readonly rng: Rng,
  ) {
    this.resetSpawnTimer(0);
  }

  private resetSpawnTimer(score: number): void {
    const config = this.configRef.current!;
    const frequency = config.customFrequency;
    const { spawnMin, spawnMax } = config.difficulty === "custom"
      ? { spawnMin: Math.floor(110 - frequency * 8), spawnMax: Math.floor(160 - frequency * 5) }
      : difficultyAt(score);
    this.spawnInterval = randomInt(this.rng, spawnMin, spawnMax);
    this.spawnTimer = 0;
  }

  private pickKind(): ObstacleKind {
    const parcel = () => this.rng() < 0.6 ? "package" : "stack";
    const drone = () => this.rng() < 0.5 ? "drone-low" : "drone-high";
    const urban = () => this.rng() < 0.5 ? "cart" : "ground-sign";

    switch (this.configRef.current!.obstacleTheme) {
      case "birds": return drone();
      case "mixed": return this.rng() < 0.5 ? parcel() : drone();
      case "urban": return urban();
      case "runner": {
        if (this.lastKind && HAZARDS[this.lastKind].dodge === "duck") {
          return this.rng() < 0.7 ? parcel() : "drone-low";
        }
        const roll = this.rng();
        if (roll < 0.35) return parcel();
        if (roll < 0.55) return this.rng() < 0.5 ? "arm" : "banned";
        if (roll < 0.75) return drone();
        return urban();
      }
      default: return parcel();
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

    const spawnX = this.canvas.width + SPAWN_MARGIN;
    if (!this.lane.canSpawn(spawnX, this.canvas.width, step.score)) return;

    const kind = this.pickKind();
    const { create, dodge } = HAZARDS[kind];
    const obstacle = create(spawnX, this.canvas.height - 40);
    this.obstacles.push(obstacle);
    this.lane.record(obstacle.getBounds(), dodge);
    this.lastKind = kind;
    this.resetSpawnTimer(step.score);
  }

  shiftGround(delta: number): void {
    for (const obstacle of this.obstacles) obstacle.y += delta;
  }

  draw(ctx: CanvasRenderingContext2D): void {
    for (const obstacle of this.obstacles) obstacle.draw(ctx);
  }

  reset(score = 0): void {
    this.obstacles = [];
    this.lane.reset();
    this.lastKind = null;
    this.resetSpawnTimer(score);
  }
}
