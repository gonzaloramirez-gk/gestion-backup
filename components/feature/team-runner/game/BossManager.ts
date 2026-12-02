import { drawRoundRect } from "./utils";
import type { ParticleSystem } from "./ParticleSystem";
import { PALETTE } from "./theme";
import { BOSS_LEVELS, type BossLevel } from "./config";
import { loadBossImages, isReady } from "./sprites";
import type { Rng } from "./rng";
import type { Obstacle } from "./obstacles/Obstacle";
import { SmallCactus, LargeCactus } from "./obstacles/CactusObstacle";
import { HangingBarrierObstacle } from "./obstacles/CrouchObstacle";

type BossType = "block" | "flyer";

interface BossState {
  type: BossType;
  level: BossLevel;
  image: HTMLImageElement | null;
  x: number;
  y: number;
  w: number;
  h: number;
  entryPhase: boolean;
  bossFrame: number;
  framesRemaining: number;
  attackTimer: number;
  attackPattern: number;
  defeated: boolean;
  exitPhase: boolean;
}

/**
 * Jefes con 4 niveles. Cada `attackEvery` frames invocan un obstáculo:
 * alternan uno de piso (saltar) y una puerta de agacharse. A más nivel,
 * menos frames entre ataques.
 */
export class BossManager {
  private boss: BossState | null = null;
  private hazards: Obstacle[] = [];
  private canvas: HTMLCanvasElement;
  private particles: ParticleSystem;
  private nextBossType: BossType = "block";
  private images: HTMLImageElement[] = [];

  onBossDefeat?: (bonusPoints: number) => void;
  onBossArrive?: (level: BossLevel) => void;

  private rng: Rng;

  constructor(canvas: HTMLCanvasElement, particles: ParticleSystem, rng: Rng) {
    this.canvas = canvas;
    this.particles = particles;
    this.rng = rng;
    this.images = loadBossImages();
  }

  private get groundY(): number {
    return this.canvas.height - 40;
  }

  startBoss(level: BossLevel = BOSS_LEVELS[0]): void {
    const type = this.nextBossType;
    this.nextBossType = type === "block" ? "flyer" : "block";
    const image = this.images[level.level - 1] ?? null;
    const aspect = image && image.naturalWidth > 0 ? image.naturalWidth / image.naturalHeight : 0.7;
    const w = Math.round(130 * aspect);
    const h = 130;
    this.hazards = [];
    this.boss = {
      type,
      level,
      image,
      x: this.canvas.width + 10,
      y: this.groundY - h,
      w,
      h,
      entryPhase: true,
      bossFrame: 0,
      framesRemaining: level.surviveFrames,
      attackTimer: 0,
      attackPattern: 0,
      defeated: false,
      exitPhase: false,
    };
    this.onBossArrive?.(level);
  }

  get isActive(): boolean {
    return this.boss !== null;
  }

  get currentBoss(): BossState | null {
    return this.boss;
  }

  getBounds(): { x: number; y: number; w: number; h: number } | null {
    if (!this.boss) return null;
    return { x: this.boss.x, y: this.boss.y, w: this.boss.w, h: this.boss.h };
  }

  /** Hitboxes de los obstáculos que invocó el jefe. */
  getHazardBounds(): Array<{ x: number; y: number; w: number; h: number }> {
    return this.hazards.filter((hazard) => hazard.active).map((hazard) => hazard.getBounds());
  }

  update(speed: number): void {
    if (!this.boss) return;
    const b = this.boss;
    b.bossFrame++;

    // Los obstáculos invocados siguen avanzando aunque el jefe esté saliendo.
    for (const hazard of this.hazards) hazard.update(speed);
    this.hazards = this.hazards.filter((hazard) => hazard.active);

    if (b.entryPhase) {
      b.x -= speed * 1.5;
      const targetX = this.canvas.width - b.w - 60;
      if (b.x <= targetX) {
        b.x = targetX;
        b.entryPhase = false;
      }
      return;
    }

    if (b.exitPhase) {
      b.x += speed * 3;
      if (b.x > this.canvas.width + 20) this.boss = null;
      return;
    }

    const amplitude = this.canvas.height * b.level.amplitude;
    const centerY = this.groundY - b.h - amplitude * 0.5;
    b.y = centerY + amplitude * Math.sin(b.bossFrame * b.level.frequency);

    b.attackTimer++;
    if (b.attackTimer >= b.level.attackEvery) {
      b.attackTimer = 0;
      this.spawnHazards(b);
    }

    b.framesRemaining--;
    if (b.framesRemaining <= 0) {
      this.particles.bossBurst(b.x + b.w / 2, b.y + b.h / 2);
      b.exitPhase = true;
      b.defeated = true;
      this.onBossDefeat?.(b.level.bonus);
    }
  }

