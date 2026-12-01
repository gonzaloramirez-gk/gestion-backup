import type { RefObject } from "react";
import type { GameConfig } from "./config";
import { DIFFICULTY_PRESETS } from "./config";
import type { Bounds } from "./utils";
import { drawRoundRect } from "./utils";
import { PALETTE } from "./theme";

export type DinoState = "idle" | "jumping" | "hit" | "shielded";

/** Jugador abstracto: bloque con visor. Los assets de marca se integran después. */
export class Dino {
  x: number;
  y: number;
  w = 44;
  h = 52;
  vy = 0;
  grounded = true;
  state: DinoState = "idle";
  shieldActive = false;
  shieldFrames = 0;

  private groundY: number;
  private legFrame = 0;
  private legToggle = false;
  private configRef: RefObject<GameConfig>;
  private jumpVel = -15;
  private gravity = 0.8;

  constructor(groundY: number, configRef: RefObject<GameConfig>) {
    this.groundY = groundY;
    this.configRef = configRef;
    this.x = 60;
    this.y = groundY - this.h;
    this.updatePhysicsFromConfig();
  }

  private updatePhysicsFromConfig(): void {
    const cfg = this.configRef.current!;
    if (cfg.difficulty === "custom") {
      this.jumpVel = -15;
      this.gravity = 0.8;
    } else {
      const preset = DIFFICULTY_PRESETS[cfg.difficulty];
      this.jumpVel = preset.jumpVel;
      this.gravity = preset.gravity;
    }
  }

  jump(): void {
    if (this.grounded) {
      this.vy = this.jumpVel;
      this.grounded = false;
      this.state = "jumping";
    }
  }

  activateShield(): void {
    this.shieldActive = true;
    this.shieldFrames = 180;
    this.state = "shielded";
  }

  consumeShield(): boolean {
    if (this.shieldActive) {
      this.shieldActive = false;
      this.shieldFrames = 0;
      this.state = "idle";
      return true;
    }
    return false;
  }

  update(): void {
    this.updatePhysicsFromConfig();
    if (!this.grounded) {
      this.vy += this.gravity;
      this.y += this.vy;
    }
    if (this.y >= this.groundY - this.h) {
      this.y = this.groundY - this.h;
      this.vy = 0;
      this.grounded = true;
      if (this.state === "jumping") this.state = "idle";
    }
    if (this.grounded && this.state !== "hit" && this.state !== "shielded") this.state = "idle";
    if (this.shieldActive) {
      this.shieldFrames--;
      if (this.shieldFrames <= 0) {
        this.shieldActive = false;
        this.state = "idle";
      }
    }
    this.legFrame++;
    if (this.legFrame % 8 === 0) this.legToggle = !this.legToggle;
  }

  getBounds(): Bounds {
    return { x: this.x, y: this.y, w: this.w, h: this.h };
  }

  setGroundY(groundY: number): void {
    const wasOnGround = this.grounded;
    this.groundY = groundY;
    if (wasOnGround) this.y = groundY - this.h;
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w, h } = this;
    const color = this.configRef.current!.dinoColor;

    if (this.shieldActive && Math.floor(this.shieldFrames / 6) % 2 === 0) {
      ctx.fillStyle = PALETTE.accentSoft;
      ctx.beginPath();
      ctx.ellipse(x + w / 2, y + h / 2, w * 0.8, h * 0.7, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Cuerpo y cabeza
    ctx.fillStyle = color;
    drawRoundRect(ctx, x + 4, y + 8, w - 8, h - 16, 8);
    ctx.fill();
    drawRoundRect(ctx, x + 10, y, w - 8, 32, 10);
    ctx.fill();
    ctx.fillRect(x + 10, y + 20, w - 16, 16);

    // Franja lateral (detalle neutro, sin cara)
    ctx.fillStyle = PALETTE.playerDark;
    drawRoundRect(ctx, x + 8, y + 22, w - 20, h - 34, 6);
    ctx.fill();

    // Cola
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x + 4, y + h - 20);
    ctx.quadraticCurveTo(x - 14, y + h - 12, x - 8, y + h - 28);
    ctx.quadraticCurveTo(x - 4, y + h - 16, x + 4, y + h - 18);
    ctx.fill();

    this.drawLegs(ctx, color);
    this.drawVisor(ctx);
  }

  private drawLegs(ctx: CanvasRenderingContext2D, color: string): void {
    const { x, y, h } = this;
    ctx.fillStyle = color;
    if (this.grounded && this.state !== "hit") {
      const leg1Y = this.legToggle ? h - 4 : h - 2;
      const leg2Y = this.legToggle ? h - 2 : h - 4;
      ctx.fillRect(x + 12, y + h - 16, 10, leg1Y - (h - 16));
      ctx.fillRect(x + 24, y + h - 16, 10, leg2Y - (h - 16));
    } else {
      ctx.fillRect(x + 12, y + h - 16, 10, 16);
      ctx.fillRect(x + 24, y + h - 16, 10, 16);
    }
  }

  private drawVisor(ctx: CanvasRenderingContext2D): void {
    const { x, y } = this;
    ctx.fillStyle = PALETTE.skyTop;
    drawRoundRect(ctx, x + 13, y + 7, 24, 10, 4);
    ctx.fill();
    ctx.fillStyle = this.state === "hit" ? PALETTE.danger : PALETTE.accent;
    ctx.fillRect(x + 17, y + 11, 16, 2);
  }
}
