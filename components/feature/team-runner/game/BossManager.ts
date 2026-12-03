import { BOSS_LEVELS, type BossAttack, type BossLevel } from "./config";
import { HAZARDS } from "./hazards";
import { HazardLane, hasPassedRunner, SPAWN_MARGIN, type TrackStep } from "./lane";
import { Obstacle } from "./obstacles/Obstacle";
import type { ParticleSystem } from "./ParticleSystem";
import { isReady, loadBossImages } from "./sprites";
import { PALETTE } from "./theme";
import { drawRoundRect } from "./utils";
import type { Viewport } from "./viewport";

type BossPhase = "entry" | "windup" | "drain" | "exit";

interface BossState {
  level: BossLevel;
  image: HTMLImageElement | undefined;
  x: number;
  y: number;
  w: number;
  h: number;
  phase: BossPhase;
  timer: number;
  nextAttack: number;
  cleared: number;
}

interface BossHazard {
  attack: BossAttack;
  obstacle: Obstacle;
  passed: boolean;
}

const ENTRY_FRAMES = 36;
const EXIT_FRAMES = 28;
const CHARGE_HEIGHT = 84;

class ChargingBoss extends Obstacle {
  constructor(x: number, groundY: number, private readonly image: HTMLImageElement | undefined) {
    super(x, groundY - CHARGE_HEIGHT, CHARGE_HEIGHT * 0.72, CHARGE_HEIGHT);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (this.image && isReady(this.image)) {
      ctx.drawImage(this.image, Math.round(this.x), Math.round(this.y), this.w, this.h);
    } else {
      ctx.fillStyle = PALETTE.rival;
      drawRoundRect(ctx, this.x, this.y, this.w, this.h, 8);
      ctx.fill();
    }
  }
}

/** Encuentros finitos: entrada, ataques anunciados, último ataque y salida. */
export class BossManager {
  private boss: BossState | null = null;
  private hazards: BossHazard[] = [];
  private readonly lane = new HazardLane();
  private readonly images = loadBossImages();

  onBossDefeat?: (bonusPoints: number) => void;
  onBossArrive?: (level: BossLevel) => void;

  constructor(
    private readonly viewport: Viewport,
    private readonly particles: ParticleSystem,
  ) {}

  startBoss(level: BossLevel = BOSS_LEVELS[0]): void {
    if (this.boss) return;
    this.boss = {
      level,
      image: this.images[level.level - 1],
      x: this.viewport.width + SPAWN_MARGIN,
      y: 0,
      w: 0,
      h: 0,
      phase: "entry",
      timer: ENTRY_FRAMES,
      nextAttack: 0,
      cleared: 0,
    };
    this.placeBoss(this.boss);
    this.onBossArrive?.(level);
  }

  get isActive(): boolean {
    return this.boss !== null;
  }

  get currentBoss(): Readonly<BossState> | null {
    return this.boss;
  }

  get activeHazards(): Obstacle[] {
    return this.hazards.map(({ obstacle }) => obstacle);
  }

  private get groundY(): number {
    return this.viewport.height - 40;
  }

  update(step: TrackStep): void {
    const b = this.boss;
    if (!b) return;

    const distance = step.speed * step.timeScale;
    this.lane.advance(distance);

    for (const hazard of this.hazards) {
      hazard.obstacle.update(distance);
      if (!hazard.passed && hasPassedRunner(hazard.obstacle.getBounds())) {
        hazard.passed = true;
        b.cleared++;
      }
    }
    this.hazards = this.hazards.filter(({ obstacle }) => obstacle.active);

    b.timer = Math.max(0, b.timer - step.timeScale);
    this.placeBoss(b);
    switch (b.phase) {
      case "entry":
        if (b.timer === 0) {
          b.phase = "windup";
          b.timer = b.level.windup;
        }
        return;
      case "windup":
        if (b.timer === 0) this.launchNextAttack(b, step.score);
        return;
      case "drain":
        if (b.cleared === b.level.attacks.length) {
          b.phase = "exit";
          b.timer = EXIT_FRAMES;
          this.particles.bossBurst(b.x + b.w / 2, b.y + b.h / 2);
        }
        return;
      case "exit":
        if (b.timer === 0) {
          this.reset();
          this.onBossDefeat?.(b.level.bonus);
        }
        return;
    }
  }