  private spawnHazards(boss: BossState): void {
    const crouchFirst = boss.attackPattern % 2 === 1;
    boss.attackPattern++;
    for (let i = 0; i < boss.level.hazardsPerAttack; i++) {
      const crouch = i % 2 === 1 ? !crouchFirst : crouchFirst;
      const x = this.canvas.width + 20 + i * 60;
      const hazard = crouch
        ? new HangingBarrierObstacle(x, this.groundY)
        : this.rng() < 0.5
          ? new SmallCactus(x, this.groundY)
          : new LargeCactus(x, this.groundY);
      this.hazards.push(hazard);
    }
    this.particles.powerUpCollect(boss.x + boss.w / 2, boss.y + boss.h / 2);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (!this.boss) return;
    const b = this.boss;

    // Obstáculos invocados (detrás del jefe), con aura para distinguirlos.
    for (const hazard of this.hazards) {
      const hb = hazard.getBounds();
      ctx.fillStyle = "rgba(248,113,113,0.12)";
      ctx.fillRect(hb.x - 4, hb.y - 4, hb.w + 8, hb.h + 8);
      hazard.draw(ctx);
    }

    if (b.framesRemaining < 60 && Math.floor(b.bossFrame / 5) % 2 === 0) ctx.globalAlpha = 0.6;

    if (b.image && isReady(b.image)) {
      ctx.drawImage(b.image, b.x, b.y, b.w, b.h);
    } else if (b.type === "block") {
      this.drawBlockBoss(ctx, b);
    } else {
      this.drawFlyerBoss(ctx, b);
    }
    ctx.globalAlpha = 1;

    // Aviso de ataque: el jefe se carga antes de invocar el obstáculo.
    const charge = b.attackTimer >= b.level.attackEvery - 30;
    if (charge) {
      const cx = b.x + b.w / 2;
      const cy = b.y + b.h / 2;
      const pulse = 0.5 + 0.5 * Math.sin(b.bossFrame * 0.3);
      ctx.strokeStyle = `rgba(248,113,113,${0.35 + pulse * 0.45})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(b.w, b.h) * 0.62, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Barra de tiempo restante
    const progress = b.framesRemaining / b.level.surviveFrames;
    ctx.fillStyle = "rgba(0,0,0,0.4)";
    drawRoundRect(ctx, b.x, b.y - 18, b.w, 10, 3);
    ctx.fill();
    ctx.fillStyle = progress > 0.5 ? PALETTE.accent : progress > 0.25 ? "#fbbf24" : PALETTE.danger;
    drawRoundRect(ctx, b.x, b.y - 18, b.w * progress, 10, 3);
    ctx.fill();

    // Nivel del jefe
    ctx.fillStyle = PALETTE.text;
    ctx.font = "bold 11px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(b.level.label, b.x + b.w / 2, b.y - 30);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
  }

  private drawBlockBoss(ctx: CanvasRenderingContext2D, b: BossState): void {
    const { x, y, w, h } = b;
    const bob = Math.sin(b.bossFrame * b.level.frequency * 2) * 8;
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x + 12, y + 12, w - 24, h - 12, 8);
    ctx.fill();
    ctx.fillStyle = PALETTE.rivalAlt;
    drawRoundRect(ctx, x, y + 24 + bob, 22, 40, 6);
    ctx.fill();
    drawRoundRect(ctx, x + w - 22, y + 32 - bob, 22, 40, 6);
    ctx.fill();
    ctx.fillStyle = PALETTE.accent;
    ctx.fillRect(x + 22, y + 20, w - 44, 6);
  }

  private drawFlyerBoss(ctx: CanvasRenderingContext2D, b: BossState): void {
    const { x, y, w, h } = b;
    const cx = x + w / 2;
    const cy = y + h / 2;
    const flap = Math.sin(b.bossFrame * b.level.frequency * 4) * 20;

    ctx.fillStyle = PALETTE.rivalAlt;
    ctx.beginPath();
    ctx.moveTo(cx - 10, cy);
    ctx.quadraticCurveTo(cx - 40, cy - 30 + flap, cx - w * 0.5 + 5, cy - 10 + flap);
    ctx.quadraticCurveTo(cx - 30, cy + 5, cx - 10, cy + 8);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(cx + 10, cy);
    ctx.quadraticCurveTo(cx + 40, cy - 30 + flap, cx + w * 0.5 - 5, cy - 10 + flap);
    ctx.quadraticCurveTo(cx + 30, cy + 5, cx + 10, cy + 8);
    ctx.fill();

    ctx.fillStyle = PALETTE.rival;
    ctx.beginPath();
    ctx.ellipse(cx, cy + 4, 28, 18, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx + 22, cy - 5, 16, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = PALETTE.accent;
    ctx.beginPath();
    ctx.moveTo(cx + 34, cy - 6);
    ctx.lineTo(cx + 56, cy - 2);
    ctx.lineTo(cx + 34, cy + 4);
    ctx.fill();
  }

  reset(): void {
    this.boss = null;
    this.hazards = [];
  }
}
