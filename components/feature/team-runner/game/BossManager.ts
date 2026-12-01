import { drawRoundRect } from "./utils";
import type { ParticleSystem } from "./ParticleSystem";
import { PALETTE } from "./theme";

type BossType = "block" | "flyer";

interface BossState {
  type: BossType;
  x: number;
  y: number;
  w: number;
  h: number;
  entryPhase: boolean;
  bossFrame: number;
  framesRemaining: number;
  defeated: boolean;
  exitPhase: boolean;
}

/** Jefes abstractos: conserva movimiento, barra y bonus; sin caras. */
export class BossManager {
  private boss: BossState | null = null;
  private canvas: HTMLCanvasElement;
  private particles: ParticleSystem;
  private nextBossType: BossType = "block";

  onBossDefeat?: (bonusPoints: number) => void;
  onBossArrive?: () => void;

  private readonly BOSS_SURVIVE_FRAMES = 480;

  constructor(canvas: HTMLCanvasElement, particles: ParticleSystem) {
    this.canvas = canvas;
    this.particles = particles;
  }

  private get groundY(): number {
    return this.canvas.height - 40;
  }

  startBoss(): void {
    const type = this.nextBossType;
    this.nextBossType = type === "block" ? "flyer" : "block";
    const w = type === "block" ? 90 : 120;
    const h = type === "block" ? 110 : 80;
    this.boss = {
      type,
      x: this.canvas.width + 10,
      y: this.groundY - h,
      w,
      h,
      entryPhase: true,
      bossFrame: 0,
      framesRemaining: this.BOSS_SURVIVE_FRAMES,
      defeated: false,
      exitPhase: false,
    };
    this.onBossArrive?.();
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

  update(speed: number): void {
    if (!this.boss) return;
    const b = this.boss;
    b.bossFrame++;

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

    const amplitude = this.canvas.height * 0.2;
    const centerY = this.groundY - b.h - amplitude * 0.5;
    const freq = b.type === "block" ? 0.025 : 0.04;
    b.y = centerY + amplitude * Math.sin(b.bossFrame * freq);

    b.framesRemaining--;
    if (b.framesRemaining <= 0) {
      this.particles.bossBurst(b.x + b.w / 2, b.y + b.h / 2);
      b.exitPhase = true;
      b.defeated = true;
      this.onBossDefeat?.(200);
    }
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (!this.boss) return;
    const b = this.boss;

    if (b.framesRemaining < 60 && Math.floor(b.bossFrame / 5) % 2 === 0) ctx.globalAlpha = 0.6;

    if (b.type === "block") this.drawBlockBoss(ctx, b);
    else this.drawFlyerBoss(ctx, b);
    ctx.globalAlpha = 1;

    const progress = b.framesRemaining / this.BOSS_SURVIVE_FRAMES;
    ctx.fillStyle = "rgba(0,0,0,0.4)";
    drawRoundRect(ctx, b.x, b.y - 18, b.w, 10, 3);
    ctx.fill();
    ctx.fillStyle = progress > 0.5 ? PALETTE.accent : progress > 0.25 ? "#fbbf24" : PALETTE.danger;
    drawRoundRect(ctx, b.x, b.y - 18, b.w * progress, 10, 3);
    ctx.fill();
  }

  private drawBlockBoss(ctx: CanvasRenderingContext2D, b: BossState): void {
    const { x, y, w, h } = b;
    const bob = Math.sin(b.bossFrame * 0.06) * 8;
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
    const flap = Math.sin(b.bossFrame * 0.15) * 20;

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
  }
}