  private launchNextAttack(b: BossState, score: number): void {
    const spawnX = this.viewport.width + SPAWN_MARGIN;
    const attack = b.level.attacks[b.nextAttack];
    const dodge = attack === "charge" ? "jump" : HAZARDS[attack].dodge;
    if (!this.lane.canSpawn(spawnX, this.viewport.width, score, dodge)) return;

    const obstacle = attack === "charge"
      ? new ChargingBoss(spawnX, this.groundY, b.image)
      : HAZARDS[attack].create(spawnX, this.groundY);

    this.hazards.push({ attack, obstacle, passed: false });
    this.lane.record(obstacle.getBounds(), dodge);
    b.nextAttack++;
    b.phase = b.nextAttack < b.level.attacks.length ? "windup" : "drain";
    b.timer = b.phase === "windup" ? b.level.windup : 0;
    this.particles.powerUpCollect(b.x + b.w / 2, b.y + b.h / 2);
  }

  private placeBoss(b: BossState): void {
    b.h = Math.min(130, this.groundY - 30);
    b.w = Math.round(b.h * 0.72);
    const laneX = this.viewport.width - b.w - 32;
    const offscreenX = this.viewport.width + SPAWN_MARGIN;
    const offset = b.phase === "entry" ? b.timer / ENTRY_FRAMES
      : b.phase === "exit" ? 1 - b.timer / EXIT_FRAMES : 0;
    b.x = laneX + offset * (offscreenX - laneX);
    const hover = b.level.level === 3 ? Math.min(30, this.groundY - b.h - 22) : 0;
    b.y = this.groundY - b.h - hover;
  }

  shiftGround(delta: number): void {
    if (this.boss) this.placeBoss(this.boss);
    for (const { obstacle } of this.hazards) obstacle.y += delta;
  }

  draw(ctx: CanvasRenderingContext2D, ahead = 0): void {
    const b = this.boss;
    if (!b) return;

    ctx.save();
    if (ahead > 0) {
      ctx.save();
      ctx.translate(-ahead, 0);
    }
    for (const { obstacle } of this.hazards) {
      if (obstacle.x - ahead < this.viewport.width && obstacle.x + obstacle.w - ahead > 0) obstacle.draw(ctx);
    }
    if (ahead > 0) ctx.restore();

    const charging = this.hazards.some((hazard) => hazard.attack === "charge" && !hazard.passed);
    const bossCenter = b.x + b.w / 2;
    if (!charging) {
      if (b.image && isReady(b.image)) {
        ctx.drawImage(b.image, Math.round(b.x), Math.round(b.y), b.w, b.h);
      } else {
        ctx.fillStyle = PALETTE.rival;
        drawRoundRect(ctx, b.x, b.y, b.w, b.h, 8);
        ctx.fill();
      }
    }

    if (b.phase !== "exit") {
      const remain = 1 - b.cleared / b.level.attacks.length;
      const barY = Math.max(3, b.y - 14);
      ctx.fillStyle = "rgba(0,0,0,0.45)";
      ctx.fillRect(b.x, barY, b.w, 5);
      ctx.fillStyle = PALETTE.accent;
      ctx.fillRect(b.x, barY, b.w * remain, 5);

      ctx.fillStyle = PALETTE.text;
      ctx.font = "bold 11px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(b.level.label, bossCenter, Math.max(12, barY - 10));

      const attack = b.level.attacks[b.nextAttack];
      if (b.phase === "windup" && b.timer <= 26) {
        const dodge = attack === "charge" ? "jump" : HAZARDS[attack].dodge;
        const warning = dodge === "jump" ? "PRÓXIMO: SALTO" : "PRÓXIMO: AGACHARSE";
        const y = this.viewport.height * 0.16;
        ctx.fillStyle = "rgba(15,23,42,0.85)";
        drawRoundRect(ctx, this.viewport.width / 2 - 95, y - 13, 190, 26, 6);
        ctx.fill();
        ctx.fillStyle = dodge === "jump" ? "#fbbf24" : PALETTE.accent;
        ctx.font = "bold 14px sans-serif";
        ctx.fillText(warning, this.viewport.width / 2, y);
      }
    }

    ctx.restore();
  }

  reset(): void {
    this.boss = null;
    this.hazards = [];
    this.lane.reset();
  }
}
