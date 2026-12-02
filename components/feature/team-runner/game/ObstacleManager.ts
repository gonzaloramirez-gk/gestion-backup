import type { RefObject } from 'react';
import type { GameConfig } from './config';
import { difficultyAt } from './config';
import { Obstacle } from './obstacles/Obstacle';
import { SmallCactus, LargeCactus } from './obstacles/CactusObstacle';
import { BirdObstacle } from './obstacles/BirdObstacle';
import { CarObstacle, RoadSignObstacle } from './obstacles/UrbanObstacle';
import { HangingBarrierObstacle, LaserGateObstacle } from './obstacles/CrouchObstacle';
import { randomIntInRange } from './utils';
import { randomInt, type Rng } from './rng';

type ObstacleFactory = (x: number, groundY: number) => Obstacle;

export class ObstacleManager {
  obstacles: Obstacle[] = [];
  private spawnTimer = 0;
  private spawnInterval = 80;
  private configRef: RefObject<GameConfig>;
  private canvas: HTMLCanvasElement;
  private rng: Rng;
  private lastSpawnedKind: "ground" | "crouch" | "air" | "urban" | null = null;

  constructor(canvas: HTMLCanvasElement, configRef: RefObject<GameConfig>, rng: Rng) {
    this.canvas = canvas;
    this.configRef = configRef;
    this.rng = rng;
    this.resetSpawnTimer(0);
  }

  private get groundY(): number {
    return this.canvas.height - 40;
  }

  private resetSpawnTimer(score: number): void {
    const cfg = this.configRef.current!;
    let minSpawn: number, maxSpawn: number;
    if (cfg.difficulty === 'custom') {
      const freq = cfg.customFrequency; // 1–10
      minSpawn = Math.floor(110 - freq * 8);
      maxSpawn = Math.floor(160 - freq * 5);
    } else {
      const curve = difficultyAt(score);
      minSpawn = curve.spawnMin;
      maxSpawn = curve.spawnMax;
    }
    this.spawnInterval = randomInt(this.rng, minSpawn, maxSpawn);
    this.spawnTimer = 0;
  }

  private pickRunnerKind(): "ground" | "crouch" | "air" | "urban" {
    // Evita dos puertas de agacharse seguidas y da más peso al piso.
    if (this.lastSpawnedKind === "crouch") {
      return this.rng() < 0.7 ? "ground" : "air";
    }
    const roll = this.rng();
    if (roll < 0.35) return "ground";
    if (roll < 0.55) return "crouch";
    if (roll < 0.75) return "air";
    return "urban";
  }

  private OBSTACLE_FACTORIES: Record<string, ObstacleFactory> = {
    classic: (x, gy) =>
      Math.random() < 0.4 ? new SmallCactus(x, gy) : new LargeCactus(x, gy),
    birds: (x, gy) => new BirdObstacle(x, gy),
    mixed: (x, gy) =>
      Math.random() < 0.5
        ? this.OBSTACLE_FACTORIES.classic(x, gy)
        : this.OBSTACLE_FACTORIES.birds(x, gy),
    urban: (x, gy) =>
      Math.random() < 0.5 ? new CarObstacle(x, gy) : new RoadSignObstacle(x, gy),
    /**
     * Mix de juego: piso + volador + dos puertas de agacharse.
     * ~22% de los spawns obligan a agacharse.
     */
    runner: (x, gy) => {
      const kind = this.pickRunnerKind();
      this.lastSpawnedKind = kind;
      if (kind === "ground") return this.rng() < 0.6 ? new SmallCactus(x, gy) : new LargeCactus(x, gy);
      if (kind === "air") return new BirdObstacle(x, gy);
      if (kind === "urban") return this.rng() < 0.5 ? new CarObstacle(x, gy) : new RoadSignObstacle(x, gy);
      return this.rng() < 0.5 ? new HangingBarrierObstacle(x, gy) : new LaserGateObstacle(x, gy);
    },
  };

  update(speed: number, paused = false, score = 0): void {
    if (paused) return;
    this.spawnTimer++;
    if (this.spawnTimer >= this.spawnInterval) {
      this.spawnObstacle();
      this.resetSpawnTimer(score);
      if (this.lastSpawnedKind === "crouch") this.spawnTimer = -15;
      else this.spawnTimer = 0;
    }
    this.obstacles.forEach((o) => o.update(speed));
    this.obstacles = this.obstacles.filter((o) => o.active);
  }

  private spawnObstacle(): void {
    const cfg = this.configRef.current!;
    const theme = cfg.obstacleTheme;
    const factory = this.OBSTACLE_FACTORIES[theme] ?? this.OBSTACLE_FACTORIES.classic;
    const obs = factory(this.canvas.width + 20, this.groundY);
    this.obstacles.push(obs);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    this.obstacles.forEach((o) => o.draw(ctx));
  }

  reset(score = 0): void {
    this.obstacles = [];
    this.resetSpawnTimer(score);
  }
}
