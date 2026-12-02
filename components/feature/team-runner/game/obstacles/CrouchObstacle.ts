import { Obstacle } from "./Obstacle";
import { drawRoundRect } from "../utils";
import { PALETTE } from "../theme";

/** Brazo clasificador: obstáculo de agacharse (colgante). */
export class HangingBarrierObstacle extends Obstacle {
  private image: HTMLImageElement;
  private ready = false;

  constructor(x: number, groundY: number) {
    const h = Math.min(110, groundY - 62 - 8);
    const w = Math.round(118 * h / 110);
    super(x, groundY - 62 - h, w, h);
    this.image = (typeof Image === "undefined" ? (null as unknown as HTMLImageElement) : new Image());
    if (this.image) this.image.onload = () => {
      this.ready = true;
    };
    if (this.image) this.image.src = "/team-runner/obstacles/arm.png";
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (this.ready) {
      ctx.drawImage(this.image, this.x, this.y, this.w, this.h);
      return;
    }
    const { x, y, w, h } = this;
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x, y, w, h, 6);
    ctx.fill();
    ctx.fillStyle = PALETTE.accent;
    ctx.fillRect(x + 4, y + 8, w - 8, 4);
    ctx.fillRect(x + 4, y + h - 16, w - 8, 4);
  }
}

/** Cartel BANNED: obstáculo de agacharse (colgante). */
export class LaserGateObstacle extends Obstacle {
  private image: HTMLImageElement;
  private ready = false;

  constructor(x: number, groundY: number) {
    const h = Math.min(110, groundY - 62 - 8);
    const w = Math.round(77 * h / 110);
    super(x, groundY - 62 - h, w, h);
    this.image = (typeof Image === "undefined" ? (null as unknown as HTMLImageElement) : new Image());
    if (this.image) this.image.onload = () => {
      this.ready = true;
    };
    if (this.image) this.image.src = "/team-runner/obstacles/banned.png";
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (this.ready) {
      ctx.drawImage(this.image, this.x, this.y, this.w, this.h);
      return;
    }
    const { x, y, w, h } = this;
    ctx.fillStyle = "rgba(248,113,113,0.25)";
    drawRoundRect(ctx, x - 4, y, w + 8, h, 6);
    ctx.fill();
    ctx.fillStyle = PALETTE.danger;
    ctx.fillRect(x + 2, y, w - 4, h);
  }
}
