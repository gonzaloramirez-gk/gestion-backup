import { drawRoundRect } from "./utils";
import type { ParticleSystem } from "./ParticleSystem";
import { PALETTE } from "./theme";
import { BOSS_LEVELS, type BossLevel } from "./config";

type BossType = "block" | "flyer";

type BossProjectile = {
  x: number;
  y: number;
  w: number;
  h: number;
  speed: number;
  active: boolean;
};

interface BossState {
  type: BossType;
  level: BossLevel;
  x: number;
  y: number;
  w: number;
  h: number;
  entryPhase: boolean;
  bossFrame: number;
  framesRemaining: number;
  projectileTimer: number;
  projectilePattern: number;
  defeated: boolean;
  exitPhase: boolean;
}

/** Jefes con 4 niveles: más movimiento, más proyectiles y más bonus. */
export class BossManager {
  private boss: BossState | null = null;
  private projectiles: BossProjectile[] = [];
  private canvas: HTMLCanvasElement;
  private particles: ParticleSystem;
  private nextBossType: BossType = "block";

  onBossDefeat?: (bonusPoints: number) => void;
  onBossArrive?: (level: BossLevel) => void;

  constructor(canvas: HTMLCanvasElement, particles: ParticleSystem) {
    this.canvas = canvas;
    this.particles = particles;
  }

  private get groundY(): number {
    return this.canvas.height - 40;
  }

  startBoss(level: BossLevel = BOSS_LEVELS[0]): void {
    const type = this.nextBossType;
    this.nextBossType = type === "block" ? "flyer" : "block";
    const w = type === "block" ? 90 : 120;
    const h = type === "block" ? 110 : 80;
    this.projectiles = [];
    this.boss = {
      type,
      level,
      x: this.canvas.width + 10,
      y: this.groundY - h,
      w,
      h,
      entryPhase: true,
      bossFrame: 0,
      framesRemaining: level.surviveFrames,
      projectileTimer: 0,
      projectilePattern: 0,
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

  getProjectileBounds(): Array<{ x: number; y: number; w: number; h: number }> {
    return this.projectiles
      .filter((projectile) => projectile.active)
      .map(({ x, y, w, h }) => ({ x, y, w, h }));
  }

  update(speed: number): void {
    if (!this.boss) return;
    const b = this.boss;
    b.bossFrame++;

    // Proyectiles siempre avanzan, incluso durante la entrada/salida.
    for (const projectile of this.projectiles) {
      projectile.x -= projectile.speed;
      if (projectile.x + projectile.w < -20) projectile.active = false;
    }
    this.projectiles = this.projectiles.filter((projectile) => projectile.active);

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

    if (b.level.projectilesPerBurst > 0 && b.level.projectileEvery > 0) {
      b.projectileTimer++;
      if (b.projectileTimer >= b.level.projectileEvery) {
        b.projectileTimer = 0;
        this.fireProjectiles(b, speed);
      }
    }

    b.framesRemaining--;
    if (b.framesRemaining <= 0) {
      this.particles.bossBurst(b.x + b.w / 2, b.y + b.h / 2);
      b.exitPhase = true;
      b.defeated = true;
      this.onBossDefeat?.(b.level.bonus);
    }
  }

  private fireProjectiles(boss: BossState, speed: number): void {
    // Alterna bajo (saltar) y alto (agacharse). El nivel 4 dispara dos
    // proyectiles a la MISMA altura para que un solo salto/agachado alcance.
    const high = boss.projectilePattern % 2 === 1;
    boss.projectilePattern++;
    const y = high ? this.groundY - 52 : this.groundY - 34;
    const xOffsets = boss.level.projectilesPerBurst >= 2 ? [0, -36] : [0];
    for (const xOffset of xOffsets) {
      this.projectiles.push({
        x: boss.x + xOffset,
        y,
        w: 12,
        h: 12,
        speed: speed * 0.65 + boss.level.projectileSpeed,
        active: true,
      });
    }
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (!this.boss) return;
    const b = this.boss;

    if (b.framesRemaining < 60 && Math.floor(b.bossFrame / 5) % 2 === 0) ctx.globalAlpha = 0.6;

    if (b.type === "block") this.drawBlockBoss(ctx, b);
    else this.drawFlyerBoss(ctx, b);
    ctx.globalAlpha = 1;

    // Proyectiles
    for (const projectile of this.projectiles) {
      if (!projectile.active) continue;
      const cx = projectile.x + projectile.w / 2;
      const cy = projectile.y + projectile.h / 2;
      ctx.fillStyle = "rgba(248,113,113,0.22)";
      ctx.beginPath();
      ctx.arc(cx, cy, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = PALETTE.danger;
      ctx.beginPath();
      ctx.arc(cx, cy, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#fecaca";
      ctx.beginPath();
      ctx.arc(cx - 1, cy - 1, 2, 0, Math.PI * 2);
      ctx.fill();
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
    this.projectiles = [];
  }
}
