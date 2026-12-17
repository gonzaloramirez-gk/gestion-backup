import { SpriteObstacle } from "./SpriteObstacle";
import { drawRoundRect } from "../utils";
import { PALETTE } from "../theme";

/** Brazo clasificador: obstáculo de agacharse (colgante). */
export class HangingBarrierObstacle extends SpriteObstacle {
  constructor(x: number, groundY: number) {
    const h = Math.min(110, groundY - 62 - 8);
    const w = Math.round(118 * h / 110);
    super(x, groundY - 62 - h, w, h, "arm.png");
  }

  protected drawFallback(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    const { w, h } = this;
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x, y, w, h, 6);
    ctx.fill();
    ctx.fillStyle = PALETTE.accent;
    ctx.fillRect(x + 4, y + 8, w - 8, 4);
    ctx.fillRect(x + 4, y + h - 16, w - 8, 4);
  }
}

/** Cartel BANNED: obstáculo de agacharse (colgante). */
export class LaserGateObstacle extends SpriteObstacle {
  constructor(x: number, groundY: number) {
    const h = Math.min(110, groundY - 62 - 8);
    const w = Math.round(77 * h / 110);
    super(x, groundY - 62 - h, w, h, "banned.png");
  }

  protected drawFallback(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    const { w, h } = this;
    ctx.fillStyle = "rgba(248,113,113,0.25)";
    drawRoundRect(ctx, x - 4, y, w + 8, h, 6);
    ctx.fill();
    ctx.fillStyle = PALETTE.danger;
    ctx.fillRect(x + 2, y, w - 4, h);
  }
}
